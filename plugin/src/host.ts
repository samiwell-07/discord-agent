import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  ActionType,
  type ChatAction,
  type AgentSelection,
  type ChatInputAnswer,
  ChatInputResponseKind,
  ContentEncoding,
  chatReducer,
  type ChatState,
  type ConfigSchema,
  type Message,
  type MessageAttachment,
  MessageKind,
  type ModelSelection,
  PendingMessageKind,
  type RootAction,
  rootReducer,
  type RootState,
  type SessionAction,
  SessionLifecycle,
  sessionReducer,
  type SessionState,
  type SessionModelInfo,
  type SessionSummary,
  type StateAction,
  SUPPORTED_PROTOCOL_VERSIONS,
  ToolCallCancellationReason,
  ToolCallConfirmationReason,
} from "@microsoft/agent-host-protocol";
import { AhpClient, RpcError } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import WebSocket from "ws";
import { type Choice, type Settings, toChoices } from "./settings.ts";

const ROOT = "ahp-root://";
const RETRY_MS = 10_000;
/** Opening an old chat can take VS Code more than half a minute on a busy PC. */
const REQUEST_TIMEOUT_MS = 120_000;
const START_TIMEOUT_MS = 120_000;
/** Completed turns to load per chat, with smaller amounts for chats that are too large to send. */
const TURNS = [10, 1, 0];

interface Endpoint {
  type: string;
  connectionToken?: string;
  endpoint: { type: string; path?: string; url?: string };
}

interface HostEventMap {
  connected: [];
  disconnected: [];
  sessionAdded: [SessionSummary];
  sessionChanged: [string, Partial<SessionSummary>];
  sessionRemoved: [string];
}

/** How a message reaches an agent: at once, after its current step, or when all its work is done. */
export type Delivery = "now" | "steer" | "queue";

export interface PendingTool {
  chat: string;
  turnId: string;
  toolCallId: string;
  /** True when the tool already ran and its result needs approval. */
  isResult: boolean;
}

/** The chat is larger than VS Code can send, even without its earlier turns. */
export class ChatTooLargeError extends Error {}

/** The connection to VS Code's agents. It reconnects by itself when VS Code is closed and opened again. */
export class AgentHost extends EventEmitter<HostEventMap> {
  #client: AhpClient | null = null;
  #provider = "copilotcli";
  #stopped = false;
  #root: RootState | null = null;
  #configSchema: ConfigSchema | null = null;
  #allowedPermissions: string[] | null = null;
  #lastProblem = "";

  get connected(): boolean {
    return this.#client !== null;
  }

  get models(): readonly SessionModelInfo[] {
    return this.#root?.agents.find((agent) => agent.provider === this.#provider)?.models ?? [];
  }

