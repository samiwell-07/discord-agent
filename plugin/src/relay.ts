import type { DiscordFile } from "./files.ts";
import { UserError } from "./projects.ts";
import type { SeenLaptop } from "./overview.ts";
import type { Values } from "./settings.ts";

const REQUEST_FILE = "request.json";
const ANSWER_FILE = "answer.json";
/** Starting an agent can take a while. */
const TIMEOUT_MS = 60_000;
/** The other bot needs a moment to read an answer. */
const READ_MS = 10_000;
const MAX_REQUEST_BYTES = 100_000;
/** An answer can have a whole diff. Discord takes files of up to 10 MB from a bot. */
const MAX_ANSWER_BYTES = 9_000_000;
/** What someone with access may ask for from their own bot. Commands about the laptop itself are never in it. */
export const RELAYED = new Set([
  "new",
  "remove",
  "rename",
  "stop",
  "queue",
  "changes",
  "preset",
  "settings",
  "model",
  "thinking_effort",
  "context_size",
  "agent",
  "mode",
  "permissions",
]);

/** A command that someone used on the bot of another laptop. */
export interface RelayedCommand {
  userId: string;
  userName: string;
  command: string;
  channelId: string;
  /** The options that were filled in. */
  inputs: Record<string, string>;
  files: DiscordFile[];
}

/** What the other laptop answers. */
export interface RelayedAnswer {
  text: string;
  /** The menus with the settings of the chat, as Discord's components. */
  panel?: object[];
  /** The settings that the chat has now. */
  settings?: Values;
  /** Every changed line. */
  diff?: string;
}

/** A message in the general view with a file. */
export interface RelayMessage {
  id: string;
  authorId: string;
  files: readonly { name: string; url: string; size: number }[];
}

/** What the bots use to talk to each other. */
export interface RelayChannel {
  /** Returns the ID of the new message. */
  post(content: string, fileName: string, data: string): Promise<string>;
  remove(messageId: string): Promise<unknown>;
  read(url: string): Promise<string>;
}

export interface RelayRules {
  /** True when the owner of this laptop accepted this bot for this person. */
  accepts(botId: string, userId: string): boolean;
  /** Does what was asked, and returns the answer for the person. */
  run(command: RelayedCommand): Promise<RelayedAnswer>;
  laptops(): Promise<SeenLaptop[]>;
}

/**
 * Passes commands on to the bot of another laptop, and does what other bots ask. Only a bot itself can work on its
 * laptop, and Discord makes sure that a message really is from the bot it says.
 */
export class Relay {
  readonly #channel: RelayChannel;
  readonly #botId: string;
  readonly #rules: RelayRules;
  readonly #timeoutMs: number;
  /** The requests that wait for an answer, by their message. */
  readonly #waiting = new Map<string, { botId: string; resolve: (answer: RelayedAnswer) => void }>();

  constructor(channel: RelayChannel, botId: string, rules: RelayRules, timeoutMs = TIMEOUT_MS) {
    this.#channel = channel;
    this.#botId = botId;
    this.#rules = rules;
    this.#timeoutMs = timeoutMs;
  }

