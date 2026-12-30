import type { ChannelMessage } from "./projects.ts";
import { VSCODE_PROMPT } from "./render.ts";

export const DEFAULT_PROMPTS = 15;
/** How the answers to /queue start. They show the prompt. */
export const QUEUED = "**Queued, for when the agent is done:**";
export const SENT = "**Sent, the agent was not working:**";

/** What is known about the chat besides its messages. */
export interface ChatHistory {
  /** The message with the prompt of /new. */
  firstPromptId?: string;
  /** The first message of the answer that is shown last. The agent may still be working on it. */
  latestAnswerId?: string;
}

function isPrompt({ id, isBot, isSystem, title }: ChannelMessage, { firstPromptId }: ChatHistory): boolean {
  if (isSystem) return false;
  return !isBot || id === firstPromptId || [VSCODE_PROMPT, QUEUED, SENT].some((start) => title.startsWith(start));
}

/**
 * The first message that stays when a chat shows at most this many prompts, or undefined when it has no more than that.
 * Everything between two prompts belongs to the first of them. The messages are given from old to new.
 */
export function firstToKeep(messages: readonly ChannelMessage[], maxPrompts: number, chat: ChatHistory): string | undefined {
  const prompts = messages.filter((message) => isPrompt(message, chat));
  if (prompts.length <= maxPrompts) return undefined;
  const first = prompts.at(-maxPrompts)!;
  // Someone can write many times while the agent works, and its answer is above all of that.
  const latest = chat.latestAnswerId && prompts.findLast(({ id }) => BigInt(id) <= BigInt(chat.latestAnswerId!));
  return latest && BigInt(latest.id) < BigInt(first.id) ? latest.id : first.id;
}
