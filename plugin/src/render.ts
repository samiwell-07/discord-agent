import {
  type ActiveTurn,
  type BackgroundWork,
  MessageKind,
  type ResponsePart,
  ResponsePartKind,
  type ToolCallState,
  ToolCallStatus,
  type Turn,
  TurnState,
} from "@microsoft/agent-host-protocol";

export const MESSAGE_LIMIT = 2000;
/** How a prompt that was typed in VS Code starts. */
export const VSCODE_PROMPT = "**You, in VS Code**";
const MAX_PROMPT = 1000;
const MAX_ACTIVITY = 150;
const MAX_COMMAND = 1500;
/** Splits Markdown so that every second part is code. */
export const CODE = /(```[^]*?```|`[^`\n]*`)/;

type Text = string | { markdown: string };

/** Turns one question and its answer into Discord text. `showPrompt` is false when it was typed in Discord. */
export function renderTurn(turn: Turn | ActiveTurn, showPrompt: boolean, note = ""): string {
  const blocks: string[] = [];
  if (showPrompt) blocks.push(renderPrompt(turn));
  for (const part of turn.responseParts) {
    const text = renderPart(part);
    if (text) blocks.push(text);
  }
  blocks.push(`-# ${"state" in turn ? summarize(turn) : describeActivity(turn)}${note && ` · ${note}`}`);
  return blocks.join("\n\n");
}

function renderPrompt({ message }: Turn | ActiveTurn): string {
  const isUser = message.origin.kind === MessageKind.User;
  const isTask = message.origin.kind === MessageKind.Tool;
  const label = isUser ? VSCODE_PROMPT : isTask ? "**Task from the main agent**" : "**Automatic message**";
  const text = shorten(message.text.trim(), isUser || isTask ? MAX_PROMPT : MAX_ACTIVITY);
  return `${label}\n${text.split("\n").map((line) => `> ${line}`).join("\n")}`;
}

function renderPart(part: ResponsePart): string {
  switch (part.kind) {
    case ResponsePartKind.Markdown:
      return removeLocalLinks(tablesToLists(part.content.trim()));
    case ResponsePartKind.Error:
      return `**Error:** ${part.error.message}`;
    default:
      return "";
  }
}

function describeActivity(turn: ActiveTurn): string {
  const last = turn.responseParts.at(-1);
  let activity = "Thinking";
  if (last?.kind === ResponsePartKind.Markdown) activity = "Writing";
  if (last?.kind === ResponsePartKind.InputRequest && !last.response) activity = "Waiting for your answer";
  const tool = toolCalls(turn).findLast(
    ({ status }) => status !== ToolCallStatus.Completed && status !== ToolCallStatus.Cancelled,
  );
  if (tool) activity = describeTool(tool);
  return `Working: ${activity}${countSteps(turn)}`;
}

function describeTool(tool: ToolCallState): string {
  switch (tool.status) {
    case ToolCallStatus.PendingConfirmation:
    case ToolCallStatus.PendingResultConfirmation:
      return "Waiting for your permission";
    case ToolCallStatus.AuthRequired:
      return "Waiting for you to sign in, in VS Code";
    default: {
      const text = plain(tool.invocationMessage) || tool.intention || tool.displayName;
      return shorten(removeLocalLinks(text).replace(/\s+/g, " "), MAX_ACTIVITY);
    }
  }
}

export function summarize(turn: Turn): string {
  const result = { [TurnState.Complete]: "Done", [TurnState.Cancelled]: "Stopped", [TurnState.Error]: "Failed" }[turn.state];
  const seconds = Math.round((turn.duration ?? 0) / 1000);
  const time = seconds >= 60 ? ` · ${Math.round(seconds / 60)} min` : seconds > 0 ? ` · ${seconds} s` : "";
  return `${result}${countSteps(turn)}${time}`;
}

function countSteps(turn: Turn | ActiveTurn): string {
  const count = toolCalls(turn).length;
  return count === 0 ? "" : ` · ${count} step${count === 1 ? "" : "s"}`;
}

export function toolCalls(turn: Turn | ActiveTurn): ToolCallState[] {
  return turn.responseParts.flatMap((part) => (part.kind === ResponsePartKind.ToolCall ? [part.toolCall] : []));
}

/**
 * The text of a permission request. `complete` is false when the exact command or file
 * cannot be shown, and then it must not be approved from Discord.
 */
export function renderApproval(tool: ToolCallState): { text: string; complete: boolean } {
  const title = ("confirmationTitle" in tool && plain(tool.confirmationTitle)) || tool.displayName;
  const lines = [`**Permission needed: ${title}**`];
  if (tool.intention) lines.push(tool.intention);

  const input = "toolInput" in tool ? tool.toolInput : undefined;
  if (typeof input !== "string") {
    lines.push("The details cannot be shown here. Check them in VS Code.");
    return { text: lines.join("\n"), complete: false };
  }
  lines.push(codeBlock(readableInput(input)));
  return { text: lines.join("\n"), complete: true };
}

