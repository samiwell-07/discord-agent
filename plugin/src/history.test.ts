import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChatHistory, firstToKeep, QUEUED, SENT } from "./history.ts";
import type { ChannelMessage } from "./projects.ts";
import { VSCODE_PROMPT } from "./render.ts";

const person = (title: string) => ({ title, isBot: false });
const bot = (title: string) => ({ title, isBot: true });

/** Returns the texts that stay. */
function kept(list: { title: string; isBot: boolean; isSystem?: boolean }[], max: number, chat: (idOf: (title: string) => string) => ChatHistory = () => ({})) {
  const messages: ChannelMessage[] = list.map((message, index) => ({
    id: String(9 + index),
    createdAt: 0,
    authorId: message.isBot ? "1" : "2",
    isSystem: false,
    isPinned: false,
    ...message,
  }));
  const first = firstToKeep(messages, max, chat((title) => messages.find((message) => message.title === title)!.id));
  return messages.filter(({ id }) => !first || BigInt(id) >= BigInt(first)).map(({ title }) => title);
}

test("a chat keeps its latest prompts, each with everything up to the next one", () => {
  const chat = [person("one"), bot("answer 1"), bot("picture"), person("two"), bot("answer 2"), person("three"), bot("answer 3")];
  assert.deepEqual(kept(chat, 2), ["two", "answer 2", "three", "answer 3"]);
  assert.equal(kept(chat, 3).length, chat.length);
  assert.deepEqual(kept(Array.from({ length: 16 }, (_, index) => person(`${index}`)), 15).length, 15);
});

test("prompts from VS Code, /queue and /new count, and automatic messages and Discord's notes do not", () => {
  const chat = [
    bot("**Alex:**\nmade with /new"),
    bot("answer"),
    bot(`${VSCODE_PROMPT}\n> hello`),
    bot(`${QUEUED}\nlater`),
    bot("**Automatic message**\n> a command ended"),
    { ...person("Alex pinned a message"), isSystem: true },
    bot(`${SENT}\nnow`),
    bot("**Result:**\nnot a prompt"),
  ];
  const withFirst = (idOf: (title: string) => string) => ({ firstPromptId: idOf("**Alex:**\nmade with /new") });
  assert.equal(kept(chat, 4, withFirst).length, chat.length);
  assert.deepEqual(kept(chat, 3, withFirst), chat.slice(2).map(({ title }) => title));
  assert.deepEqual(kept(chat, 1, withFirst), chat.slice(6).map(({ title }) => title));
});

test("the answer the agent works on stays with its prompt, however much is written after it", () => {
  const chat = [person("old"), bot("old answer"), person("now"), bot("live answer"), ...Array.from({ length: 5 }, (_, index) => person(`steer ${index}`))];
  const live = (idOf: (title: string) => string) => ({ latestAnswerId: idOf("live answer") });
  assert.deepEqual(kept(chat, 2, live), chat.slice(2).map(({ title }) => title));
  assert.deepEqual(kept(chat, 2), ["steer 3", "steer 4"]);
});
