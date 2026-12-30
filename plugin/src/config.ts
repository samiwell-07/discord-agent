import { hostname } from "node:os";

export interface Config {
  /** Name of this laptop, shown in Discord. */
  laptopName: string;
  /** Shown before the names of its folders, instead of the first letters of its name. */
  laptopLetters?: string;
  token: string;
  serverId: string;
  allowedUserIds: ReadonlySet<string>;
  /** Shows this laptop as one category, with its folders and chats in it. */
  oneCategory: boolean;
  /** Shows each chat as a thread in its folder's channel. The laptop is then one category too. */
  chatsAsThreads: boolean;
}

/** A setup mistake the user can fix. Its message is shown without a stack trace. */
export class SetupError extends Error {}

export const DISCORD_ID = /^\d{17,20}$/;

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];

  const token = env.DISCORD_TOKEN?.trim() ?? "";
  if (!token) {
    problems.push("DISCORD_TOKEN is missing.");
  }

  const serverId = env.DISCORD_SERVER_ID?.trim() ?? "";
  if (!serverId) {
    problems.push("DISCORD_SERVER_ID is missing.");
  } else if (!DISCORD_ID.test(serverId)) {
    problems.push("DISCORD_SERVER_ID must be a Discord ID (17 to 20 digits).");
  }

  const userIds = (env.ALLOWED_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (userIds.length === 0) {
    problems.push("ALLOWED_USER_IDS is missing. Add at least your own Discord user ID.");
  }
  for (const id of userIds) {
    if (!DISCORD_ID.test(id)) {
      problems.push(`ALLOWED_USER_IDS contains "${id}", which is not a Discord ID (17 to 20 digits).`);
    }
  }

  const isOn = (name: string) => {
    const value = env[name]?.trim().toLowerCase() || "no";
    if (value !== "yes" && value !== "no") problems.push(`${name} must be yes or no.`);
    return value === "yes";
  };
  const chatsAsThreads = isOn("CHATS_AS_THREADS");
  const oneCategory = isOn("ONE_CATEGORY") || chatsAsThreads;

  const laptopLetters = env.LAPTOP_LETTERS?.trim().toUpperCase() || undefined;
  if (laptopLetters && !/^[\p{L}\p{N}]{1,5}$/u.test(laptopLetters)) problems.push("LAPTOP_LETTERS must be 1 to 5 letters or digits.");

  if (problems.length > 0) {
    throw new SetupError(`Fix these settings in .env, or run "npm run setup":\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }

  const laptopName = env.LAPTOP_NAME?.trim().slice(0, 100) || hostname();
  const letters = laptopLetters ? { laptopLetters } : {};
  return { laptopName, ...letters, token, serverId, allowedUserIds: new Set(userIds), oneCategory, chatsAsThreads };
}
