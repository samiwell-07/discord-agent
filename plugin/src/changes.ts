import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { escapeMarkdown } from "discord.js";
import { MAX_BYTES } from "./images.ts";
import { UserError } from "./projects.ts";

const run = promisify(execFile);
/** What Git calls a commit without files. Used for a project that has no commit yet. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Leaves room for the words around the list in one Discord message. */
const MAX_LIST = 1600;

export interface Changes {
  text: string;
  /** Every changed line, unless there is none or it is too large for Discord. */
  diff?: string;
}

/** What changed in a folder since its last commit. It only reads, and leaves out what Git ignores. */
export async function changesIn(folder: string, name: string): Promise<Changes> {
  const inside = await git(folder, "rev-parse", "--is-inside-work-tree").catch(() => "");
  if (inside.trim() !== "true") throw new UserError(`**${escapeMarkdown(name)}** does not use Git, so its changes are not known.`);
  const hasCommit = await git(folder, "rev-parse", "--verify", "--quiet", "HEAD").then(() => true, () => false);
  const compare = (...options: string[]) =>
    git(folder, "diff", "--relative", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", ...options, hasCommit ? "HEAD" : EMPTY_TREE, "--");

  const changed = parts(await compare("--numstat", "-z")).map((line) => {
    const [added, removed, ...path] = line.split("\t");
    return `${added === "-" ? "binary" : `+${added} −${removed}`} ${code(path.join("\t"))}`;
  });
  const added = parts(await git(folder, "ls-files", "--others", "--exclude-standard", "-z")).map((path) => `new ${code(path)}`);
  const lines = [...changed, ...added];
  if (lines.length === 0) return { text: `Nothing changed in **${escapeMarkdown(name)}** since its last commit.` };

  let list = "";
  for (const [index, line] of lines.entries()) {
    if (list.length + line.length > MAX_LIST) {
      list += `and ${lines.length - index} more\n`;
      break;
    }
    list += `${line}\n`;
  }
  const diff = changed.length > 0 ? await compare().catch(ignoreTooLarge) : "";
  const isTooLarge = diff === undefined || Buffer.byteLength(diff) > MAX_BYTES;
  const notes = [
    ...(isTooLarge ? ["The whole diff is too large for Discord."] : diff ? ["Every changed line is in the file."] : []),
    ...(added.length > 0 ? ["New files are only named."] : []),
  ];
  const files = lines.length === 1 ? "1 file" : `${lines.length} files`;
  return {
    text: `**${files} changed** in **${escapeMarkdown(name)}** since its last commit:\n${list}-# ${notes.join(" ")}`,
    ...(diff && !isTooLarge && { diff }),
  };
}

/**
 * The owner and name of the repository that a folder belongs to, for example "samiwell-07/discord-agent". The rest of
 * its address is left out, because that can have a password in it.
 */
export async function repositoryOf(folder: string): Promise<string | undefined> {
  const address = await git(folder, "remote", "get-url", "origin").catch(() => "");
  return /([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(address.trim().replaceAll("\\", "/"))?.[1];
}

async function git(folder: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", "core.quotepath=off", "-c", "core.fsmonitor=false", ...args], {
    cwd: folder,
    windowsHide: true,
    maxBuffer: MAX_BYTES + 1,
    // Does not get in the way of an agent that uses Git at the same time.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return stdout;
}

function ignoreTooLarge(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
}

function parts(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

function code(path: string): string {
  return `\`${path.replaceAll("`", "'")}\``;
}
