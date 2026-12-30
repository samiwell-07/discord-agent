import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BackgroundWork,
  BackgroundWorkKind,
  ChatInteractivity,
  ChatOriginKind,
  type ChatSummary,
  type MessageAttachment,
  type SessionState,
  SessionStatus,
  type SessionSummary,
} from "@microsoft/agent-host-protocol";
import {
  ActionRowBuilder,
  type AnyThreadChannel,
  AttachmentBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  ChannelType,
  type Client,
  DiscordAPIError,
  escapeMarkdown,
  LabelBuilder,
  type Message,
  MessageFlags,
  MessageType,
  ModalBuilder,
  type ModalSubmitInteraction,
  RESTJSONErrorCodes,
  StringSelectMenuBuilder,
  type TextChannel,
  TextInputBuilder,
  TextInputStyle,
  ThreadAutoArchiveDuration,
} from "discord.js";
import type { AccessList } from "./access.ts";
import { repositoryOf } from "./changes.ts";
import { downloadFiles } from "./files.ts";
import { DEFAULT_PROMPTS, firstToKeep } from "./history.ts";
import { type AgentHost, ChatTooLargeError, type Delivery, isSameFolder } from "./host.ts";
import type { MapFolder } from "./map.ts";
import { type Button, ChatMirror, type Thread, type ThreadRecord } from "./mirror.ts";
import { ChannelNames, channelName, circleOf, threadName } from "./names.ts";
import { PresetStore } from "./presets.ts";
import {
  arrangeChats,
  categoryForChat,
  categoryOf,
  type ChannelMessage,
  type Channels,
  CHAT_TOPIC,
  COMMANDS_TOPIC,
  hasRoom,
  isShown,
  placeOf,
  type Project,
  type ProjectStore,
  unlinkProject,
  UserError,
} from "./projects.ts";
import { answersFrom, type Field, fieldsFor } from "./questions.ts";
import type { Relay } from "./relay.ts";
import { renderTask, splitMessage } from "./render.ts";
import { asksFirst, type Catalog, type Settings, withRequests } from "./settings.ts";
import { readList, writeList } from "./storage.ts";

const MAX_TITLE = 100;
/** The most messages Discord lists at once. */
const PAGE = 100;
const RETRY_MS = 30_000;
const TOO_LARGE_RETRY_MS = 60_000;
/** VS Code reports that a chat was read slightly after its work is done. */
const READ_DELAY_MS = 3000;
/** A background command that ends sooner gets no thread, because Discord adds a note for each new one. */
const TASK_DELAY_MS = 10_000;
const SILENT = MessageFlags.SuppressNotifications;
const LOCKED = "This folder is locked. Only the owner of this laptop can use it.";
const STYLES = { allow: ButtonStyle.Success, deny: ButtonStyle.Danger, plain: ButtonStyle.Secondary };

/** Where a command was used: in a chat, or anywhere else, which stands for new chats. */
export interface Target {
  project?: Project;
  record?: ThreadRecord;
}

/** What a new chat starts with instead of the settings for new chats, and what its first message says about it. */
export interface Start {
  settings?: Settings;
  note?: string;
}

/** The settings for new chats, and those for all chats of this laptop. */
type Defaults = Settings & { notifications?: boolean; maxPrompts?: number };

type Place = TextChannel | AnyThreadChannel;

