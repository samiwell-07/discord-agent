import { createHash } from "node:crypto";
import {
  type ActiveTurn,
  type ChatInputAnswer,
  type ChatInputRequest,
  ChatInputResponseKind,
  type ChatState,
  type Customization,
  type MessageAttachment,
  MessageKind,
  ResponsePartKind,
  SessionInputRequestKind,
  SessionLifecycle,
  type SessionState,
  type ToolCallState,
  ToolCallStatus,
  type Turn,
  TurnState,
} from "@microsoft/agent-host-protocol";
import type { AgentHost, Delivery, PendingTool } from "./host.ts";
import { findImages, readImage } from "./images.ts";
import { UserError } from "./projects.ts";
import { ALLOW_ALL, type Choice, type Settings } from "./settings.ts";
import { MESSAGE_LIMIT, renderApproval, renderTurn, splitMessage, summarize, toolCalls } from "./render.ts";
import { fieldsFor, renderQuestion } from "./questions.ts";

/** The bot that runs a chat adds this button, so it always opens the settings of the right laptop. */
export const SETTINGS_BUTTON = "settings";

const FLUSH_MS = 1200;
const ACCEPT_MS = 5000;
const MAX_IMAGES = 10;
/** Leaves room for the mention that notifies the owner. */
const PING_LIMIT = MESSAGE_LIMIT - 200;

/** What the bot remembers about a chat, so that nothing is posted twice after a restart. */
export interface ThreadRecord {
  session: string;
  /** The channel of a chat, or the thread of a sub-agent. */
  threadId: string;
  title: string;
  /** The name the bot gave it, which includes the circle. */
  shownName?: string;
  /** True until the first message starts the agent. */
  isNew?: boolean;
  /** The message with the prompt of /new. */
  firstPromptId?: string;
  /** What it starts with, when a preset was used. Otherwise it starts with the settings for new chats. */
  startWith?: Settings;
  /** The project's folder. */
  folder?: string;
  /** The folder's channel, when this chat is a thread in it. */
  lineId?: string;
  /** Set for sub-agents. Nobody can write to one that is read-only. */
  subAgent?: "read-only" | "full";
  /** The sub-agents of this chat, by their chat in VS Code. */
  subAgents?: Record<string, ThreadRecord>;
  /** The threads of the commands that run in the background of this chat, by their ID in VS Code. */
  tasks?: Record<string, { threadId: string; title: string; noteId?: string }>;
  /** The last turn shown, the messages that show it, and whether its question is shown too. */
  turnId: string | null;
  messageIds: string[];
  showPrompt: boolean;
  /** True once the end of that turn is shown. It then stays as it is, even if VS Code forgets part of it. */
  finished?: boolean;
  /** The last turn shown when the locked thread of a sub-agent was opened again. It is locked after a newer one. */
  openedAfter?: string | null;
  /** Fingerprints of the pictures of that turn that were sent. */
  images?: string[];
  /** The message that has the Settings button. */
  settingsOn?: string;
  /** Who sent the latest message from Discord. */
  askedBy?: string;
  /** What was chosen in Discord. VS Code's own choice is used first, because it is always the latest. */
  settings?: Pick<Settings, "model" | "agent">;
  /** True while the thread says that Allow all is on. */
  allowAll?: boolean;
  /** True once the thread says that its chat is too large to show. */
  tooLarge?: boolean;
  /** Messages typed in Discord that the agent has not started on yet. */
  typedHere: string[];
  /** Message of each open permission request, by tool call. */
  approvals: Record<string, string>;
  /** Message of each open question, by request. */
  questions?: Record<string, string>;
}

export interface Button {
  id: string;
  label: string;
  style: "allow" | "deny" | "plain";
  disabled?: boolean;
}

/** The Discord channel or thread, reduced to what a mirror needs. */
export interface Thread {
  /** Messages are silent, except those that need the owner's attention. */
  send(text: string, buttons: Button[], notify?: boolean): Promise<string>;
  /** Notifies the owner that the work is done, unless they already saw it. */
  finished(text: string, startedHere: boolean): Promise<void>;
  edit(messageId: string, change: { text?: string; buttons: Button[] }): Promise<void>;
  sendImage(name: string, data: Buffer): Promise<void>;
  /** Called when the chat shows one more turn. */
  newTurn?(): void;
  /** The folders this chat works in. */
  folders(): string[];
}

/**
 * Shows one chat in one channel, or a sub-agent in one thread, and keeps it up to date.
 * Permissions, questions and notifications of a sub-agent are shown in the chat that started it.
 */
