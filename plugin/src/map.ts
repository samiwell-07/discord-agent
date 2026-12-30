import { ButtonStyle, ComponentType, escapeMarkdown, MessageFlags } from "discord.js";
import { NEEDS_OWNER, WORKING } from "./names.ts";
import { type ComponentMessage, text } from "./start-here.ts";

export const MAP_BUTTON = "map";

/** Discord allows 4000 characters in all texts of a message. */
const MAX_TEXT = 3800;
/** Discord allows 40 components in a message. Every folder needs one, and every ten folders need one more. */
const MAX_FOLDERS = 30;
const FOLDERS_PER_BLOCK = 10;
const MAX_LABEL = 100;
const MAX_TITLE = 60;
const MAX_CHATS = 50;
/** The latest ones. A chat can have had many. */
const MAX_SUB_AGENTS = 3;

/** A channel or thread, with the circle that shows its state. */
export interface MapEntry {
  id: string;
  circle: string;
  title: string;
}

export interface MapChat extends MapEntry {
  subAgents: MapEntry[];
}

/** A folder with its open chats. The oldest is first, as in the channel list. */
export interface MapFolder {
  name: string;
  /** The repository on GitHub, for example "samiwell-07/discord-agent". */
  repository?: string;
  chats: MapChat[];
}

/**
 * The message in start-here that shows the folders, their chats and sub-agents. A laptop that is one category is shown
 * above them. Discord does not allow a collapsible section inside another one, so the folders are sections and the
 * laptop has a button.
 */
export function mapOf(serverId: string, folders: readonly MapFolder[], laptop?: { name: string; isClosed?: boolean }): ComponentMessage {
  const isClosed = laptop?.isClosed ?? false;
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [
      {
        type: ComponentType.Container,
        components: [
          ...(laptop ? [laptopRow(laptop.name, isClosed)] : []),
          ...(isClosed ? [] : folderBlocks(serverId, folders)),
        ],
      },
    ],
  };
}

/** The folders as collapsible sections, with their chats and sub-agents. */
export function folderBlocks(serverId: string, folders: readonly MapFolder[], maxText = MAX_TEXT, withRepositories = false) {
  const shown = folders.slice(0, MAX_FOLDERS);
  const hidden = folders.length - shown.length;
  const texts = fit(serverId, shown, maxText);
  const items = shown.map(({ name, repository }, index) => ({
    label: cut(`📁 ${name}`, MAX_LABEL),
    ...(withRepositories && repository && { description: cut(repository, MAX_LABEL) }),
    // Open, so that the chats can still be reached if Discord shows the section again after a change.
    expanded: true,
    components: [text(texts[index]!)],
  }));
  const blocks = Array.from({ length: Math.ceil(items.length / FOLDERS_PER_BLOCK) }, (_, index) => ({
    type: ComponentType.Collapsible as const,
    items: items.slice(index * FOLDERS_PER_BLOCK, (index + 1) * FOLDERS_PER_BLOCK),
  }));
  return [
    ...blocks,
    ...(shown.length === 0 ? [text("No folders yet. Link one with `/project add`.")] : []),
    ...(hidden > 0 ? [text(`-# and ${hidden} more in the channel list`)] : []),
  ];
}

/** Reads the folders from a map, also from that of another laptop. Returns undefined for any other message. */
export function readMap(components: readonly object[]): MapFolder[] | undefined {
  const [container] = components as { components?: { items?: { label: string; components: { content?: string }[] }[] }[] }[];
  const items = (container?.components ?? []).flatMap(({ items = [] }) => items).filter(({ label }) => label.startsWith("📁 "));
  if (items.length === 0) return undefined;
  return items.map(({ label, components: [content] }) => {
    const chats: MapChat[] = [];
    for (const line of (content?.content ?? "").split("\n")) {
      const [, indent, circle, title, id] = /^(\s*└ )?(\S+) (?:🤖 )?\[(.*)\]\(https:\/\/discord\.com\/channels\/\d+\/(\d+)\)$/u.exec(line) ?? [];
      if (!circle || !title || !id) continue;
      const entry = { id, circle, title: title.replace(/\\(.)/g, "$1") };
      if (indent) chats.at(-1)?.subAgents.push(entry);
      else chats.push({ ...entry, subAgents: [] });
    }
    return { name: label.slice("📁 ".length), chats };
  });
}

/** The bot's own status in the member list, which can be seen from every channel. */
export function statusOf(folders: readonly MapFolder[], isConnected: boolean): string {
  if (!isConnected) return "VS Code is closed";
  const count = (circle: string) => folders.reduce((sum, { chats }) => sum + chats.filter((chat) => chat.circle === circle).length, 0);
  const waiting = count(NEEDS_OWNER);
  const working = count(WORKING);
  const parts = [
    ...(waiting > 0 ? [`${NEEDS_OWNER} ${waiting} ${waiting === 1 ? "needs" : "need"} you`] : []),
    ...(working > 0 ? [`${WORKING} ${working} working`] : []),
  ];
  return parts.join(" · ") || "⚪ Nothing is working";
}

function laptopRow(name: string, isClosed: boolean) {
  return {
    type: ComponentType.Section as const,
    components: [text(`### 💻 ${escapeMarkdown(name)}`)],
    accessory: {
      type: ComponentType.Button as const,
      style: ButtonStyle.Secondary as const,
      custom_id: MAP_BUTTON,
      label: isClosed ? "▶ Open" : "▼ Close",
    },
  };
}

/** The text of each folder. Leaves out sub-agents and then the oldest chats when there is no room for all. */
function fit(serverId: string, folders: readonly MapFolder[], maxText: number): string[] {
  for (let chats = MAX_CHATS; chats > 0; chats--) {
    for (const subAgents of [MAX_SUB_AGENTS, 0]) {
      const texts = folders.map((folder) => linesOf(serverId, folder, chats, subAgents));
      if (texts.reduce((sum, { length }) => sum + length, 0) <= maxText) return texts;
    }
  }
  return folders.map((folder) => linesOf(serverId, folder, 0, 0));
}

function linesOf(serverId: string, { chats }: MapFolder, maxChats: number, maxSubAgents: number): string {
  if (chats.length === 0) return "-# No open chats";
  const link = ({ id, circle, title }: MapEntry, icon = "") =>
    `${circle} ${icon}[${linkText(title)}](https://discord.com/channels/${serverId}/${id})`;
  const hidden = Math.max(0, chats.length - maxChats);
  const lines = chats.slice(hidden).flatMap((chat) => [
    link(chat),
    // Discord removes normal spaces at the start of a line.
    ...chat.subAgents.slice(Math.max(0, chat.subAgents.length - maxSubAgents)).map((entry) => `\u2003\u2003└ ${link(entry, "🤖 ")}`),
  ]);
  return [...lines, ...(hidden > 0 ? [`-# and ${hidden} more in the channel list`] : [])].join("\n");
}

/** Discord shows a link as plain text when its title has brackets or an address. */
function linkText(title: string): string {
  const safe = title.replaceAll("[", "(").replaceAll("]", ")").replace(/https?:\/\//g, "").trim();
  return escapeMarkdown(cut(safe, MAX_TITLE)) || "Chat";
}

function cut(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}