/** Keeps the channels of every linked folder the same as the chats in VS Code's Agents window. */
export class ChatSync {
  readonly access: AccessList;
  readonly presets: PresetStore;
  /** Where people add the commands to their account, when only those who did can see them. */
  accountLink: string | undefined;
  /** Passes commands on to other laptops. */
  relay: Relay | undefined;
  /** Called when a chat or sub-agent may have changed. */
  onChange: () => void = () => {};
  readonly #client: Client<true>;
  readonly #host: AgentHost;
  readonly #projects: ProjectStore;
  readonly #channels: Channels;
  readonly #laptopName: string;
  readonly #dataFolder: string;
  readonly #records: ThreadRecord[];
  readonly #mirrors = new Map<string, ChatMirror>();
  readonly #subMirrors = new Map<string, ChatMirror>();
  readonly #sessions = new Map<string, SessionSummary>();
  readonly #states = new Map<string, SessionState>();
  readonly #triedAt = new Map<string, number>();
  readonly #starting = new Map<ThreadRecord, Promise<void>>();
  readonly #openingSubAgents = new Set<string>();
  /** Sub-agents that were done before the bot looked. They get no thread. */
  readonly #oldSubAgents = new Set<string>();
  /** The commands that run in the background of each chat, as VS Code last reported them. */
  readonly #tasks = new Map<string, readonly BackgroundWork[]>();
  readonly #names = new ChannelNames(async (id, name) => {
    const place = await this.#placeOf(id);
    if (!place) return;
    if (place.isThread() && place.archived) await place.setArchived(false);
    await place.setName(name);
    const record = this.#records.find((r) => r.threadId === id) ?? this.#subAgentIn(id)?.record;
    if (record) record.shownName = name;
    await this.#save();
  });
  /** The repository of each folder that has one. */
  readonly #repositories = new Map<string, string>();
  #isLockRefused = false;
  #isShortenRefused = false;
  #defaults: Defaults;
  #queue: Promise<unknown> = Promise.resolve();
  #saving: Promise<void> = Promise.resolve();

  private constructor(
    client: Client<true>,
    host: AgentHost,
    projects: ProjectStore,
    access: AccessList,
    dataFolder: string,
    channels: Channels,
    laptopName: string,
    saved: { records: ThreadRecord[]; defaults: Settings; presets: PresetStore },
  ) {
    this.#client = client;
    this.#host = host;
    this.#projects = projects;
    this.access = access;
    this.#dataFolder = dataFolder;
    this.#channels = channels;
    this.#laptopName = laptopName;
    this.#records = saved.records;
    this.#defaults = saved.defaults;
    this.presets = saved.presets;
  }

  static async open(
    client: Client<true>,
    host: AgentHost,
    projects: ProjectStore,
    access: AccessList,
    dataFolder: string,
    channels: Channels,
    laptopName: string,
  ): Promise<ChatSync> {
    const defaults = await readList<[string, unknown]>(join(dataFolder, "defaults.json"), "defaults");
    const sync = new ChatSync(client, host, projects, access, dataFolder, channels, laptopName, {
      records: await readList<ThreadRecord>(join(dataFolder, "threads.json"), "threads"),
      defaults: Object.fromEntries(defaults) as Settings,
      presets: await PresetStore.open(join(dataFolder, "presets.json")),
    });
    host.on("connected", () => void sync.refresh().catch(() => {}));
    host.on("disconnected", () => sync.#closeAll());
    host.on("sessionAdded", (summary) => {
      sync.#sessions.set(summary.resource, summary);
      sync.#reconcileLater(summary.resource);
    });
    host.on("sessionChanged", (session, changes) => {
      const known = sync.#sessions.get(session);
      if (!known) return;
      sync.#sessions.set(session, { ...known, ...changes });
      sync.#reconcileLater(session);
    });
    host.on("sessionRemoved", (session) => void sync.#enqueue(() => sync.#removeDeleted(session)).catch(() => {}));
    return sync;
  }

  /** Compares every chat with its channel. Used after connecting and after linking a folder. */
  refresh(): Promise<void> {
    return this.#enqueue(async () => {
      await this.#findRepositories();
      if (!this.#host.connected) return this.#arrange();
      this.#sessions.clear();
      for (const summary of await this.#host.listSessions()) this.#sessions.set(summary.resource, summary);
      const oldestFirst = [...this.#sessions.values()].sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt));
      let failed = 0;
      for (const { resource: session } of oldestFirst) {
        await this.#reconcile(session).catch((error) => {
          // Trying again does not help when a category is full.
          if (!(error instanceof UserError)) failed++;
          console.error("Could not sync a chat:", error?.message ?? error);
        });
      }
      await this.#arrange();
      if (failed > 0) setTimeout(() => void this.refresh().catch(() => {}), RETRY_MS).unref();
      console.log(`Connected to VS Code. ${this.#mirrors.size} chats are in sync.`);
    });
  }

  async #findRepositories(): Promise<void> {
    await Promise.all(
      this.projects.map(async ({ folder }) => {
        const repository = await repositoryOf(folder);
        if (repository) this.#repositories.set(folder, repository);
        else this.#repositories.delete(folder);
      }),
    );
  }

  get laptopName(): string {
    return this.#laptopName;
  }

  get connected(): boolean {
    return this.#host.connected;
  }

  get projects(): readonly Project[] {
    return this.#projects.list();
  }

  /** Only the owner may use a locked folder, whatever access others have. */
  mayUse(userId: string, folder: string | undefined): boolean {
    return this.access.isOwner(userId) || !this.#isLocked(folder);
  }

  checkFolder(userId: string, folder: string | undefined): void {
    if (!this.mayUse(userId, folder)) throw new UserError(LOCKED);
  }

  #isLocked(folder: string | undefined): boolean {
    return this.projects.some((project) => project.locked && project.folder === folder);
  }

  /** The folders with their open chats, as the map in start-here shows them. Locked ones are only for the owner. */
  folders(withLocked = false): MapFolder[] {
    // Nothing works while VS Code is closed, and its last report can be old.
    const circleNow = (status = SessionStatus.Idle) => circleOf(this.#host.connected ? status : SessionStatus.Idle);
    return this.projects
      .filter((project) => (withLocked || !project.locked) && isShown(this.#projects, this.#channels, project))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, folder }) => ({
        name,
        repository: this.#repositories.get(folder),
        chats: this.#records
          // Discord does not list a closed thread, but a link opens it.
          .filter((record) => record.folder === folder && (record.lineId || this.#channels.exists(record.threadId)))
          .map((record) => {
            const states = this.#states.get(record.session)?.chats ?? [];
            return {
              id: record.threadId,
              circle: circleNow(this.#sessions.get(record.session)?.status),
              title: record.title,
              subAgents: Object.entries(record.subAgents ?? {}).map(([uri, { threadId, title }]) => {
                const state = states.find(({ resource }) => resource === uri);
                return { id: threadId, circle: circleNow(state?.status), title: state?.title ? titleOf(state.title) : title };
              }),
            };
          }),
      }));
  }

  /** Returns null in a channel of another laptop. */
  target(channelId: string): Target | null {
    if (this.#subAgentIn(channelId)) throw new UserError("This is a sub-agent. Use this in the chat it belongs to.");
    if (this.#chatAbove(channelId)) throw new UserError("Use this in the chat that this thread belongs to.");
    const record = this.#records.find((r) => r.threadId === channelId);
    const channel = this.#client.channels.cache.get(channelId);
    const place = channel?.isThread() ? channel.parent : channel;
    const placeId = place?.id ?? channelId;
    const topic = (place && "topic" in place && place.topic) || "";
    const isLaptopChannel = topic.startsWith(CHAT_TOPIC) || topic.startsWith(COMMANDS_TOPIC);
    if (isLaptopChannel && !record && !this.#isForCommands(placeId)) return null;
    const categoryId = (place && "parentId" in place && place.parentId) || "none";
    const project = this.projects.find(
      (p) => p.folder === record?.folder || p.channelId === placeId || p.categoryId === categoryId,
    );
    return { project, record };
  }

  /** The name of the other laptop that has its chat in this channel or thread. */
  otherChatAt(channelId: string): string | undefined {
    if (this.#isForCommands(channelId) || this.#records.some(({ threadId }) => threadId === channelId)) return undefined;
    const channel = this.#client.channels.cache.get(channelId);
    const place = channel?.isThread() ? channel.parent : channel;
    const topic = (place && "topic" in place && place.topic) || "";
    // With CHATS_AS_THREADS, a chat is a thread in a channel for commands.
    const start = [CHAT_TOPIC, ...(channel?.isThread() ? [COMMANDS_TOPIC] : [])].find((start) => topic.startsWith(start));
    const name = start && topic.slice(start.length);
    return name === this.#laptopName ? undefined : name;
  }

  /** True in the start-here of any laptop, but not in the channel of a folder, which can have the same topic. */
  isStartHere(channelId: string): boolean {
    if (channelId === this.#projects.heading?.channelId) return true;
    if (this.#isForCommands(channelId)) return false;
    const channel = this.#client.channels.cache.get(channelId);
    return Boolean(channel && !channel.isThread() && "topic" in channel && channel.topic?.startsWith(COMMANDS_TOPIC));
  }

  #isForCommands(channelId: string): boolean {
    return channelId === this.#projects.heading?.channelId || this.projects.some((p) => p.channelId === channelId);
  }

  /** True for a thread in a folder's channel that is not an open chat. */
  #isClosedChat(threadId: string): boolean {
    const channel = this.#client.channels.cache.get(threadId);
    return Boolean(channel?.isThread() && this.projects.some((p) => p.channelId && p.channelId === channel.parent?.id));
  }

  /** The chat of a thread that is not a sub-agent, such as a background command. */
  #chatAbove(threadId: string): ThreadRecord | undefined {
    const channel = this.#client.channels.cache.get(threadId);
    if (!channel?.isThread() || this.#subAgentIn(threadId)) return undefined;
    return this.#records.find((r) => r.threadId === channel.parent?.id);
  }

  settingsOf({ record }: Target): Settings {
    return record ? this.#mirrorOf(record).settings : this.#defaults;
  }

  catalogOf({ record }: Target): Catalog {
    const { models, modes, permissions } = this.#host;
    return { models, modes, permissions, agents: record ? this.#mirrorOf(record).agents : [] };
  }

  async setNotifications(notifications: boolean): Promise<void> {
    await this.#saveDefaults({ ...this.#defaults, notifications });
  }

  async applySettings({ record }: Target, settings: Settings): Promise<void> {
    if (record) return this.#mirrorOf(record).applySettings(settings);
    await this.#saveDefaults(settings);
  }

  /** How many prompts each chat shows in Discord. With 0, it shows all. */
  async setMaxPrompts(maxPrompts: number): Promise<void> {
    await this.#saveDefaults({ ...this.#defaults, maxPrompts });
  }

  async #saveDefaults(settings: Defaults): Promise<void> {
    this.#defaults = settings;
    await writeList(join(this.#dataFolder, "defaults.json"), "defaults", Object.entries(settings));
  }

  /** Chats of a project, or of every project this person may use, that are marked as done. The latest is first. */
  archivedChats({ project }: Target, userId: string): SessionSummary[] {
    return [...this.#sessions.values()]
      .filter((summary) => {
        const folder = summary.status & SessionStatus.IsArchived && this.#projectOf(summary)?.folder;
        return folder && (!project || folder === project.folder) && this.mayUse(userId, folder);
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  /** Changes the title in VS Code, and the channel follows it. Returns the new title. */
  rename({ record }: Target, input: string): string {
    if (!record) throw new UserError("Use this in the chat you want to rename.");
    if (record.isNew) throw new UserError("This chat starts with your first message. Rename it after that.");
    if (!this.#host.connected) throw new UserError("Open VS Code on the PC, then try again.");
    if (!this.#sessions.has(record.session)) throw new UserError("VS Code no longer lists this chat.");
    const title = input.trim();
    if (!title) throw new UserError("Give the chat a name.");
    this.#host.renameSession(record.session, title);
    return title;
  }

  stop({ record }: Target): void {
    if (!record) throw new UserError("Use this in the chat you want to stop.");
    if (this.#starting.has(record)) throw new UserError("This agent is still starting. Try again in a moment.");
    if (record.isNew || !this.#mirrorOf(record).stop()) throw new UserError("This agent is not working.");
  }

  /** Where the agent of a chat works, which can be a copy of the project's folder. */
  workingFolder({ project, record }: Target): string | undefined {
    const uris = (record && this.#sessions.get(record.session)?.workingDirectories) || [];
    const uri = uris.find((uri) => uri.startsWith("file:"));
    return uri ? fileURLToPath(uri) : project?.folder;
  }

  /** Not while an agent works there, because its questions would no longer reach anyone. */
  checkFolderRemovable({ name, folder }: Project): void {
    const isWorking = (record: ThreadRecord) =>
      this.#starting.has(record) || (this.#sessions.get(record.session)?.status ?? 0) & SessionStatus.InProgress;
    if (this.#records.some((record) => record.folder === folder && isWorking(record))) {
      throw new UserError(`An agent is still working in **${escapeMarkdown(name)}**. Stop it first, or wait until it is done.`);
    }
  }

  /** Deletes the folder and its chats in Discord. Nothing changes in VS Code. */
  async removeFolder(project: Project): Promise<void> {
    await this.#enqueue(async () => {
      for (const record of this.#records.filter(({ folder }) => folder === project.folder)) await this.#removeChannel(record);
      await unlinkProject(this.#projects, this.#channels, project);
    });
  }

  /** Keeps a folder for the owner, or shows it to the others again. Returns false when Discord still shows it to them. */
  async setLocked(project: Project, isLocked: boolean): Promise<boolean> {
    const save = async () => {
      const { locked: _before, ...rest } = this.#projects.find(project.folder) ?? project;
      await this.#projects.save({ ...rest, ...(isLocked && { locked: true }) });
      this.onChange();
    };
    // Saved first, so that nobody else can use it anymore while Discord still has to hide it.
    if (isLocked) await save();
    let isDone = false;
    await this.#enqueue(async () => {
      if (!isLocked) {
        const chats = this.#records.filter(({ folder }) => folder === project.folder).map(({ threadId }) => threadId);
        for (const id of [placeOf(this.#projects, project), ...chats]) {
          if (id && this.#channels.exists(id) && !(await this.#channels.show(id))) {
            throw new UserError("The bot needs the Manage Roles permission to show this folder again.");
          }
        }
        await save();
      }
      isDone = await this.#lock();
    });
    return isDone;
  }

  /** Returns the title of a chat that can be removed now. */
  checkRemovable({ record }: Target): string {
    if (!record) throw new UserError("Use this in the chat you want to remove.");
    const summary = this.#sessions.get(record.session);
    if (this.#starting.has(record) || (summary && summary.status & SessionStatus.InProgress)) {
      throw new UserError("This agent is still working. Press Stop first, or wait until it is done.");
    }
    if (!record.isNew && !this.#host.connected) throw new UserError("Open VS Code on the PC, then try again.");
    return summary?.title || record.title;
  }

  /** Marks the chat as done in VS Code, which then deletes its channel. One that VS Code no longer has is only deleted here. */
  async remove(record: ThreadRecord): Promise<void> {
    await this.#enqueue(async () => {
      const isListed = !record.isNew && (await this.#host.listSessions()).some(({ resource }) => resource === record.session);
      if (isListed) this.#host.setArchived(record.session, true);
      else await this.#removeChannel(record);
    });
  }

  async restore(target: Target, session: string, userId: string): Promise<string> {
    const summary = this.archivedChats(target, userId).find(({ resource }) => resource === session);
    if (!summary) throw new UserError("Pick a chat from the list.");
    const project = this.#projectOf(summary);
    if (project) categoryForChat(this.#projects, this.#channels, project);
    this.#host.setArchived(session, false);
    return summary.title;
  }

  #mirrorOf(record: ThreadRecord): ChatMirror {
    const mirror = this.#mirrors.get(record.session);
    if (mirror) return mirror;
    if (record.isNew) throw new UserError("This chat starts with your first message. Change its settings after that.");
    throw new UserError(
      record.tooLarge
        ? "This chat is too large to change from Discord. Use VS Code."
        : "This chat is still loading. Try again in a moment.",
    );
  }

  /** Answers a message if it belongs to a chat of this laptop. Returns false when it does not. */
  async handleMessage(message: Message<true>): Promise<boolean> {
    if (this.#isForCommands(message.channelId) && !message.system) {
      if (message.content.trim().toLowerCase() === "ping") return false;
      await message.reply("This channel is for commands. Start a chat with `/new`.");
      return true;
    }
    const record = this.#records.find((r) => r.threadId === message.channelId);
    const subAgent = this.#subAgentIn(message.channelId);
    const above = record ? undefined : this.#chatAbove(message.channelId);
    if (above && !message.system) await message.reply(`The agent does not read this thread. Write in <#${above.threadId}> instead.`);
    if (!record && !message.system && this.#isClosedChat(message.channelId)) {
      await message.reply("No agent reads this thread. Start a chat with `/new`, or bring one back with `/restore`.");
      return true;
    }
    if ((!record && !subAgent) || message.system) return Boolean(record || subAgent || above);

    const files = [...message.attachments.values()];
    const text = message.content.trim() || (files.length > 0 ? `See ${files.map(({ name }) => name).join(", ")}` : "");
    if (!text) {
      await message.reply("I can only read text, images and files. Nothing was sent to the agent.");
      return true;
    }
    try {
      this.checkFolder(message.author.id, (record ?? subAgent!.parent).folder);
      if (subAgent?.record.subAgent === "read-only") {
        throw new UserError(`This sub-agent is read-only. Write in <#${subAgent.parent.threadId}> instead.`);
      }
      const attachments = await downloadFiles(files);
      if (subAgent) {
        const mirror = this.#subMirrors.get(subAgent.uri);
        if (!mirror) throw new UserError(`This sub-agent is no longer running. Write in <#${subAgent.parent.threadId}> instead.`);
        this.#checkGuest(mirror, message.author.id);
        await mirror.send(text, attachments, "steer");
        return true;
      }
      if (record!.isNew && !this.#starting.has(record!)) {
        await this.#start(record!, message.author.id, text, attachments);
        return true;
      }
      const delivery = await this.sendTo(record!, message.author.id, text, attachments, "steer");
      let note = "Steering. The agent reads this after its current step. Use `/queue` to wait until it is done.";
      if (this.#mirrors.get(record!.session)?.needsAnswer) {
        note = "The agent waits for your answer above. It reads this message after that.";
      }
      if (record!.tooLarge) note = "Sent. This chat is very large, so the answer may only show in VS Code.";
      if (record!.tooLarge || delivery === "steer") await message.reply({ content: `-# ${note}`, flags: SILENT });
    } catch (error) {
      if (!(error instanceof UserError)) console.error("Could not pass on a message:", error);
      await message.reply(`This was not sent to the agent. ${error instanceof Error ? error.message : ""}`.trim());
    }
    return true;
  }

  async handleButton(interaction: ButtonInteraction<"cached">): Promise<void> {
    if (!this.mayUse(interaction.user.id, this.#folderAt(interaction.channelId))) {
      await interaction.reply({ content: LOCKED, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.customId.startsWith("allow:") && !this.access.canApprove(interaction.user.id)) {
      await interaction.reply({
        content: "Only the owner of this laptop, or someone they gave this right, can press Allow.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const mirror = this.#mirrorIn(interaction.channelId);
    const fields = fieldsFor(mirror?.question(interaction.customId) ?? { id: "" });
    if (fields) await interaction.showModal(toForm(interaction.customId, fields));
    else if (mirror?.press(interaction.customId)) await interaction.deferUpdate();
    else {
      await interaction.reply({
        content: "This button no longer works. It was already answered, or VS Code is closed.",
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  /** Passes on the answers filled in after pressing Answer. */
  async handleForm(interaction: ModalSubmitInteraction<"cached">): Promise<void> {
    const mirror = this.#mirrorIn(interaction.channelId);
    const request = mirror?.question(interaction.customId);
    try {
      this.checkFolder(interaction.user.id, this.#folderAt(interaction.channelId));
      if (!mirror || !request) throw new UserError("This question was already answered, or VS Code is closed.");
      this.#checkGuest(mirror, interaction.user.id);
      const values = new Map<string, readonly string[]>();
      for (const { id, options } of fieldsFor(request) ?? []) {
        const { fields } = interaction;
        values.set(id, options ? fields.getStringSelectValues(id) : [fields.getTextInputValue(id)]);
      }
      mirror.answer(request, answersFrom(request, values));
      await interaction.deferUpdate();
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      await interaction.reply({ content: error.message, flags: MessageFlags.Ephemeral });
    }
  }

  /** An agent that does not ask first would let a guest do anything on this laptop. */
  #checkGuest(mirror: ChatMirror | undefined, userId: string): void {
    if (this.access.canApprove(userId) || (mirror && asksFirst(mirror.settings))) return;
    throw new UserError("This agent works without asking permission, so only the owner of this laptop can write to it.");
  }

  #mirrorIn(id: string | null): ChatMirror | undefined {
    return [...this.#mirrors.values(), ...this.#subMirrors.values()].find((mirror) => mirror.record.threadId === id);
  }

  /** The folder of the chat or sub-agent in this channel or thread. */
  #folderAt(id: string | null): string | undefined {
    const chat = this.#records.find((record) => record.threadId === id) ?? this.#subAgentIn(id ?? "")?.parent;
    return chat?.folder;
  }

  #subAgentIn(threadId: string): { parent: ThreadRecord; uri: string; record: ThreadRecord } | undefined {
    for (const parent of this.#records) {
      for (const [uri, record] of Object.entries(parent.subAgents ?? {})) {
        if (record.threadId === threadId) return { parent, uri, record };
      }
    }
    return undefined;
  }

  /** Makes a channel for a new chat, and returns its ID. Without text, the first message in it starts the agent. */
  async newChat(
    project: Project,
    user: { id: string; name: string },
    text: string,
    attachments: MessageAttachment[],
    { settings, note }: Start = {},
  ): Promise<string> {
    this.checkFolder(user.id, project.folder);
    if (!this.#host.connected) throw new UserError("Open VS Code on the PC, then try again.");
    const title = text ? titleOf(text) : "New chat";
    const name = this.#channelName(title);
    const id = await this.#createChat(project, name, [user.id]);
    const record: ThreadRecord = { ...this.#recordIn(project, "", id, title), shownName: name, isNew: true };
    if (settings) record.startWith = settings;
    this.#records.push(record);
    await this.#save();
    await this.#enqueue(() => this.#arrange());
    const place = await this.#placeOf(id);
    if (note) await place?.send({ content: note, flags: SILENT });
    if (!text) return id;

    for (const content of splitMessage(`**${escapeMarkdown(user.name)}:**\n${text}`)) {
      const message = await place?.send({ content, flags: SILENT });
      record.firstPromptId ??= message?.id;
    }
    try {
      await this.#start(record, user.id, text, attachments);
    } catch (error) {
      throw new UserError(`${error instanceof Error ? error.message : ""} Write in <#${id}> to try again.`.trim());
    }
    return id;
  }

  async #start(record: ThreadRecord, userId: string, text: string, attachments: MessageAttachment[]): Promise<void> {
    const work = this.#startNow(record, userId, text, attachments);
    this.#starting.set(record, work);
    try {
      await work;
    } finally {
      this.#starting.delete(record);
    }
  }

  async #startNow(record: ThreadRecord, userId: string, text: string, attachments: MessageAttachment[]): Promise<void> {
    if (!this.#host.connected) throw new UserError("Open VS Code on the PC, then send it again.");
    const project = this.projects.find((p) => p.folder === record.folder);
    if (!project) throw new UserError("This folder is no longer linked.");
    const place = await this.#placeOf(record.threadId);
    if (!place) return;

    const chosen = record.startWith ?? this.#defaults;
    const settings = this.access.canApprove(userId) ? chosen : withRequests(chosen);
    // Saved before the chat exists, so that the "new chat" event does not make a second channel.
    record.session = `ahp-session:/${randomUUID()}`;
    record.typedHere = [text];
    record.askedBy = userId;
    record.settings = settings.model && { model: settings.model };
    await this.#save();
    try {
      const chat = await this.#host.createSession(record.session, project.folder, settings);
      await this.#enqueue(() => this.#openMirror(record, place, chat));
      this.#host.send(chat, text, "now", record.settings, attachments);
      record.isNew = false;
      delete record.startWith;
      await this.#save();
    } catch (error) {
      this.#mirrors.get(record.session)?.close();
      this.#mirrors.delete(record.session);
      throw new UserError(`The agent could not start. ${error instanceof Error ? error.message : ""}`.trim());
    }
  }

  /** Sends a message to a chat, and returns how it was delivered. `whenBusy` is used while the agent works. */
  async sendTo(
    record: ThreadRecord,
    userId: string,
    text: string,
    attachments: MessageAttachment[],
    whenBusy: Delivery,
  ): Promise<Delivery> {
    await this.#starting.get(record);
    if (!this.#host.connected) throw new UserError("Open VS Code on the PC, then send it again.");
    if (record.isNew) {
      await this.#start(record, userId, text, attachments);
      return "now";
    }
    const mirror = this.#mirrors.get(record.session);
    const summary = this.#sessions.get(record.session);
    const hiddenChat = !mirror && record.tooLarge ? summary?.defaultChat : undefined;
    if (!mirror && !summary) throw new UserError("VS Code no longer lists this chat. If it was deleted there, use `/remove` here.");
    if (!mirror && !hiddenChat) throw new UserError("This chat is still loading. Try again in a moment.");
    this.#checkGuest(mirror, userId);
    record.askedBy = userId;
    if (mirror) return mirror.send(text, attachments, whenBusy);

    record.typedHere.push(text);
    await this.#save();
    const delivery = summary!.status & SessionStatus.InProgress ? whenBusy : "now";
    this.#host.send(hiddenChat!, text, delivery, record.settings, attachments);
    return delivery;
  }

  #reconcileLater(session: string): void {
    this.#enqueue(async () => {
      await this.#reconcile(session);
      await this.#arrange();
    }).catch(() => {});
  }

  /** Puts every chat below its folder. When it fails, only the order is wrong, so the chats go on. */
  async #arrange(): Promise<void> {
    const chats = this.#records.map(({ threadId, folder }) => ({ channelId: threadId, folder }));
    await arrangeChats(this.#projects, this.#channels, chats).catch((error) =>
      console.error("Could not put the chats in order:", error instanceof Error ? error.message : error),
    );
    await this.#lock().catch((error) =>
      console.error("Could not lock the chats:", error instanceof Error ? error.message : error),
    );
  }

  /** Call this after someone got access or lost it. */
  async updateWriters(): Promise<void> {
    await this.#enqueue(() => this.#lock());
  }

  /**
   * Lets only people with access write in the folders and chats of this laptop. Others can still read them, except in a
   * locked folder. Returns false when the bot may not change that.
   */
  async #lock(): Promise<boolean> {
    const owners = [...this.access.ownerIds];
    const people = [...owners, ...this.access.guests().map(({ userId }) => userId)];
    const folders = this.projects.map((project) => ({ id: placeOf(this.#projects, project), folder: project.folder }));
    const chats = this.#records.filter(({ lineId }) => !lineId).map(({ threadId, folder }) => ({ id: threadId, folder }));
    for (const { id, folder } of [...folders, ...chats]) {
      if (!id || !this.#channels.exists(id)) continue;
      const isHidden = this.#isLocked(folder);
      if (await this.#channels.setWriters(id, isHidden ? owners : people, isHidden)) continue;
      if (!this.#isLockRefused) {
        console.log("People without access can still write in the chats, where the bot ignores them. To lock the chats, give the bot the Manage Roles permission.");
      }
      this.#isLockRefused = true;
      return false;
    }
    this.#isLockRefused = false;
    return true;
  }

  /** After a chat was deleted in VS Code. The list is checked too, because deleting a channel cannot be undone. */
  async #removeDeleted(session: string): Promise<void> {
    const summaries = await this.#host.listSessions();
    if (summaries.some(({ resource }) => resource === session)) return;
    this.#sessions.delete(session);
    const record = this.#records.find((r) => r.session === session);
    // An empty list can also mean that VS Code is starting or closing.
    if (record && !record.isNew && summaries.length > 0) await this.#removeChannel(record);
  }

  async #reconcile(session: string): Promise<void> {
    const summary = this.#sessions.get(session);
    const record = this.#records.find((r) => r.session === session);
    if (record?.isNew) return;
    const project = summary && this.#projectOf(summary);
    // A chat that is not listed may only be missing for now, so its channel stays.
    if (!summary || !project) return;
    if (record && record.folder !== project.folder) {
      record.folder = project.folder;
      await this.#save();
    }
    if (summary.status & SessionStatus.IsArchived) {
      if (record) await this.#removeChannel(record);
      return;
    }
    // A folder deleted in Discord stays gone until it is linked again.
    if (!summary.defaultChat || !isShown(this.#projects, this.#channels, project)) return;
    const title = titleOf(summary.title);
    const name = this.#channelName(title);
    if (!record) {
      const id = await this.#createChat(project, name);
      const added = { ...this.#recordIn(project, session, id, title), shownName: name };
      this.#records.push(added);
      await this.#save();
      const place = await this.#placeOf(added.threadId);
      if (place) await this.#openMirror(added, place, summary.defaultChat);
      return;
    }

    let place = await this.#placeOf(record.threadId);
    const isMisplaced = this.#projects.chatsAsThreads
      ? record.lineId !== project.channelId
      : Boolean(record.lineId ?? place?.isThread());
    if (isMisplaced) {
      await this.#moveChat(record, place, project, name);
      place = await this.#placeOf(record.threadId);
    }
    if (!place) return;
    if (place.isThread()) {
      // Discord closes a thread after a quiet week.
      if (place.archived && !place.locked) await place.setArchived(false);
    } else {
      const categoryId = categoryOf(this.#projects, this.#channels, project);
      // Without room there, it goes on where it is.
      if (place.parentId !== categoryId && hasRoom(this.#channels, categoryId)) await this.#channels.move(place.id, categoryId);
    }
    if (summary.title && title !== record.title) {
      record.title = title;
      await this.#save();
    }
    this.#names.set(place.id, this.#channelName(record.title), record.shownName ?? "");
    if (this.#mirrors.has(session)) return;
    if (record.tooLarge && Date.now() - (this.#triedAt.get(session) ?? 0) < TOO_LARGE_RETRY_MS) return;
    this.#triedAt.set(session, Date.now());
    await this.#openMirror(record, place, summary.defaultChat);
  }

  #channelName(title: string): string {
    return this.#projects.chatsAsThreads ? title : channelName(title, this.#projects.oneCategory);
  }

  #recordIn({ folder, channelId }: Project, session: string, threadId: string, title: string): ThreadRecord {
    return { ...newRecord(session, threadId, title), folder, ...(this.#projects.chatsAsThreads && { lineId: channelId }) };
  }

  /** Makes the channel or thread of a chat, and returns its ID. */
  async #createChat(project: Project, name: string, guests: string[] = []): Promise<string> {
    if (!this.#projects.chatsAsThreads) {
      const categoryId = categoryForChat(this.#projects, this.#channels, project);
      const id = await this.#channels.createChannel(categoryId, name, `${CHAT_TOPIC}${this.#laptopName}`);
      // At once, because its first message comes next.
      if (this.#isLocked(project.folder)) await this.#channels.setWriters(id, [...this.access.ownerIds], true);
      return id;
    }
    categoryOf(this.#projects, this.#channels, project);
    const line = await this.#placeOf(project.channelId!);
    if (!line || line.isThread()) throw new UserError(`The channel of **${project.name}** cannot have threads.`);
    const thread = await line.threads.create({ name, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek });
    await this.#join(thread, guests);
    return thread.id;
  }

  /** Discord cannot turn a channel into a thread or back, so the chat continues in a new one. */
  async #moveChat(record: ThreadRecord, old: Place | null, project: Project, name: string): Promise<void> {
    const { session, title, settings, typedHere, askedBy } = record;
    const id = await this.#createChat(project, name, askedBy ? [askedBy] : []);
    await this.#stopShowing(record);
    for (const key of Object.keys(record)) delete (record as unknown as Record<string, unknown>)[key];
    Object.assign(record, this.#recordIn(project, session, id, title), { settings, typedHere, askedBy, shownName: name });
    await this.#save();
    try {
      if (old?.isThread()) {
        await old.send({ content: `-# This chat continues in <#${id}>.`, flags: SILENT });
        await old.setArchived(true);
      } else if (old) await this.#channels.remove(old.id);
    } catch (error) {
      console.error("Could not close the old place of a chat:", error instanceof Error ? error.message : error);
    }
  }

  /**
   * Adds the owner, because Discord lists a thread under its channel only for its members.
   * Editing a mention into a message adds them without a notification, which a normal invite sends.
   */
  async #join(thread: AnyThreadChannel, guests: string[] = []): Promise<void> {
    const message = await thread.send({ content: "-# …", flags: SILENT });
    await message.edit(this.#mention([...this.access.ownerIds, ...guests]));
    await message.delete();
  }

  #mention(userIds: Iterable<string> = this.access.ownerIds) {
    const users = [...new Set(userIds)];
    return { content: users.map((id) => `<@${id}>`).join(" "), allowedMentions: { users } };
  }

  /** The channel as a mirror uses it. Only what needs the owner's attention makes a sound. */
  #threadOfMirror(place: Place, record: ThreadRecord): Thread {
    const notifies = () => this.#defaults.notifications !== false;
    return {
      send: async (text, buttons, notify = false) => {
        const components = toRows(buttons);
        const { askedBy } = record;
        const { content, allowedMentions } = this.#mention([...this.access.ownerIds, ...(askedBy ? [askedBy] : [])]);
        const message =
          notify && notifies()
            ? await place.send({ content: `${text}\n${content}`, allowedMentions, components })
            : await place.send({ content: text, components, flags: SILENT });
        return message.id;
      },
      edit: (messageId, change) => editMessage(place, messageId, change),
      sendImage: async (name, data) => {
        await place.send({ files: [new AttachmentBuilder(data, { name })], flags: SILENT });
      },
      newTurn: () => {
        if (!record.subAgent) this.#enqueue(() => this.#shorten(record)).catch(() => {});
      },
      folders: () => {
        const summary = this.#sessions.get(record.session);
        const own = (summary?.workingDirectories ?? []).filter((uri) => uri.startsWith("file:")).map((uri) => fileURLToPath(uri));
        const project = summary && this.#projectOf(summary);
        return [...own, ...(project ? [project.folder] : [])];
      },
      finished: async (text, startedHere) => {
        if (!notifies()) return;
        await new Promise((resolve) => setTimeout(resolve, READ_DELAY_MS));
        const isRead = (this.#sessions.get(record.session)?.status ?? 0) & SessionStatus.IsRead;
        if (isRead && !startedHere) return;
        const { content, allowedMentions } = this.#mention(startedHere && record.askedBy ? [record.askedBy] : undefined);
        await place.send({ content: `${text} ${content}`, allowedMentions });
      },
    };
  }

  async #openMirror(record: ThreadRecord, place: Place, chat: string): Promise<void> {
    if (this.#mirrors.has(record.session)) return;
    const mirror = new ChatMirror(record, this.#host, this.#threadOfMirror(place, record), () => this.#save());
    this.#mirrors.set(record.session, mirror);
    try {
      await this.#host.watchChat(chat, (state) => {
        mirror.setChat(state);
        this.#showTasks(record, state.backgroundWork);
      });
      let isFirst = true;
      await this.#host.watchSession(record.session, (state) => {
        mirror.setSession(state);
        this.#states.set(record.session, state);
        this.#showSubAgents(record, state, isFirst);
        isFirst = false;
        this.onChange();
      });
    } catch (error) {
      mirror.close();
      this.#mirrors.delete(record.session);
      if (!(error instanceof ChatTooLargeError)) throw error;
      if (record.tooLarge) return;
      record.tooLarge = true;
      await this.#save();
      await place.send(`-# ${error.message} Open it in VS Code to read it. You can still write to it here.`);
      return;
    }
    if (record.tooLarge) {
      record.tooLarge = false;
      await this.#save();
    }
  }

  /** Deletes the oldest prompts of a chat in Discord, each with everything that belongs to it. VS Code keeps them. */
  async #shorten(record: ThreadRecord): Promise<void> {
    const max = this.#defaults.maxPrompts ?? DEFAULT_PROMPTS;
    if (max === 0 || !this.#records.includes(record)) return;
    const messages: ChannelMessage[] = [];
    for (let page = PAGE; page === PAGE; ) {
      const older = await this.#channels.messagesIn(record.threadId, PAGE, messages.at(-1)?.id);
      messages.push(...older);
      page = older.length;
    }
    messages.reverse();
    const { firstPromptId, messageIds } = record;
    const first = firstToKeep(messages, max, { firstPromptId, latestAnswerId: messageIds[0] });
    if (!first) return;
    const isOld = (id: string) => BigInt(id) < BigInt(first);
    const old = messages.filter(({ id, isPinned }) => isOld(id) && !isPinned).map(({ id }) => id);
    if (old.length > 0 && !(await this.#channels.removeMessages(record.threadId, old))) {
      if (!this.#isShortenRefused) console.log(`Chats show all prompts. To keep only the latest ${max}, give the bot the Manage Messages permission.`);
      this.#isShortenRefused = true;
      return;
    }
    for (const [uri, { threadId, finished }] of Object.entries(record.subAgents ?? {})) {
      if (!isOld(threadId) || !finished || this.#subMirrors.has(uri)) continue;
      const thread = await this.#placeOf(threadId);
      if (thread?.isThread() && !thread.manageable) continue;
      this.#names.forget(threadId);
      if (thread) await thread.delete();
      // It gets no new thread, unless it works again.
      this.#oldSubAgents.add(uri);
      delete record.subAgents![uri];
      await this.#save();
    }
  }

  /** Gives each sub-agent a thread, and keeps the names of the threads up to date. */
  #showSubAgents(record: ThreadRecord, state: SessionState, isFirst = false): void {
    // A thread cannot hold another one.
    if (this.#projects.chatsAsThreads) return;
    for (const chat of state.chats ?? []) {
      const { resource: uri, status, origin, interactivity } = chat;
      if (origin?.kind !== ChatOriginKind.Tool || interactivity === ChatInteractivity.Hidden) continue;
      const isWorking = Boolean(status & SessionStatus.InProgress);
      const known = record.subAgents?.[uri];
      if (!known && isFirst && !isWorking) this.#oldSubAgents.add(uri);
      if (!known && !isWorking && this.#oldSubAgents.has(uri)) continue;

      // The last name of a read-only one is set together with its lock.
      const isLocked = known?.subAgent === "read-only" && known.finished;
      if (known && !isLocked) {
        const title = chat.title ? titleOf(chat.title) : known.title;
        this.#names.set(known.threadId, threadName(status, title), known.shownName ?? "");
      }
      const mirror = this.#subMirrors.get(uri);
      mirror?.setSession(state);
      if (mirror && !isWorking) this.#closeWhenDone(uri, mirror, status);
      if (!mirror && (!known?.finished || isWorking)) void this.#openSubAgent(record, chat);
    }
  }

  async #openSubAgent(record: ThreadRecord, chat: ChatSummary): Promise<void> {
    const uri = chat.resource;
    if (this.#openingSubAgents.has(uri)) return;
    this.#openingSubAgents.add(uri);
    try {
      const channel = await this.#placeOf(record.threadId);
      if (!channel || channel.isThread()) return;
      let subAgent = record.subAgents?.[uri];
      const known = subAgent && (await this.#placeOf(subAgent.threadId));
      if (subAgent && known?.isThread() && known.locked) {
        if (known.manageable) {
          await known.edit({ archived: false, locked: false });
          subAgent.openedAfter = subAgent.turnId;
          await this.#save();
          this.#names.set(known.id, threadName(SessionStatus.InProgress, subAgent.title), subAgent.shownName ?? "");
        } else {
          // Without the Manage Threads permission, the bot can lock a thread but not open it again.
          subAgent = undefined;
        }
      }
      if (!subAgent) {
        const title = chat.title ? titleOf(chat.title) : "Sub-agent";
        // VS Code lists a sub-agent just before it starts.
        const name = threadName(SessionStatus.InProgress, title);
        const created = await channel.threads.create({ name, autoArchiveDuration: ThreadAutoArchiveDuration.OneHour });
        const isReadOnly = chat.interactivity === ChatInteractivity.ReadOnly;
        subAgent = {
          ...newRecord(record.session, created.id, title),
          shownName: name,
          subAgent: isReadOnly ? "read-only" : "full",
        };
        (record.subAgents ??= {})[uri] = subAgent;
        await this.#save();
        await this.#join(created);
      }
      const thread = await this.#placeOf(subAgent.threadId);
      if (!thread) return;
      const mirror = new ChatMirror(subAgent, this.#host, this.#threadOfMirror(thread, subAgent), () => this.#save());
      this.#subMirrors.set(uri, mirror);
      await this.#host.watchChat(uri, (state) => mirror.setChat(state));
    } catch (error) {
      this.#subMirrors.get(uri)?.close();
      this.#subMirrors.delete(uri);
      console.error("Could not show a sub-agent:", error instanceof Error ? error.message : error);
      return;
    } finally {
      this.#openingSubAgents.delete(uri);
    }
    // It may have finished while its thread was being made.
    const latest = this.#states.get(record.session);
    if (latest && this.#subMirrors.has(uri)) this.#showSubAgents(record, latest);
  }

  /**
   * Locks the thread of a read-only sub-agent once its answer is shown, and stops watching it.
   * Not earlier, because the bot cannot post in a locked thread either.
   */
  #closeWhenDone(uri: string, mirror: ChatMirror, status: number): void {
    const { record } = mirror;
    if (record.subAgent !== "read-only") return;
    void mirror
      .settled()
      .then(async () => {
        const isShown = record.finished && record.openedAfter !== record.turnId;
        if (!isShown || this.#subMirrors.get(uri) !== mirror) return;
        mirror.close();
        this.#subMirrors.delete(uri);
        this.#names.forget(record.threadId);
        await this.#host.unwatch(uri).catch(() => {});
        const thread = await this.#placeOf(record.threadId);
        if (!thread?.isThread()) return;
        const name = threadName(status, record.title);
        delete record.openedAfter;
        if (thread.manageable) {
          await thread.edit({ locked: true });
          await this.#save();
          this.#names.set(thread.id, name, record.shownName ?? "");
          return;
        }
        // The bot cannot rename it afterwards.
        await thread.edit({ name, locked: true });
        record.shownName = name;
        await this.#save();
      })
      .catch((error) => console.error("Could not lock a sub-agent's thread:", error instanceof Error ? error.message : error));
  }

  /** Gives each command that keeps running in the background a thread, until the command ends. */
  #showTasks(record: ThreadRecord, work: readonly BackgroundWork[] = []): void {
    if (this.#projects.chatsAsThreads) return;
    // Sub-agents already have a thread.
    const tasks = work.filter(({ kind }) => kind !== BackgroundWorkKind.Subagent);
    const before = this.#tasks.get(record.session);
    this.#tasks.set(record.session, tasks);
    const ids = (list: readonly BackgroundWork[]) => list.map(({ id }) => id).join("\n");
    if (before ? ids(before) !== ids(tasks) : tasks.length > 0 || record.tasks) this.#updateTasksLater(record);
  }

  #updateTasksLater(record: ThreadRecord): void {
    this.#enqueue(() => this.#updateTasks(record)).catch(() => {});
  }

  async #updateTasks(record: ThreadRecord): Promise<void> {
    const running = this.#tasks.get(record.session);
    if (!running || !this.#mirrors.has(record.session)) return;
    for (const [id, { threadId, title, noteId }] of Object.entries(record.tasks ?? {})) {
      if (running.some((task) => task.id === id)) continue;
      const thread = await this.#placeOf(threadId);
      if (thread?.isThread() && thread.manageable) {
        const channel = await this.#placeOf(record.threadId);
        await thread.delete();
        if (noteId && channel) await channel.messages.delete(noteId).catch(() => {});
      } else if (thread?.isThread() && !thread.archived) {
        // Someone may have closed it already.
        await thread.edit({ name: threadName(SessionStatus.Idle, title), archived: true });
      }
      delete record.tasks![id];
      await this.#save();
    }
    for (const task of running) {
      if (record.tasks?.[task.id]) continue;
      const wait = Date.parse(task.startedAt) + TASK_DELAY_MS - Date.now();
      if (wait > 0) {
        setTimeout(() => this.#updateTasksLater(record), wait).unref();
        continue;
      }
      const channel = await this.#placeOf(record.threadId);
      if (!channel || channel.isThread()) return;
      const title = titleOf(task.label);
      const thread = await channel.threads.create({
        name: threadName(SessionStatus.InProgress, title),
        autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      });
      const noteId = await noteAbout(channel, thread.id);
      (record.tasks ??= {})[task.id] = { threadId: thread.id, title, ...(noteId && { noteId }) };
      await this.#save();
      await this.#join(thread);
      await thread.send({ content: renderTask(task), flags: SILENT });
    }
  }

  /** Stops showing a chat and deletes its channel. A thread is only closed when the bot may not delete it. */
  async #removeChannel(record: ThreadRecord): Promise<void> {
    await this.#stopShowing(record);
    const place = await this.#placeOf(record.threadId);
    if (place?.isThread()) await (place.manageable ? place.delete() : place.setArchived(true));
    else if (place) await this.#channels.remove(place.id);
    this.#records.splice(this.#records.indexOf(record), 1);
    await this.#save();
  }

  async #stopShowing(record: ThreadRecord): Promise<void> {
    this.#names.forget(record.threadId);
    this.#tasks.delete(record.session);
    const mirror = this.#mirrors.get(record.session);
    if (mirror) {
      await mirror.settled();
      mirror.close();
      this.#mirrors.delete(record.session);
      for (const uri of [mirror.chatUri, record.session]) if (uri) await this.#host.unwatch(uri).catch(() => {});
    }
    for (const [uri, { threadId }] of Object.entries(record.subAgents ?? {})) {
      this.#names.forget(threadId);
      if (!this.#subMirrors.has(uri)) continue;
      this.#subMirrors.get(uri)!.close();
      this.#subMirrors.delete(uri);
      await this.#host.unwatch(uri).catch(() => {});
    }
  }

  /** Finds a channel or thread. One that was deleted in Discord stays gone, and its chat is left alone. */
  async #placeOf(id: string): Promise<Place | null> {
    try {
      const channel = await this.#client.channels.fetch(id);
      return channel?.isThread() || channel?.type === ChannelType.GuildText ? channel : null;
    } catch (error) {
      if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownChannel) return null;
      throw error;
    }
  }

  #projectOf(summary: SessionSummary): Project | undefined {
    const uris = [summary.project?.uri, summary.workingDirectories?.[0]].filter((uri) => uri !== undefined);
    return this.projects.find((project) => uris.some((uri) => isSameFolder(uri, project.folder)));
  }

  #closeAll(): void {
    for (const mirror of [...this.#mirrors.values(), ...this.#subMirrors.values()]) mirror.close();
    this.#mirrors.clear();
    this.#subMirrors.clear();
    this.#tasks.clear();
    this.onChange();
    console.log("VS Code was closed. The bot reconnects when it is open again.");
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(work);
    this.#queue = result
      .catch((error) => console.error("Could not sync a chat:", error?.message ?? error))
      .then(() => this.onChange());
    return result;
  }

  #save(): Promise<void> {
    this.onChange();
    const file = join(this.#dataFolder, "threads.json");
    this.#saving = this.#saving.catch(() => {}).then(() => writeList(file, "threads", this.#records));
    return this.#saving;
  }
}

function newRecord(session: string, threadId: string, title: string): ThreadRecord {
  return {
    session,
    threadId,
    title,
    turnId: null,
    messageIds: [],
    showPrompt: true,
    typedHere: [],
    approvals: {},
  };
}

function titleOf(text: string): string {
  const line = text.trim().split("\n")[0]!.trim();
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line || "New chat";
}

/** The message with which Discord says that a thread was made. Without it, the thread works too. */
async function noteAbout(channel: TextChannel, threadId: string): Promise<string | undefined> {
  const latest = await channel.messages.fetch({ limit: 10 }).catch(() => null);
  return latest?.find(({ type, reference }) => type === MessageType.ThreadCreated && reference?.channelId === threadId)?.id;
}

async function editMessage(
  thread: Place,
  messageId: string,
  { text, buttons }: { text?: string; buttons: Button[] },
): Promise<void> {
  const edit = () => thread.messages.edit(messageId, { content: text, components: toRows(buttons) });
  try {
    await edit();
  } catch (error) {
    const code = error instanceof DiscordAPIError ? error.code : null;
    if (code === RESTJSONErrorCodes.UnknownMessage) return;
    // Discord archives quiet threads by itself.
    if (!thread.isThread()) throw error;
    if (code !== RESTJSONErrorCodes.InvalidActionOnArchivedThread && !thread.archived) throw error;
    await thread.setArchived(false);
    await edit();
  }
}

/** A form with one part per question. Discord limits how long each text can be. */
export function toForm(id: string, fields: readonly Field[]): ModalBuilder {
  const short = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
  const form = new ModalBuilder().setCustomId(id).setTitle("Answer the agent");
  for (const { id: fieldId, label, description, required, options, min, max, value } of fields) {
    const part = new LabelBuilder().setLabel(short(label, 45));
    if (description) part.setDescription(short(description, 100));
    if (options) {
      part.setStringSelectMenuComponent(
        new StringSelectMenuBuilder()
          .setCustomId(fieldId)
          .setRequired(required)
          .setMinValues(required ? min : 0)
          .setMaxValues(max)
          .addOptions(
            options.map((option, index) => ({
              label: short(option.label, 100),
              value: String(index),
              default: option.selected,
              ...(option.description && { description: short(option.description, 100) }),
            })),
          ),
      );
    } else {
      const input = new TextInputBuilder().setCustomId(fieldId).setStyle(TextInputStyle.Paragraph).setRequired(required);
      if (value) input.setValue(value);
      part.setTextInputComponent(input);
    }
    form.addLabelComponents(part);
  }
  return form;
}

function toRows(buttons: Button[]): ActionRowBuilder<ButtonBuilder>[] {
  if (buttons.length === 0) return [];
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      buttons.map(({ id, label, style, disabled = false }) =>
        new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(STYLES[style]).setDisabled(disabled),
      ),
    ),
  ];
}
