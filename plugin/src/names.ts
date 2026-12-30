import { SessionStatus } from "@microsoft/agent-host-protocol";

const MAX_NAME = 100;
/** A state that lasts shorter than this does not use up one of the few renames Discord allows. */
const SETTLE_MS = 3000;

export const WORKING = "🌀";
const FINISHED = "⚪";
export const NEEDS_OWNER = "🟡";
const BRANCH = "└─";

/** VS Code also marks chats as read, but a bot cannot know what was read in Discord. */
export function circleOf(status: number): string {
  if ((status & SessionStatus.InputNeeded) === SessionStatus.InputNeeded) return NEEDS_OWNER;
  if (status & SessionStatus.InProgress) return WORKING;
  return status & SessionStatus.Error ? NEEDS_OWNER : FINISHED;
}

export function threadName(status: number, title: string): string {
  const name = `${circleOf(status)} ${title}`;
  return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1)}…` : name;
}

/**
 * Has no circle, because Discord allows too few renames to keep it right. The map shows the state instead.
 * Discord shows all channels of a category at the same level, so the branch shows that a chat belongs to the line above.
 */
export function channelName(title: string, isBelowLine = false): string {
  return `${isBelowLine ? BRANCH : ""}${dashed(title) || "chat"}`.slice(0, MAX_NAME);
}

/**
 * Letters that can stand for a laptop before the names of its folders, the clearest first. A server can have several
 * laptops, so there are more in case another one has the same.
 */
export function lettersFor(laptopName: string, chosen?: string): string[] {
  const words = laptopName.split(/[\s_-]+/).map((word) => [...word.replace(/[^\p{L}\p{N}]/gu, "")]).filter(({ length }) => length > 0);
  const start = chosen || words[0]?.slice(0, 3).join("") || "PC";
  const initials = words.slice(0, 3).map(([first]) => first).join("");
  const more = Array.from({ length: 8 }, (_, index) => `${start}${index + 2}`);
  return [start, ...(!chosen && words.length > 1 ? [initials] : []), ...more].map((letters) => letters.toUpperCase());
}

/** The category of a folder, for example "📁 ALE · my-app". */
export function folderTitle(name: string, letters?: string): string {
  return `📁 ${letters ? `${letters} · ` : ""}${name}`.slice(0, MAX_NAME);
}

/** Discord shows the names of channels in lower case. */
export function startHereName(letters?: string): string {
  return `${letters ? `${letters.toLowerCase()}-` : ""}start-here`;
}

/** The channel that stands for a folder when the laptop is one category. */
export function folderLine(name: string): string {
  return `📁-${dashed(name) || "folder"}`.slice(0, MAX_NAME);
}

/** Discord writes channel names in lower case with dashes. Doing it here makes names comparable. */
function dashed(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
}

/**
 * Renames channels and threads. Discord allows two renames of each every ten minutes, so while
 * one has to wait, only the newest name is kept and used as soon as Discord accepts it.
 */
export class ChannelNames {
  readonly #rename: (id: string, name: string) => Promise<void>;
  readonly #settleMs: number;
  readonly #wanted = new Map<string, string>();
  readonly #actual = new Map<string, string>();
  readonly #running = new Set<string>();

  constructor(rename: (id: string, name: string) => Promise<void>, settleMs = SETTLE_MS) {
    this.#rename = rename;
    this.#settleMs = settleMs;
  }

  set(id: string, name: string, actualName: string): void {
    this.#wanted.set(id, name);
    if (this.#running.has(id) || name === actualName) return;
    this.#actual.set(id, actualName);
    this.#running.add(id);
    void this.#run(id).finally(() => this.#running.delete(id));
  }

  forget(id: string): void {
    this.#wanted.delete(id);
  }

  async #run(id: string): Promise<void> {
    let wait = this.#settleMs;
    for (;;) {
      await new Promise<void>((resolve) => setTimeout(resolve, wait).unref());
      wait = this.#settleMs;
      const name = this.#wanted.get(id);
      if (name === undefined || name === this.#actual.get(id)) return;
      try {
        await this.#rename(id, name);
        this.#actual.set(id, name);
      } catch (error) {
        const retryAfter = (error as { retryAfter?: unknown }).retryAfter;
        if (typeof retryAfter !== "number") {
          console.error("Could not rename a chat:", error instanceof Error ? error.message : error);
          return;
        }
        wait = retryAfter + 500;
      }
    }
  }
}
