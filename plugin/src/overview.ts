import { ComponentType, escapeMarkdown, MessageFlags } from "discord.js";
import { type Command, commandGroups } from "./guide.ts";
import { folderBlocks, type MapFolder, readMap, statusOf } from "./map.ts";
import type { ChannelMessage, Channels } from "./projects.ts";
import { type ComponentMessage, type EmbedMessage, STAY_MS, text } from "./start-here.ts";

/** The bots of all laptops find the channel by its topic, so that they share one. */
export const OVERVIEW_TOPIC = "Every laptop, its agents and all commands";
const OVERVIEW_NAME = "general-view";
/** How the messages start. The bots recognize each other's by it. */
const LAPTOP_TITLE = "### 💻 ";
/** A laptop whose bot does not write here itself. It is not the same as above, because such a bot cannot be asked anything. */
const COPY_TITLE = "### 🖥️ ";
const GENERAL_TITLE = "# General view";
const SOON_MS = 2000;
const BEAT_MS = 5 * 60_000;
const PAGE = 100;
/** A start-here has two messages that stay, and what was written in the last ten minutes. */
const START_PAGE = 50;
const LEFT_MS = 2 * 60_000;
/** Leaves room for the lines around the folders. Discord allows 4000 characters in all texts of a message. */
const MAX_FOLDERS_TEXT = 2600;
const MAX_PRESETS_TEXT = 600;
const MAX_COPY_TEXT = 3400;
const PRESETS_LABEL = "🎛️ Presets";
/** People with access, after the owner. */
const ACCESS = " · 🔑 ";

export interface Laptop {
  name: string;
  letters?: string;
  folders: readonly MapFolder[];
  isConnected: boolean;
  owners: readonly string[];
  /** People with access. */
  guests: readonly string[];
  presets: readonly { name: string; text: string }[];
  /** Where people add its commands to their account. */
  link: string;
}

/** A laptop as the other bots read it from its message. */
export interface SeenLaptop {
  botId: string;
  name: string;
  owners: string[];
  /** People with access. */
  guests: string[];
  folders: { name: string; repository?: string }[];
  presets: string[];
}

/** What one laptop shows. The time tells the others whether its bot is still running. */
export function laptopView(serverId: string, laptop: Laptop, now = Date.now()): ComponentMessage {
  const { name, letters, folders, isConnected, owners, guests, presets, link } = laptop;
  const mention = (ids: readonly string[]) => ids.slice(0, 5).map((id) => `<@${id}>`).join(", ");
  const people = `👤 ${mention(owners)}${guests.length > 0 ? `${ACCESS}${mention(guests)}` : ""}`;
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [
      {
        type: ComponentType.Container,
        components: [
          text(`${titleOf(LAPTOP_TITLE, name, letters)}\n${statusOf(folders, isConnected)}\n${people}`),
          ...folderBlocks(serverId, folders, MAX_FOLDERS_TEXT, true),
          ...(presets.length > 0
            ? [{ type: ComponentType.Collapsible as const, items: [{ label: PRESETS_LABEL, components: [text(presetLines(presets))] }] }]
            : []),
          text(`-# Updated <t:${Math.floor(now / 1000)}:R> · [Add its commands to your account](${link})`),
        ],
      },
    ],
  };
}

/** A laptop whose bot does not write here yet, with what the map in its start-here shows. */
export function copyView(serverId: string, start: { id: string; laptop: string; letters?: string }, folders: readonly MapFolder[]): ComponentMessage {
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [
      {
        type: ComponentType.Container,
        components: [
          text(`${titleOf(COPY_TITLE, start.laptop, start.letters)}\n${statusOf(folders, true)}`),
          ...folderBlocks(serverId, folders, MAX_COPY_TEXT),
          text(`-# Copied from <#${start.id}>. It shows more here once its bot is updated.`),
        ],
      },
    ],
  };
}

function titleOf(start: string, name: string, letters?: string): string {
  return `${start}${escapeMarkdown(name)}${letters ? ` · ${letters}` : ""}`;
}