  /** The other laptops that someone has access to. */
  async laptopsFor(userId: string): Promise<SeenLaptop[]> {
    return (await this.#rules.laptops()).filter(({ botId, guests }) => botId !== this.#botId && guests.includes(userId));
  }

  /** The laptops that belong to someone. */
  async laptopsOf(userId: string): Promise<SeenLaptop[]> {
    return (await this.#rules.laptops()).filter(({ botId, owners }) => botId !== this.#botId && owners.includes(userId));
  }

  /** The laptop with this name, when this person has access to it. */
  async laptopNamed(name: string, userId: string): Promise<SeenLaptop> {
    if (!(await this.#rules.laptops()).some((other) => other.name === name)) {
      throw new UserError(
        `Your commands do not work on **${name}** yet, because its bot needs an update. Until then, type \`/\` and pick the command that has the picture of its bot.`,
      );
    }
    const laptop = (await this.laptopsFor(userId)).find((other) => other.name === name);
    if (!laptop) throw new UserError(`You have no access to **${name}**. Its owner can give it with \`/access give\`.`);
    return laptop;
  }

  /** Returns what the other laptop answered. */
  async send(laptop: SeenLaptop, command: RelayedCommand): Promise<RelayedAnswer> {
    const data = JSON.stringify({ to: laptop.botId, ...command });
    const id = await this.#channel.post(`-# 📨 <@${command.userId}> uses \`/${command.command}\` on **${laptop.name}**`, REQUEST_FILE, data);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<RelayedAnswer>((resolve, reject) => {
        this.#waiting.set(id, { botId: laptop.botId, resolve });
        const silent = new UserError(`**${laptop.name}** did not answer. Its bot is off, or it needs an update.`);
        timer = setTimeout(() => reject(silent), this.#timeoutMs);
      });
    } finally {
      clearTimeout(timer);
      this.#waiting.delete(id);
      await this.#channel.remove(id).catch(() => {});
    }
  }

  /** Call this for each message of another bot in the general view. */
  async receive({ id, authorId, files: [file] }: RelayMessage): Promise<void> {
    if (!file || authorId === this.#botId) return;
    if (file.name === ANSWER_FILE) {
      const isAsked = [...this.#waiting.values()].some(({ botId }) => botId === authorId);
      if (!isAsked || file.size > MAX_ANSWER_BYTES) return;
      const { request, ...answer } = JSON.parse(await this.#channel.read(file.url)) as Record<string, unknown>;
      const waiting = this.#waiting.get(String(request));
      if (waiting?.botId === authorId) waiting.resolve(answerFrom(answer));
      return;
    }
    if (file.name !== REQUEST_FILE || file.size > MAX_REQUEST_BYTES) return;
    const { to, ...rest } = JSON.parse(await this.#channel.read(file.url)) as Record<string, unknown>;
    if (to !== this.#botId) return;
    const answer = await this.#answer(authorId, rest);
    let data = JSON.stringify({ request: id, ...answer });
    if (Buffer.byteLength(data) > MAX_ANSWER_BYTES) {
      data = JSON.stringify({ request: id, text: `${answer.text}\n-# The file with every line is too large to send.` });
    }
    const answerId = await this.#channel.post("-# ↩️ Done", ANSWER_FILE, data);
    setTimeout(() => void this.#channel.remove(answerId).catch(() => {}), READ_MS).unref();
  }

  async #answer(botId: string, input: Record<string, unknown>): Promise<RelayedAnswer> {
    const command = checked(input);
    if (!command || !RELAYED.has(command.command)) return { text: "This command cannot be used on another laptop." };
    if (!this.#rules.accepts(botId, command.userId)) {
      return { text: "This laptop does not accept your bot yet. Ask its owner to use `/access give` for you again." };
    }
    try {
      return await this.#rules.run(command);
    } catch (error) {
      if (!(error instanceof UserError)) console.error("Could not do what another laptop asked:", error);
      return { text: error instanceof UserError ? error.message : "Something went wrong on that laptop. The details are in its bot's log." };
    }
  }
}

/** Another bot can be of another version, so nothing in its request is taken for granted. */
function checked({ userId, userName, command, channelId, inputs, files }: Record<string, unknown>): RelayedCommand | undefined {
  const isText = (value: unknown): value is string => typeof value === "string";
  if (![userId, userName, command, channelId].every(isText) || typeof inputs !== "object" || !inputs || !Array.isArray(files)) return undefined;
  const isFile = (file: DiscordFile) => isText(file?.name) && isText(file.url) && typeof file.size === "number" && isFromDiscord(file.url);
  if (!Object.values(inputs).every(isText) || !files.every(isFile)) return undefined;
  return { userId, userName, command, channelId, inputs, files } as RelayedCommand;
}

/** Leaves out everything that is not as expected, for the same reason. */
function answerFrom({ text, panel, settings, diff }: Record<string, unknown>): RelayedAnswer {
  const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
  return {
    text: String(text ?? "").slice(0, 2000) || "Done.",
    ...(Array.isArray(panel) && { panel: panel.filter(isObject) }),
    ...(isObject(settings) && { settings: Object.fromEntries(Object.entries(settings).filter(([, value]) => typeof value === "string")) }),
    ...(typeof diff === "string" && { diff }),
  };
}

/** The bot only opens addresses of files that were sent in Discord. */
export function isFromDiscord(url: string): boolean {
  const { protocol, hostname } = URL.canParse(url) ? new URL(url) : { protocol: "", hostname: "" };
  return protocol === "https:" && ["cdn.discordapp.com", "media.discordapp.net"].includes(hostname);
}
