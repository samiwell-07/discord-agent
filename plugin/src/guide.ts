import { escapeMarkdown } from "discord.js";
import type { EmbedMessage } from "./start-here.ts";

/** Discord allows 6000 characters in all embeds of a message. */
const MAX_PRESETS_TEXT = 3000;
const GROUPS: [title: string, commands: string[]][] = [
  ["Chats", ["status", "new", "queue", "stop", "changes", "rename", "remove", "restore"]],
  [
    "Settings",
    ["settings", "model", "thinking_effort", "context_size", "agent", "mode", "permissions", "preset", "notifications", "max_prompts"],
  ],
  ["This laptop", ["project", "access"]],
];

/** A command as Discord knows it. Its options are subcommands when they have type 1. */
export interface Command {
  id: string;
  name: string;
  description: string;
  options?: readonly { type: number; name: string; description: string }[];
}

/** Every command with what it does, in groups. `link` writes its name. */
export function commandGroups(commands: Iterable<Command>, link: (command: string) => string): [title: string, lines: string[]][] {
  const known = new Map([...commands].map((command) => [command.name, command]));
  const linesOf = (name: string) => {
    const command = known.get(name);
    if (!command) return [];
    const subcommands = command.options?.filter(({ type }) => type === 1) ?? [];
    if (subcommands.length === 0) return [`${link(name)} ${command.description}`];
    return subcommands.map((sub) => `${link(`${name} ${sub.name}`)} ${sub.description}`);
  };
  const others = [...known.keys()].filter((name) => !GROUPS.some(([, names]) => names.includes(name)));
  const groups: [string, string[]][] = [...GROUPS, ["Other", others]];
  return groups.map(([title, names]): [string, string[]] => [title, names.flatMap(linesOf)]).filter(([, lines]) => lines.length > 0);
}

/** The message in start-here: every command, which opens when it is clicked, and the presets of this laptop. */
export function guideFor(
  laptopName: string,
  commands: Iterable<Command>,
  presets: readonly { name: string; text: string }[],
  { chatsAsThreads = false, account }: { chatsAsThreads?: boolean; account?: { link: string; isPersonal: boolean } } = {},
): EmbedMessage {
  const ids = new Map([...commands].map(({ name, id }) => [name, id]));
  const link = (command: string, id = ids.get(command.split(" ")[0]!)) => (id ? `</${command}:${id}>` : `\`/${command}\``);
  const groups = commandGroups(commands, link);

  let shown = "";
  for (const [index, { name, text }] of presets.entries()) {
    const line = `**${escapeMarkdown(name)}**: ${text}\n`;
    if (shown.length + line.length > MAX_PRESETS_TEXT) {
      shown += `and ${presets.length - index} more, see ${link("preset list")}`;
      break;
    }
    shown += line;
  }
  return {
    content: [
      `**${laptopName}**`,
      chatsAsThreads
        ? "Each 📁 below is a folder on this laptop, and each thread in it is a chat with an agent."
        : "Each 📁 below is a folder on this laptop, and each channel under it is a chat with an agent. A thread is a sub-agent, or a command that runs in the background.",
      "Write in a chat to talk to its agent. A message sent while it works steers it.",
      "Closing a category still shows chats with new messages. Mute it once to hide those too: right-click its name, or hold it on a phone, and choose **Mute Category**. A chat that mentions you still shows.",
    ].join("\n"),
    embeds: [
      {
        title: "Commands",
        description: [
          "Click one to use it. It works on the chat you are in. Here, `/settings` chooses what new chats start with.",
          ...(account
            ? [
                account.isPersonal
                  ? `Only people who added these commands to their account see them. [Add them to yours](${account.link})`
                  : `Do you see commands twice? [Add these to your account](${account.link}), and Discord shows you only yours.`,
              ]
            : []),
          ...groups.map(([title, lines]) => `**${title}**\n${lines.join("\n")}`),
        ].join("\n\n"),
      },
      {
        title: "Presets",
        description:
          shown || `None yet. Choose the settings you like in a chat, then use ${link("preset save")} there to keep them under a name.`,
      },
    ],
  };
}