export class ChatMirror {
  readonly record: ThreadRecord;
  readonly #host: AgentHost;
  readonly #thread: Thread;
  readonly #save: () => Promise<void>;
  readonly #shown = new Map<string, string>();
  #chat: ChatState | null = null;
  #session: SessionState | null = null;
  #timer: NodeJS.Timeout | null = null;
  #work: Promise<void> = Promise.resolve();
  #closed = false;
  #failureShown = false;
  /** The turn this bot saw working. Only its end is announced, so a restart announces nothing again. */
  #workingTurn: string | null = null;
  readonly #seenImages = new Set<string>();

  constructor(record: ThreadRecord, host: AgentHost, thread: Thread, save: () => Promise<void>) {
    this.record = record;
    this.#host = host;
    this.#thread = thread;
    this.#save = save;
  }

  get chatUri(): string | undefined {
    return this.#chat?.resource;
  }

  get settings(): Settings {
    const chat = this.#chat;
    const last = chat?.activeTurn ?? chat?.turns.at(-1);
    const config = { ...this.#session?.config?.values, ...chat?.config?.values };
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    return {
      model: chat?.draft?.model ?? this.record.settings?.model ?? last?.message.model,
      agent: chat?.draft?.model ? chat.draft.agent?.uri : this.record.settings?.agent,
      mode: text(config["mode"]),
      permissions: text(config["autoApprove"]),
    };
  }

  /** The custom agents this chat can use. */
  get agents(): Choice[] {
    const all = (list: readonly Customization[] = []): Customization[] =>
      list.flatMap((item) => [item, ...all("children" in item ? (item.children as Customization[]) : [])]);
    return all(this.#session?.customizations)
      .filter((item) => String(item.type) === "agent")
      .map((item) => ({ value: item.uri, label: item.name }));
  }

  async applySettings(settings: Settings): Promise<void> {
    if (!this.#chat) throw new UserError("This chat is still loading. Try again in a moment.");
    const before = this.settings;
    const { resource, draft } = this.#chat;
    const { model, agent, mode, permissions } = settings;
    if (model !== before.model || agent !== before.agent) {
      this.record.settings = { model, agent };
      await this.#save();
      this.#host.selectModel(resource, draft, model, agent ? { uri: agent } : undefined);
      await this.#accepted(() => this.#chat?.draft !== draft);
    }
    if (mode !== before.mode || permissions !== before.permissions) {
      this.#host.configureChat(resource, { mode, permissions });
      await this.#accepted(() => this.settings.mode === mode && this.settings.permissions === permissions);
    }
  }

  async #accepted(isDone: () => boolean): Promise<void> {
    for (let waited = 0; !isDone(); waited += 100) {
      if (waited >= ACCEPT_MS) throw new UserError("VS Code did not accept this change.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  setChat(state: ChatState): void {
    this.#chat = state;
    this.#schedule();
  }

  setSession(state: SessionState): void {
    this.#session = state;
    this.#schedule();
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
  }

  /** Sends a message from the thread, and returns how it was delivered. `whenBusy` is used while the agent works. */
  async send(text: string, attachments: MessageAttachment[], whenBusy: Delivery): Promise<Delivery> {
    if (!this.#chat) throw new Error("This chat is still loading. Try again in a moment.");
    const delivery = this.#chat.activeTurn ? whenBusy : "now";
    this.record.typedHere.push(text);
    await this.#save();
    this.#host.send(this.#chat.resource, text, delivery, this.settings, attachments);
    return delivery;
  }

  /** True while the agent waits for a permission or an answer. It reads steering messages only after that. */
  get needsAnswer(): boolean {
    return this.#pendingTools().length > 0 || this.#pendingQuestions().length > 0;
  }

  /** Stops what the agent is doing. Returns false when it is not working. */
  stop(): boolean {
    const turn = this.#chat?.activeTurn;
    if (!this.#chat || !turn) return false;
    this.#host.stopTurn(this.#chat.resource, turn.id, turn.startedAt);
    return true;
  }

  /** Handles a button of this thread. Returns false when it is no longer valid. */
  press(buttonId: string): boolean {
    const [action, key] = buttonId.split(":");
    if (action === "stop") {
      const turn = this.#chat?.activeTurn;
      return turn !== undefined && keyOf(turn.id) === key && this.stop();
    }
    if (action === "skip") {
      const open = this.#findQuestion(key);
      if (open) this.#host.answerQuestion(open.chat, open.request.id);
      return Boolean(open);
    }
    const pending = this.#pendingTools().find(({ tool }) => keyOf(tool.toolCallId) === key);
    if (!pending) return false;
    if (action === "allow" && !renderApproval(pending.tool).complete) return false;
    this.#host.answerTool(pending, action === "allow");
    return true;
  }

  /** The open question that belongs to an Answer button. */
  question(buttonId: string): ChatInputRequest | undefined {
    const [action, key] = buttonId.split(":");
    return action === "answer" ? this.#findQuestion(key)?.request : undefined;
  }

  answer(request: ChatInputRequest, answers: Record<string, ChatInputAnswer>): void {
    const open = this.#pendingQuestions().find((question) => question.request.id === request.id);
    if (open) this.#host.answerQuestion(open.chat, request.id, answers);
  }

  /** Resolves when everything known so far has been shown. */
  async settled(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
      this.#enqueue();
    }
    await this.#work;
  }

  #schedule(): void {
    if (this.#closed || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#enqueue();
    }, FLUSH_MS);
  }

  #enqueue(): void {
    this.#work = this.#work
      .then(() => this.#flush())
      .catch((error) => console.error(`Could not update "${this.record.title}":`, error?.message ?? error));
  }

  async #flush(): Promise<void> {
    if (this.#closed || !this.#chat) return;
    const isSubAgent = this.record.subAgent !== undefined;
    if (!isSubAgent && this.#session?.lifecycle === SessionLifecycle.Failed && !this.#failureShown) {
      this.#failureShown = true;
      const reason = this.#session.creationError?.message ?? "";
      await this.#thread.send(`The agent could not start. ${reason}`.trim().slice(0, MESSAGE_LIMIT), []);
    }
    if (!isSubAgent) await this.#showAllowAll();
    const { turns, activeTurn } = this.#chat;
    const all: (Turn | ActiveTurn)[] = activeTurn ? [...turns, activeTurn] : turns;
    // A chat seen for the first time, or after a long time, starts at its latest turn.
    const known = all.findIndex((turn) => turn.id === this.record.turnId);
    const before = this.record.turnId;
    for (const turn of all.slice(known === -1 ? Math.max(0, all.length - 1) : known)) {
      if (turn.id !== this.record.turnId) await this.#beginTurn(turn);
      await this.#showTurn(turn, turn === activeTurn);
    }
    if (this.record.turnId !== before) this.#thread.newTurn?.();
    if (isSubAgent) return;
    await this.#showApprovals();
    await this.#showQuestions();
  }

  async #showAllowAll(): Promise<void> {
    if (!this.#session) return;
    const allowAll = this.settings.permissions === ALLOW_ALL;
    if (allowAll === Boolean(this.record.allowAll)) return;
    this.record.allowAll = allowAll;
    await this.#save();
    await this.#thread.send(
      allowAll
        ? "⚠️ **Allow all is on.** This agent runs commands and changes files without asking. Turn it off with `/settings`."
        : "Allow all is off. This agent asks again before doing something that needs permission.",
      [],
    );
  }

  async #beginTurn(turn: Turn | ActiveTurn): Promise<void> {
    const { record } = this;
    const typed = record.typedHere.indexOf(turn.message.text);
    if (typed !== -1) record.typedHere.splice(typed, 1);
    if (record.settingsOn) await this.#thread.edit(record.settingsOn, { buttons: [] });
    record.settingsOn = undefined;
    record.turnId = turn.id;
    record.messageIds = [];
    record.images = [];
    this.#seenImages.clear();
    record.finished = false;
    record.showPrompt = typed === -1 || turn.message.origin.kind !== MessageKind.User;
    await this.#save();
  }

  async #showTurn(turn: Turn | ActiveTurn, isActive: boolean): Promise<void> {
    const { messageIds, subAgent } = this.record;
    const settings: Button = { id: SETTINGS_BUTTON, label: "⚙️ Settings", style: "plain" };
    if (this.record.finished && !isActive) {
      // Answers shown before this button existed get it too.
      const last = messageIds.at(-1);
      if (last && !subAgent && !this.record.settingsOn) {
        await this.#thread.edit(last, { buttons: [settings] });
        this.record.settingsOn = last;
        await this.#save();
      }
      return;
    }
    const chunks = splitMessage(
      renderTurn(subAgent === "read-only" ? asTask(turn) : turn, this.record.showPrompt, isActive && this.record.allowAll ? "Allow all is on" : ""),
    );
    for (const [index, text] of chunks.entries()) {
      const isLast = index === chunks.length - 1;
      const stop: Button = { id: `stop:${keyOf(turn.id)}`, label: "Stop", style: "plain" };
      const canStop = isActive && subAgent !== "read-only";
      const buttons = isLast ? [...(canStop ? [stop] : []), ...(subAgent ? [] : [settings])] : [];
      const messageId = messageIds[index];
      const version = JSON.stringify([text, buttons]);
      if (!messageId) {
        const id = await this.#thread.send(text, buttons);
        messageIds.push(id);
        this.#shown.set(id, version);
        await this.#save();
      } else if (this.#shown.get(messageId) !== version) {
        await this.#thread.edit(messageId, { text, buttons });
        this.#shown.set(messageId, version);
      }
    }
    for (const messageId of messageIds.slice(chunks.length)) {
      if (this.#shown.get(messageId) === "") continue;
      await this.#thread.edit(messageId, { text: "-# (shortened)", buttons: [] });
      this.#shown.set(messageId, "");
    }
    if (!subAgent) this.record.settingsOn = messageIds[chunks.length - 1];
    await this.#showImages(turn, isActive);
    if (isActive) this.#workingTurn = turn.id;
    if (this.record.finished !== !isActive) {
      this.record.finished = !isActive;
      await this.#save();
    }
    if (!subAgent && "state" in turn && !isActive && this.#workingTurn === turn.id) {
      this.#workingTurn = null;
      // A steered or queued message continues the work, so only the end of the last one is announced.
      const continues = this.#chat?.activeTurn || this.#chat?.queuedMessages?.length;
      if (turn.state !== TurnState.Cancelled && !continues) {
        await this.#thread.finished(summarize(turn), !this.record.showPrompt);
      }
      // VS Code keeps queued messages after a stop, and sends them once other work is done.
      const waiting = this.#chat?.activeTurn ? 0 : (this.#chat?.queuedMessages?.length ?? 0);
      if (turn.state === TurnState.Cancelled && waiting > 0) {
        await this.#thread.send(`-# Queued messages still waiting: ${waiting}. They are sent after your next message.`, []);
      }
    }
  }

  /** Sends each picture once. A picture that cannot be sent is named, so that it never holds up the answer. */
  async #showImages(turn: Turn | ActiveTurn, isActive: boolean): Promise<void> {
    const sent = (this.record.images ??= []);
    const folders = this.#thread.folders();
    for (const source of findImages(turn, isActive, folders[0] ?? "")) {
      if (this.#seenImages.has(source.id) || sent.length > MAX_IMAGES) continue;
      this.#seenImages.add(source.id);
      try {
        const image = await readImage(source, folders, (uri) => this.#host.readResource(uri));
        if (!image) continue;
        const key = keyOf("data" in image ? image.data : image.problem);
        if (sent.includes(key)) continue;
        sent.push(key);
        if (sent.length > MAX_IMAGES) await this.#thread.send("-# There are more pictures in VS Code.", []);
        else if ("data" in image) await this.#thread.sendImage(image.name, image.data);
        else await this.#thread.send(`-# ${image.problem}`, []);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`Could not send a picture of "${this.record.title}":`, reason);
        await this.#thread.send(`-# ${source.name} could not be sent: ${reason}`.slice(0, MESSAGE_LIMIT), []);
      }
      await this.#save();
    }
  }

  async #showApprovals(): Promise<void> {
    const { approvals } = this.record;
    const pending = this.#pendingTools();

    for (const { tool } of pending) {
      if (approvals[tool.toolCallId]) continue;
      const key = keyOf(tool.toolCallId);
      const { text, complete } = renderApproval(tool);
      const chunks = splitMessage(text, PING_LIMIT);
      for (const chunk of chunks.slice(0, -1)) await this.#thread.send(chunk, []);
      const buttons: Button[] = [{ id: `deny:${key}`, label: "Deny", style: "deny" }];
      if (complete) buttons.unshift({ id: `allow:${key}`, label: "Allow", style: "allow" });
      approvals[tool.toolCallId] = await this.#thread.send(chunks.at(-1)!, buttons, true);
      await this.#save();
    }

    for (const [toolCallId, messageId] of Object.entries(approvals)) {
      if (pending.some(({ tool }) => tool.toolCallId === toolCallId)) continue;
      const label = this.#outcomeOf(toolCallId);
      await this.#thread.edit(messageId, { buttons: [{ id: "answered", label, style: "plain", disabled: true }] });
      delete approvals[toolCallId];
      await this.#save();
    }
  }

  async #showQuestions(): Promise<void> {
    const shown = (this.record.questions ??= {});
    const pending = this.#pendingQuestions();

    for (const { request } of pending) {
      if (shown[request.id]) continue;
      const key = keyOf(request.id);
      const chunks = splitMessage(renderQuestion(request), PING_LIMIT);
      for (const chunk of chunks.slice(0, -1)) await this.#thread.send(chunk, []);
      const buttons: Button[] = [{ id: `skip:${key}`, label: "Skip", style: "plain" }];
      if (fieldsFor(request)) buttons.unshift({ id: `answer:${key}`, label: "Answer", style: "allow" });
      shown[request.id] = await this.#thread.send(chunks.at(-1)!, buttons, true);
      await this.#save();
    }

    for (const [requestId, messageId] of Object.entries(shown)) {
      if (pending.some(({ request }) => request.id === requestId)) continue;
      const label = this.#wasSkipped(requestId) ? "Skipped" : "Answered";
      await this.#thread.edit(messageId, { buttons: [{ id: "answered", label, style: "plain", disabled: true }] });
      delete shown[requestId];
      await this.#save();
    }
  }