function presetLines(presets: Laptop["presets"]): string {
  let shown = "";
  for (const [index, { name, text: settings }] of presets.entries()) {
    const line = `**${escapeMarkdown(name)}**: ${settings}\n`;
    if (shown.length + line.length > MAX_PRESETS_TEXT) return `${shown}-# and ${presets.length - index} more`;
    shown += line;
  }
  return shown.trimEnd();
}

/** Reads what the bot of a laptop wrote, or returns undefined for any other message. */
export function readLaptop({ authorId, isBot, title, components }: ChannelMessage): SeenLaptop | undefined {
  if (!isBot || !title.startsWith(LAPTOP_TITLE) || !components) return undefined;
  const parts = (components()[0] as { components?: any[] } | undefined)?.components ?? [];
  const [heading = "", , people = ""] = String(parts[0]?.content ?? "").split("\n");
  const [, name = ""] = /^### 💻 (.*?)(?: · [\p{L}\p{N}]+)?$/u.exec(heading) ?? [];
  const idsIn = (value = "") => [...value.matchAll(/<@(\d+)>/g)].map(([, id]) => id!);
  const [owners, guests] = people.split(ACCESS);
  const items: { label: string; description?: string | null; components: { content?: string }[] }[] = parts.flatMap(({ items = [] }) => items);
  const presetText = items.find(({ label }) => label === PRESETS_LABEL)?.components[0]?.content ?? "";
  const folders = items
    .filter(({ label }) => label !== PRESETS_LABEL)
    .map(({ label, description }) => ({ name: label.replace(/^📁 /u, ""), repository: description ?? undefined }));
  const presets = [...presetText.matchAll(/^\*\*(.+?)\*\*: /gm)].map(([, preset]) => preset!.replace(/\\(.)/g, "$1"));
  return { botId: authorId, name: name.replace(/\\(.)/g, "$1"), owners: idsIn(owners), guests: idsIn(guests), folders, presets };
}

/** What is the same for everyone. Its commands have no links, because those belong to one laptop. */
export function generalView(commands: Iterable<Command>): EmbedMessage {
  const groups = commandGroups(commands, (command) => `\`/${command}\``);
  return {
    content: GENERAL_TITLE,
    // Takes away the buttons that this message once had.
    components: [],
    embeds: [
      {
        title: "How it works",
        description: [
          "Each 📁 is a folder on someone's laptop. The letters before its name show whose it is, as in the list above.",
          "Each channel in it is a chat with an agent. A thread is a sub-agent, or a command that runs in the background.",
          "**🌀** working · **⚪** finished · **🟡** needs its owner: a question, a permission or an error",
          "You can read every chat. To work on someone else's laptop, they give you access with `/access give`.",
          "You always use your own bot. In a chat of someone who gave you access, your commands work on that chat.",
          "`/new` in a chat starts another one in the same folder, on the same laptop. In `start-here`, it asks whose laptop it is for.",
          "To see only the commands of your own bot, add them to your account with the link above.",
          "Commands about your own things, such as presets and settings for new chats, always stay on your laptop.",
          "A chat shows only its latest prompts here. The whole chat stays in VS Code.",
          "A 💻 that was not updated for more than ten minutes is off, or its bot is. A 🖥️ is a copy of a laptop's map, because its bot needs an update.",
          "Other messages in this channel are deleted after ten minutes.",
        ].join("\n"),
      },
      { title: "Commands", description: groups.map(([title, lines]) => `**${title}**\n${lines.join("\n")}`).join("\n\n") },
    ],
  };
}

/**
 * Keeps this laptop's part of the shared channel up to date. One of the bots also keeps the general message, below all
 * laptops, and deletes what people write there. It reads the channel each time, because the other bots change it too.
 */