/** The first message in the thread of a background command. */
export function renderTask(task: BackgroundWork): string {
  const title = "**Runs in the background**";
  return "command" in task ? `${title}\n${codeBlock(shorten(task.command.trim(), MAX_COMMAND))}` : title;
}

function codeBlock(text: string): string {
  return `\`\`\`\n${text.replaceAll("```", "`\u200b``")}\n\`\`\``;
}

function readableInput(input: string): string {
  try {
    const value = JSON.parse(input) as unknown;
    if (typeof value !== "object" || value === null) return input;
    return Object.entries(value)
      .map(([key, v]) => {
        const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
        return text.includes("\n") ? `${key}:\n${text}` : `${key}: ${text}`;
      })
      .join("\n");
  } catch {
    return input;
  }
}

/** Splits text into messages that fit in Discord, closing and reopening code blocks at each cut. */
export function splitMessage(text: string, limit = MESSAGE_LIMIT): string[] {
  const chunks: string[] = [];
  let current = "";
  let fence = "";
  const closing = "\n```";

  const flush = () => {
    if (current.trim() && current !== fence) chunks.push(fence ? current + closing : current);
    current = fence;
  };

  for (const line of text.split("\n")) {
    let rest = line;
    for (;;) {
      const separator = current ? "\n" : "";
      const room = limit - closing.length - current.length - separator.length;
      if (rest.length <= room) {
        current += separator + rest;
        break;
      }
      if (!current || current === fence) {
        current += separator + rest.slice(0, room);
        rest = rest.slice(room);
      }
      flush();
    }

    const marker = /^\s*```(.*)$/.exec(line);
    if (marker) fence = fence ? "" : `\`\`\`${/^[\w+#.-]{0,20}$/.test(marker[1]!.trim()) ? marker[1]!.trim() : ""}`;
  }
  flush();
  return chunks;
}

/** Discord cannot open links to files on the PC, so only their text is kept. Pictures are sent apart. Code is left as it is. */
function removeLocalLinks(text: string): string {
  return text
    .split(CODE)
    .map((part, index) =>
      index % 2
        ? part
        : part
            .replace(/!\[([^\]\n]*)\](?=\()/g, (_, name: string) => `[🖼️ ${name || "Image"}]`)
            .replace(/\[([^\]\n]+)\]\((?:<(?!https?:)[^>\n]*>|(?!https?:|<)[^)\n]*)\)/g, "$1"),
    )
    .join("");
}

/** Discord cannot show tables, and a phone is too narrow to line up columns, so each row becomes a list item. */
function tablesToLists(text: string): string {
  const lines = text.split("\n");
  const result: string[] = [];
  let fence = "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const [, marker = "", after = ""] = /^\s*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (!fence) fence = marker;
    else if (marker.startsWith(fence) && !after.trim()) fence = "";

    const headers = cellsOf(line);
    const dashes = cellsOf(lines[index + 1] ?? "");
    const isTable = headers.length > 0 && headers.length === dashes.length && dashes.every((cell) => /^:?-+:?$/.test(cell));
    if (fence || !isTable) {
      result.push(line);
      continue;
    }
    const rows: string[][] = [];
    for (index += 2; cellsOf(lines[index] ?? "").length > 0; index++) rows.push(cellsOf(lines[index]!));
    index--;
    result.push(...listOf(headers, rows));
  }
  return result.join("\n");
}

/** The cells of a table row, or nothing when the line cannot be one. */
function cellsOf(line: string): string[] {
  if (!line.includes("|")) return [];
  const row = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return row.split(/(?<!\\)\|/).map((cell) => cell.replaceAll("\\|", "|").replace(/<br\s*\/?>/gi, " · ").trim());
}

function listOf(headers: readonly string[], rows: readonly string[][]): string[] {
  const bold = (cell: string) => (cell ? `**${cell.replaceAll("**", "")}**` : "");
  // With more columns, the other headers are shown in front of each value.
  const isShort = headers.length <= 2;
  const title = (isShort ? headers : headers.slice(0, 1)).filter(Boolean).join(" · ");
  const items = rows.flatMap(([first = "", ...values]) => {
    if (isShort) return [`- ${[bold(first), ...values].filter(Boolean).join(": ")}`];
    const details = values.map((value, index) => value && `  - ${[headers[index + 1], value].filter(Boolean).join(": ")}`);
    return [`- ${bold(first) || "…"}`, ...details.filter(Boolean)];
  });
  return [...(title ? [`-# ${title}`] : []), ...items];
}

function plain(text: Text | undefined): string {
  return typeof text === "string" ? text : (text?.markdown ?? "");
}

function shorten(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