  /** Questions of this chat and of the helpers it started. */
  #pendingQuestions(): { chat: string; request: ChatInputRequest }[] {
    const own = this.#chat?.resource;
    const fromHelpers = (this.#session?.inputNeeded ?? []).flatMap((needed) =>
      needed.kind === SessionInputRequestKind.ChatInput && needed.chat !== own
        ? [{ chat: needed.chat, request: needed.request }]
        : [],
    );
    const fromChat = (this.#chat?.activeTurn?.responseParts ?? []).flatMap((part) =>
      part.kind === ResponsePartKind.InputRequest && !part.response ? [{ chat: own!, request: part.request }] : [],
    );
    return [...fromHelpers, ...fromChat];
  }

  #findQuestion(key: string | undefined) {
    return this.#pendingQuestions().find(({ request }) => keyOf(request.id) === key);
  }

  #wasSkipped(requestId: string): boolean {
    const turns = [...(this.#chat?.turns ?? []), this.#chat?.activeTurn];
    return turns.some((turn) =>
      turn?.responseParts.some(
        (part) =>
          part.kind === ResponsePartKind.InputRequest &&
          part.request.id === requestId &&
          part.response !== undefined &&
          part.response !== ChatInputResponseKind.Accept,
      ),
    );
  }

  /** Requests of this chat and of the helpers it started, which only the session knows about. */
  #pendingTools(): (PendingTool & { tool: ToolCallState })[] {
    const found = new Map<string, PendingTool & { tool: ToolCallState }>();
    const add = (chat: string, turnId: string, tool: ToolCallState) => {
      const isResult = tool.status === ToolCallStatus.PendingResultConfirmation;
      if (!isResult && tool.status !== ToolCallStatus.PendingConfirmation) return;
      found.set(tool.toolCallId, { chat, turnId, toolCallId: tool.toolCallId, isResult, tool });
    };
    for (const request of this.#session?.inputNeeded ?? []) {
      // This chat's own state is more recent, so it is used below instead.
      if (request.kind === SessionInputRequestKind.ToolConfirmation && request.chat !== this.#chat?.resource) {
        add(request.chat, request.turnId, request.toolCall);
      }
    }
    const turn = this.#chat?.activeTurn;
    if (this.#chat && turn) for (const tool of toolCalls(turn)) add(this.#chat.resource, turn.id, tool);
    return [...found.values()];
  }

  #outcomeOf(toolCallId: string): string {
    const turns = this.#chat ? [...this.#chat.turns, ...(this.#chat.activeTurn ? [this.#chat.activeTurn] : [])] : [];
    const tool = turns.flatMap(toolCalls).find((call) => call.toolCallId === toolCallId);
    if (!tool) return "Answered";
    return tool.status === ToolCallStatus.Cancelled ? "Not allowed" : "Allowed";
  }
}

/** Only the main agent writes to a read-only sub-agent, even when VS Code reports the user as the sender. */
function asTask<T extends Turn | ActiveTurn>(turn: T): T {
  return { ...turn, message: { ...turn.message, origin: { kind: MessageKind.Tool } } };
}

/** Discord limits button IDs to 100 characters, so long IDs are replaced by a short fingerprint. */
function keyOf(id: string | Buffer): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 24);
}