  /** The modes and permission levels a chat can have. */
  get modes(): Choice[] {
    return toChoices(this.#configSchema?.properties["mode"]);
  }

  get permissions(): Choice[] {
    const choices = toChoices(this.#configSchema?.properties["autoApprove"]);
    return choices.filter(({ value }) => this.#allowedPermissions?.includes(value) ?? true);
  }

  async run(): Promise<void> {
    while (!this.#stopped) {
      try {
        await this.#connectAndWait();
        this.#lastProblem = "";
      } catch (error) {
        const problem = error instanceof Error ? error.message : String(error);
        if (problem !== this.#lastProblem) console.error(`Not connected to VS Code: ${problem}`);
        this.#lastProblem = problem;
      }
      if (!this.#stopped) await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#client?.shutdown();
  }

  async listSessions(): Promise<SessionSummary[]> {
    const sessions: SessionSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.#connection().request("listSessions", { channel: ROOT, ...(cursor && { cursor }) });
      sessions.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return sessions;
  }

  /** Reads content that VS Code keeps outside the chat. */
  async readResource(uri: string): Promise<Buffer> {
    const { data, encoding } = await this.#connection().resourceRead({ uri, encoding: ContentEncoding.Base64 });
    return Buffer.from(data, encoding === ContentEncoding.Base64 ? "base64" : "utf8");
  }

  watchChat(uri: string, onState: (state: ChatState) => void): Promise<void> {
    return this.#watch<ChatState>(uri, (state, action) => chatReducer(state, action as ChatAction), onState);
  }

  watchSession(uri: string, onState: (state: SessionState) => void): Promise<void> {
    return this.#watch<SessionState>(uri, (state, action) => sessionReducer(state, action as SessionAction), onState);
  }

  async unwatch(uri: string): Promise<void> {
    await this.#client?.unsubscribe(uri);
  }

  /** Creates a session that works directly in the folder, and asks for permission unless something else was chosen. */
  async createSession(session: string, folder: string, { mode, permissions }: Settings): Promise<string> {
    await this.#connection().request("createSession", {
      channel: session,
      provider: this.#provider,
      workingDirectories: [folderToUri(folder)],
      config: {
        isolation: "folder",
        autoApprove: permissions ?? "default",
        ...(mode && { mode }),
      },
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("VS Code took too long to start the agent.")), START_TIMEOUT_MS);
      const settle = (state: SessionState) => {
        if (state.lifecycle === SessionLifecycle.Failed) {
          clearTimeout(timer);
          reject(new Error(state.creationError?.message ?? "VS Code could not start the agent."));
        } else if (state.defaultChat) {
          // VS Code finishes creating a session only after its first message, so "ready" comes later.
          clearTimeout(timer);
          resolve(state.defaultChat);
        }
      };
      this.watchSession(session, settle).catch(reject);
    });
  }

  /** Sends a message. Only an agent that is working can be steered or have messages queued. */
  send(
    chat: string,
    text: string,
    delivery: Delivery,
    { model, agent }: Settings = {},
    attachments: MessageAttachment[] = [],
  ): void {
    const message: Message = {
      text,
      origin: { kind: MessageKind.User },
      ...(model && { model }),
      ...(agent && { agent: { uri: agent } }),
      ...(attachments.length > 0 && { attachments }),
    };
    this.#dispatch(
      chat,
      delivery === "now"
        ? { type: ActionType.ChatTurnStarted, turnId: randomUUID(), startedAt: new Date().toISOString(), message }
        : {
            type: ActionType.ChatPendingMessageSet,
            kind: delivery === "steer" ? PendingMessageKind.Steering : PendingMessageKind.Queued,
            id: randomUUID(),
            message,
          },
    );
  }

  /** Selects the model and agent for the next message. VS Code keeps them with the unsent message. */
  selectModel(chat: string, draft: Message | undefined, model?: ModelSelection, agent?: AgentSelection): void {
    const { model: _model, agent: _agent, ...rest } = draft ?? { text: "", origin: { kind: MessageKind.User } };
    this.#dispatch(chat, {
      type: ActionType.ChatDraftChanged,
      draft: { ...rest, ...(model && { model }), ...(agent && { agent }) },
    });
  }

  configureChat(chat: string, { mode, permissions }: Settings): void {
    const config = { ...(mode && { mode }), ...(permissions && { autoApprove: permissions }) };
    this.#dispatch(chat, { type: ActionType.ChatConfigChanged, config });
  }

  setArchived(session: string, isArchived: boolean): void {
    this.#dispatch(session, { type: ActionType.SessionIsArchivedChanged, isArchived });
  }

  renameSession(session: string, title: string): void {
    this.#dispatch(session, { type: ActionType.SessionTitleChanged, title });
  }

  answerTool({ chat, turnId, toolCallId, isResult }: PendingTool, approved: boolean): void {
    const call = { turnId, toolCallId };
    if (isResult) {
      this.#dispatch(chat, { type: ActionType.ChatToolCallResultConfirmed, ...call, approved });
    } else if (approved) {
      this.#dispatch(chat, {
        type: ActionType.ChatToolCallConfirmed,
        ...call,
        approved,
        confirmed: ToolCallConfirmationReason.UserAction,
      });
    } else {
      this.#dispatch(chat, {
        type: ActionType.ChatToolCallConfirmed,
        ...call,
        approved,
        reason: ToolCallCancellationReason.Denied,
      });
    }
  }

  /** Answers an agent's question, or skips it when there are no answers. */
  answerQuestion(chat: string, requestId: string, answers?: Record<string, ChatInputAnswer>): void {
    const response = answers ? ChatInputResponseKind.Accept : ChatInputResponseKind.Decline;
    this.#dispatch(chat, { type: ActionType.ChatInputCompleted, requestId, response, ...(answers && { answers }) });
  }

  stopTurn(chat: string, turnId: string, startedAt: string): void {
    const duration = Math.max(0, Date.now() - Date.parse(startedAt));
    this.#dispatch(chat, { type: ActionType.ChatTurnCancelled, turnId, duration });
  }

  #dispatch(channel: string, action: StateAction): void {
    this.#connection().dispatch(channel, action);
  }

  #connection(): AhpClient {
    if (!this.#client) throw new Error("VS Code is not open on the PC.");
    return this.#client;
  }

  async #watch<S>(uri: string, reduce: (state: S, action: StateAction) => S, onState: (state: S) => void) {
    const { result, subscription } = await this.#subscribe(uri);
    if (!result.snapshot) throw new Error("VS Code did not send the chat.");
    let state = result.snapshot.state as S;
    onState(state);
    void (async () => {
      for await (const event of subscription) {
        if (event.type !== "action" || event.params.rejectionReason) continue;
        state = reduce(state, event.params.action);
        onState(state);
      }
    })().catch((error) => console.error("Lost track of a chat:", error));
  }

  async #subscribe(uri: string) {
    for (const turns of TURNS) {
      try {
        return await this.#connection().subscribe(uri, { view: { turns } });
      } catch (error) {
        if (!(error instanceof RpcError && /size limit/i.test(error.message))) throw error;
      }
    }
    throw new ChatTooLargeError("This chat is too large to show in Discord.");
  }

  async #connectAndWait(): Promise<void> {
    const client = new AhpClient(await openTransport(await findEndpoint()), {
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
    });
    const changes = client.stateChanges();
    const events = client.events();
    client.connect();
    const { snapshots } = await client.initialize({
      clientId: `discord-agent-${randomUUID()}`,
      protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      initialSubscriptions: [ROOT],
    });
    this.#root = (snapshots[0]?.state as RootState | undefined) ?? null;
    const agents = this.#root?.agents ?? [];
    if (!agents.some((agent) => agent.provider === this.#provider) && agents[0]) this.#provider = agents[0].provider;
    const { schema, values } = await client.request("resolveSessionConfig", { channel: ROOT, provider: this.#provider });
    this.#configSchema = schema;
    const allowed = values["availableApprovalModes"];
    this.#allowedPermissions = Array.isArray(allowed) ? allowed.map(String) : null;

    void (async () => {
      for await (const { channel, event } of events) {
        if (event.type === "action" && channel === ROOT && this.#root && !event.params.rejectionReason) {
          this.#root = rootReducer(this.#root, event.params.action as RootAction);
        } else if (event.type === "sessionAdded") this.emit("sessionAdded", event.params.summary);
        else if (event.type === "sessionRemoved") this.emit("sessionRemoved", event.params.session);
        else if (event.type === "sessionSummaryChanged") {
          this.emit("sessionChanged", event.params.session, event.params.changes);
        }
      }
    })();

    this.#client = client;
    this.emit("connected");
    for await (const state of changes) if (state.status === "closed") break;
    this.#client = null;
    this.emit("disconnected");
  }
}

async function findEndpoint(): Promise<Endpoint> {
  let output: string;
  try {
    // `code` is a .cmd file on Windows, which only starts through a shell. The command is fixed text.
    ({ stdout: output } = await promisify(execFile)("code agent endpoints", { shell: true, windowsHide: true }));
  } catch {
    throw new Error("the `code` command did not work. Check that VS Code is installed and up to date.");
  }
  const { endpoints } = JSON.parse(output.slice(output.indexOf("{"))) as { endpoints: Endpoint[] };
  const endpoint = endpoints.find((e) => e.type === "editor") ?? endpoints[0];
  if (!endpoint) throw new Error("open VS Code, the bot connects by itself.");
  return endpoint;
}

async function openTransport({ endpoint, connectionToken }: Endpoint): Promise<WebSocketTransport> {
  const url = new URL(endpoint.url ?? "ws://localhost/");
  if (connectionToken) url.searchParams.set("tkn", connectionToken);
  const { path } = endpoint;
  const socket = new WebSocket(url, path ? { createConnection: () => net.connect(path) } : {});
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", () => reject(new Error("VS Code did not accept the connection.")));
  });
  return WebSocketTransport.fromSocket(socket as unknown as globalThis.WebSocket);
}

/** Writes the URI the way VS Code does, so the chat is grouped with the project's other chats. */
export function folderToUri(folder: string): string {
  const path = folder.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}:`);
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

export function isSameFolder(uri: string, folder: string): boolean {
  let path: string;
  try {
    path = fileURLToPath(uri);
  } catch {
    return false;
  }
  const normalize = (p: string) => {
    const trimmed = p.replace(/[\\/]+$/, "");
    return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  return normalize(path) === normalize(folder);
}
