import {
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
  type APIEmbed,
  type APIMessageTopLevelComponent,
  ComponentType,
  type MessageFlags,
} from "discord.js";
import type { Channels, ProjectStore } from "./projects.ts";

/** A message made of Discord's components. It cannot have a normal text. */
export interface ComponentMessage {
  flags: MessageFlags.IsComponentsV2;
  components: APIMessageTopLevelComponent[];
}

export interface EmbedMessage {
  content: string;
  embeds: APIEmbed[];
  components?: APIActionRowComponent<APIComponentInMessageActionRow>[];
}

export type StartMessage = ComponentMessage | EmbedMessage;

export function text(content: string) {
  return { type: ComponentType.TextDisplay as const, content };
}

/** One of the messages that stay in start-here, and where its ID is saved. */
export interface KeptMessage {
  key: "mapId" | "guideId";
  build: () => StartMessage;
}

/** Changes that follow each other quickly are shown together. */
const SOON_MS = 2000;
/** How long any other message stays. */
export const STAY_MS = 10 * 60_000;
/** The most messages Discord lists at once. */
const PAGE = 100;

/** Keeps start-here tidy: its own messages are up to date, in order and pinned, and all others are deleted after a while. */
export class StartHere {
  readonly #store: ProjectStore;
  readonly #channels: Channels;
  readonly #messages: readonly KeptMessage[];
  readonly #shown = new Map<string, string>();
  #queue: Promise<void> = Promise.resolve();
  #updating: NodeJS.Timeout | undefined;
  #tidying: NodeJS.Timeout | undefined;
  #tidyAt = Infinity;
  readonly #refused = new Set<string>();

  /** The first message is the highest. */
  constructor(store: ProjectStore, channels: Channels, messages: readonly KeptMessage[]) {
    this.#store = store;
    this.#channels = channels;
    this.#messages = messages;
  }

  updateSoon(): void {
    this.#updating ??= setTimeout(() => {
      this.#updating = undefined;
      void this.update();
    }, SOON_MS).unref();
  }

  update(): Promise<void> {
    return this.#enqueue(() => this.#show());
  }

  /** Call this for each new message in start-here. */
  tidyLater(wait = STAY_MS): void {
    // The earliest time counts, or a new message would make older ones stay longer.
    const at = Date.now() + wait;
    if (at >= this.#tidyAt) return;
    clearTimeout(this.#tidying);
    this.#tidyAt = at;
    this.#tidying = setTimeout(() => {
      this.#tidyAt = Infinity;
      void this.tidy();
    }, wait).unref();
  }

  /** Pins its own messages, deletes others that are old enough, and comes back for the rest. */
  tidy(): Promise<void> {
    return this.#enqueue(() =>
      this.#pin()
        .then(() => this.#deleteOld())
        .catch((error) => {
          this.tidyLater();
          throw error;
        }),
    );
  }

  #enqueue(work: () => Promise<void>): Promise<void> {
    this.#queue = this.#queue
      .then(work)
      .catch((error) => console.error("Could not update start-here:", error instanceof Error ? error.message : error));
    return this.#queue;
  }

  /** Discord shows messages in the order they were posted, so one that is above its place is posted again. */
  async #show(): Promise<void> {
    const channelId = this.#store.heading?.channelId;
    if (!channelId) return;
    let above: string | undefined;
    let isPosted = false;
    for (const { key, build } of this.#messages) {
      const message = build();
      const text = JSON.stringify(message);
      let id = this.#store.heading?.[key];
      if (id && above && BigInt(id) < BigInt(above)) {
        await this.#channels.removeMessage(channelId, id);
        id = undefined;
      }
      if (!id || (text !== this.#shown.get(key) && !(await this.#channels.edit(channelId, id, message)))) {
        id = await this.#channels.post(channelId, message);
        await this.#store.saveHeading({ ...this.#store.heading!, [key]: id });
        isPosted = true;
      }
      this.#shown.set(key, text);
      above = id;
    }
    if (isPosted) await this.#pin();
  }

  /** Discord lists the latest pin first, so the highest message is pinned last. */
  async #pin(): Promise<void> {
    const { heading } = this.#store;
    if (!heading?.channelId) return;
    const wanted = this.#messages.flatMap(({ key }) => heading[key] ?? []);
    const pinned = (await this.#channels.pinsIn(heading.channelId)).filter((id) => wanted.includes(id));
    if (pinned.join() === wanted.join()) return;
    for (const id of wanted.toReversed()) {
      if (await this.#channels.pin(heading.channelId, id)) continue;
      this.#explainRefusal("pin messages", "Pin Messages");
      this.tidyLater();
      return;
    }
  }

  async #deleteOld(): Promise<void> {
    const { heading } = this.#store;
    const kept = this.#messages.map(({ key }) => heading?.[key]);
    // Without knowing which messages to keep, nothing is deleted.
    if (!heading?.channelId || kept.includes(undefined)) return;
    const messages = await this.#channels.messagesIn(heading.channelId, PAGE);
    let next = Infinity;
    let deleted = 0;
    for (const { id, createdAt } of messages) {
      if (kept.includes(id)) continue;
      const wait = createdAt + STAY_MS - Date.now();
      if (wait > 0) next = Math.min(next, wait);
      else if (await this.#channels.removeMessage(heading.channelId, id)) deleted++;
      else {
        this.#explainRefusal("delete messages of others", "Manage Messages");
        next = Math.min(next, STAY_MS);
      }
    }
    if (messages.length === PAGE && deleted > 0) next = 0;
    if (next < Infinity) this.tidyLater(next);
  }

  #explainRefusal(work: string, permission: string): void {
    if (this.#refused.has(permission)) return;
    this.#refused.add(permission);
    console.log(`The bot may not ${work} in start-here. Give it the ${permission} permission there.`);
  }
}