export class Overview {
  readonly #channels: Channels;
  readonly #botId: string;
  readonly #laptop: () => Laptop;
  readonly #commands: () => Iterable<Command>;
  readonly #serverId: string;
  #channelId: string | undefined;
  #shownLaptop = "";
  #shownGeneral = "";
  /** The copies of other laptops, by their start-here. */
  readonly #shownCopies = new Map<string, string>();
  #updatedAt = 0;
  #queue: Promise<void> = Promise.resolve();
  #waiting: NodeJS.Timeout | undefined;
  #tidying: NodeJS.Timeout | undefined;
  #isRefused = false;

  constructor(channels: Channels, serverId: string, botId: string, laptop: () => Laptop, commands: () => Iterable<Command>) {
    this.#channels = channels;
    this.#serverId = serverId;
    this.#botId = botId;
    this.#laptop = laptop;
    this.#commands = commands;
  }

  get channelId(): string | undefined {
    return this.#channelId;
  }

  /** Updates now, and then at least every five minutes. */
  start(): Promise<void> {
    setInterval(() => void this.update(), BEAT_MS).unref();
    return this.update();
  }

  updateSoon(): void {
    this.#waiting ??= setTimeout(() => {
      this.#waiting = undefined;
      void this.update();
    }, SOON_MS).unref();
  }

  update(): Promise<void> {
    this.#queue = this.#queue
      .then(() => this.#show())
      .catch((error) => console.error("Could not update the general view:", error instanceof Error ? error.message : error));
    return this.#queue;
  }

  async #open(): Promise<string> {
    const known = this.#channels.withTopic(OVERVIEW_TOPIC);
    if (known) return known;
    const id = await this.#channels.createChannel(null, OVERVIEW_NAME, OVERVIEW_TOPIC);
    await this.#channels.placeFirst(id).catch((error) => console.error("Could not put the general view first:", error?.message ?? error));
    return id;
  }

  /** Call this when a message changed, because it can be a map that is copied. */
  changedIn(channelId: string): void {
    if (this.#shownCopies.has(channelId)) this.updateSoon();
  }

  /** Every laptop whose bot writes here, in the order of the channel. */
  async laptops(): Promise<SeenLaptop[]> {
    if (!this.#channelId) return [];
    const messages = await this.#channels.messagesIn(this.#channelId, PAGE);
    return messages.reverse().flatMap((message) => readLaptop(message) ?? []);
  }

  async #show(): Promise<void> {
    const channelId = (this.#channelId = await this.#open());
    const messages = (await this.#channels.messagesIn(channelId, PAGE)).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const laptops = messages.filter(({ isBot, title }) => isBot && title.startsWith(LAPTOP_TITLE));
    const own = await this.#showLaptop(channelId, laptops);
    const generals = messages.filter(({ isBot, title }) => isBot && title.startsWith(GENERAL_TITLE));
    // When two bots made a general message, the one of the older bot stays.
    const isOldest = generals.every(({ authorId }) => BigInt(this.#botId) <= BigInt(authorId));
    const isKeeper = isOldest && (generals.length === 0 || generals.some(({ authorId }) => authorId === this.#botId));
    const copies = await this.#showCopies(channelId, messages, laptops, isKeeper);
    const newest = [own, ...copies, ...laptops.map(({ id }) => id)].reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b));
    await this.#showGeneral(channelId, generals, newest, isKeeper);
    // A request to another laptop that was never answered, for example because this bot was stopped.
    const isLeft = ({ authorId, isBot, createdAt }: ChannelMessage) => isBot && authorId === this.#botId && Date.now() - createdAt > LEFT_MS;
    for (const message of messages.filter(isLeft)) {
      if (![LAPTOP_TITLE, COPY_TITLE, GENERAL_TITLE].some((title) => message.title.startsWith(title))) await this.#channels.removeMessage(channelId, message.id);
    }
    if (isKeeper) await this.#deleteOld(channelId, messages.filter(({ isBot }) => !isBot));
  }

  /** Returns the ID of the message of this laptop. */
  async #showLaptop(channelId: string, laptops: readonly ChannelMessage[]): Promise<string> {
    const [own, ...extra] = laptops.filter(({ authorId }) => authorId === this.#botId);
    for (const { id } of extra) await this.#channels.removeMessage(channelId, id);
    const laptop = this.#laptop();
    const message = laptopView(this.#serverId, laptop);
    const shown = JSON.stringify(laptopView(this.#serverId, laptop, 0));
    const isOld = Date.now() - this.#updatedAt >= BEAT_MS - SOON_MS;
    let id = own?.id;
    if (!id || ((shown !== this.#shownLaptop || isOld) && !(await this.#channels.edit(channelId, id, message)))) {
      id = await this.#channels.post(channelId, message);
      this.#updatedAt = Date.now();
    } else if (shown !== this.#shownLaptop || isOld) this.#updatedAt = Date.now();
    this.#shownLaptop = shown;
    return id;
  }

  /** Shows the laptops whose bots do not write here, and removes the copy of one that does. Returns the IDs of the messages. */
  async #showCopies(
    channelId: string,
    messages: readonly ChannelMessage[],
    laptops: readonly ChannelMessage[],
    isKeeper: boolean,
  ): Promise<string[]> {
    const old = messages.filter(({ authorId, isBot, title }) => isBot && authorId === this.#botId && title.startsWith(COPY_TITLE));
    const here = new Set([this.#laptop().name, ...laptops.map((message) => readLaptop(message)?.name)]);
    const missing = isKeeper ? this.#channels.startHeres().filter(({ laptop }) => !here.has(laptop)) : [];
    const kept: string[] = [];
    for (const start of missing) {
      const candidates = await this.#channels.messagesIn(start.id, START_PAGE);
      const folders = candidates.flatMap(({ isBot, components }) => (isBot && components && readMap(components())) || []);
      if (folders.length === 0) continue;
      const message = copyView(this.#serverId, start, folders);
      const shown = JSON.stringify(message);
      let id = old.find(({ components }) => JSON.stringify(components?.()).includes(`<#${start.id}>`))?.id;
      if (!id || (shown !== this.#shownCopies.get(start.id) && !(await this.#channels.edit(channelId, id, message)))) {
        id = await this.#channels.post(channelId, message);
      }
      this.#shownCopies.set(start.id, shown);
      kept.push(id);
    }
    for (const { id } of old) if (!kept.includes(id)) await this.#channels.removeMessage(channelId, id);
    for (const id of this.#shownCopies.keys()) if (!missing.some((start) => start.id === id)) this.#shownCopies.delete(id);
    return kept;
  }

  /** Keeps the general message below all laptops. */
  async #showGeneral(channelId: string, generals: readonly ChannelMessage[], newestLaptop: string, isKeeper: boolean): Promise<void> {
    const own = generals.filter(({ authorId }) => authorId === this.#botId);
    const current = isKeeper ? own.findLast(({ id }) => BigInt(id) > BigInt(newestLaptop)) : undefined;
    for (const { id } of own) if (id !== current?.id) await this.#channels.removeMessage(channelId, id);
    if (!isKeeper) return;
    const message = generalView(this.#commands());
    const shown = JSON.stringify(message);
    if (!current || (shown !== this.#shownGeneral && !(await this.#channels.edit(channelId, current.id, message)))) {
      await this.#channels.post(channelId, message);
    }
    this.#shownGeneral = shown;
  }

  async #deleteOld(channelId: string, others: readonly ChannelMessage[]): Promise<void> {
    for (const { id, createdAt } of others) {
      const wait = createdAt + STAY_MS - Date.now();
      if (wait > 0) {
        // The oldest is first, so the others can wait longer.
        clearTimeout(this.#tidying);
        this.#tidying = setTimeout(() => void this.update(), wait).unref();
        return;
      }
      if (await this.#channels.removeMessage(channelId, id)) continue;
      if (!this.#isRefused) console.log("The bot may not delete messages of others in the general view. Give it the Manage Messages permission.");
      this.#isRefused = true;
      return;
    }
  }
}
