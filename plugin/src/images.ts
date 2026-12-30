import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ActiveTurn,
  ResponsePartKind,
  type ToolCallState,
  ToolResultContentType,
  type Turn,
} from "@microsoft/agent-host-protocol";
import { CODE } from "./render.ts";

/** The largest file Discord accepts in a server without boosts. */
export const MAX_BYTES = 10 * 1024 * 1024;
/** Agents keep their own pictures here, outside the project. */
const AGENT_FILES = join(homedir(), ".copilot", "session-state");
/** With this tool an agent looks at a picture. It shows one with a link in its answer. */
const VIEW_TOOL = "view";
/** With this tool an agent hands over a file, which VS Code shows next to the chat. */
const ATTACH_TOOL = "add_artifact_or_reference";

/** A picture in a turn: its data, or where to get it. */
export interface ImageSource {
  /** Tells the pictures of a turn apart without reading them. */
  id: string;
  name: string;
  data?: string;
  uri?: string;
  path?: string;
}

/**
 * The pictures that tools returned, and those that the agent linked to or handed over as a file. Files count only
 * once the turn is over, because the agent may still change them.
 */
export function findImages(turn: Turn | ActiveTurn, isActive: boolean, folder: string): ImageSource[] {
  const found: ImageSource[] = [];
  const viewed = new Map<string, ImageSource>();
  const addFiles = (links: string[]) => {
    for (const link of links) {
      const path = resolve(folder, link);
      // The agent was allowed to open this file, wherever it is.
      const { data, uri } = viewed.get(keyOf(path)) ?? {};
      found.push({ id: path, name: basename(path), path, data, uri });
    }
  };
  for (const part of turn.responseParts) {
    if (part.kind === ResponsePartKind.ContentRef && isImage(part.contentType)) {
      found.push({ id: part.uri, name: "image", uri: part.uri });
    } else if (part.kind === ResponsePartKind.ToolCall) {
      const { toolCall } = part;
      for (const [index, item] of (("content" in toolCall && toolCall.content) || []).entries()) {
        const id = `${toolCall.toolCallId}:${index}`;
        let source: ImageSource | undefined;
        if (item.type === ToolResultContentType.EmbeddedResource && isImage(item.contentType)) {
          source = { id, name: toolCall.toolName, data: item.data };
        } else if (item.type === ToolResultContentType.Resource && isImage(item.contentType)) {
          source = { id, name: toolCall.toolName, uri: item.uri };
        }
        if (source && toolCall.toolName === VIEW_TOOL) viewed.set(keyOf(resolve(folder, inputOf(toolCall).path ?? "")), source);
        else if (source) found.push(source);
      }
      if (toolCall.toolName === ATTACH_TOOL && !isActive) {
        addFiles((inputOf(toolCall).items ?? []).flatMap(({ uri }) => fileOf(uri ?? "") ?? []));
      }
    } else if (part.kind === ResponsePartKind.Markdown && !isActive) {
      addFiles(linksIn(part.content));
    }
  }
  return found;
}

/**
 * Reads a picture. A file must be in one of the folders, because a link in an answer does not ask for permission
 * and everyone in the server sees the picture. Returns undefined when there is nothing to show.
 */
export async function readImage(
  { name, data, uri, path }: ImageSource,
  folders: readonly string[],
  readResource: (uri: string) => Promise<Buffer>,
): Promise<{ name: string; data: Buffer } | { problem: string } | undefined> {
  let content: Buffer;
  if (data !== undefined) content = Buffer.from(data, "base64");
  else if (uri !== undefined) content = await readResource(uri);
  else {
    const file = await realpath(path!).catch(() => undefined);
    if (!file) return undefined;
    const allowed = await Promise.all([...folders, AGENT_FILES].map((folder) => realpath(folder).catch(() => undefined)));
    if (!allowed.some((folder) => folder && isInside(folder, file))) {
      return { problem: `${name} is not shown, because it is outside this folder. Ask the agent to open it first.` };
    }
    const { size } = await stat(file);
    if (size > MAX_BYTES) return tooLarge(name, size);
    content = await readFile(file);
  }
  const type = typeOf(content);
  if (!type) return undefined;
  if (content.length > MAX_BYTES) return tooLarge(name, content.length);
  const title = basename(name, extname(name)).replace(/[^\p{L}\p{N}_-]+/gu, "-") || "image";
  return { name: `${title}.${type}`, data: content };
}

function linksIn(markdown: string): string[] {
  const text = markdown.split(CODE).filter((_, index) => index % 2 === 0).join(" ");
  return [...text.matchAll(/\[[^\]\n]*\]\((?:<([^>\n]+)>|([^)\n]+))\)/g)].flatMap(
    ([, quoted, plain]) => fileOf((quoted ?? plain)!.trim()) ?? [],
  );
}

/** The path in a link to a picture file on the PC. Pictures on the web are shown by Discord itself. */
function fileOf(link: string): string | undefined {
  if (!/\.(png|jpe?g|gif|webp)$/i.test(link) || /^(https?|data):/i.test(link)) return undefined;
  try {
    if (/^file:/i.test(link)) return fileURLToPath(link);
    return (link.includes("%") ? decodeURIComponent(link) : link).replace(/^\/(?=[A-Za-z]:)/, "");
  } catch {
    return link;
  }
}

function inputOf(tool: ToolCallState): { path?: string; items?: { uri?: string }[] } {
  try {
    return JSON.parse(("toolInput" in tool && String(tool.toolInput)) || "{}") ?? {};
  } catch {
    return {};
  }
}

function keyOf(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function isInside(folder: string, file: string): boolean {
  const path = relative(folder, file);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

function isImage(contentType: string | undefined): boolean {
  return /^image\/(png|jpe?g|gif|webp)\b/i.test(contentType ?? "");
}

/** Looks at the content, so that another kind of file with the name of a picture is never sent. */
function typeOf(content: Buffer): string | undefined {
  const start = content.toString("latin1", 0, 12);
  if (start.startsWith("\x89PNG")) return "png";
  if (start.startsWith("\xff\xd8\xff")) return "jpg";
  if (start.startsWith("GIF8")) return "gif";
  return start.startsWith("RIFF") && start.endsWith("WEBP") ? "webp" : undefined;
}

function tooLarge(name: string, size: number): { problem: string } {
  return { problem: `${name} is too large for Discord (${(size / 1024 / 1024).toFixed(1)} MB). Open it in VS Code.` };
}
