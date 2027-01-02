import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type ChatState,
  MessageKind,
  type ResponsePart,
  ResponsePartKind,
  type SessionState,
  ToolCallCancellationReason,
  ToolCallConfirmationReason,
  type ToolCallState,
  ToolCallStatus,
  ToolResultContentType,
  TurnState,
} from "@microsoft/agent-host-protocol";
import { type AgentHost, folderToUri, isSameFolder } from "./host.ts";
import { type Button, ChatMirror, type Thread, type ThreadRecord } from "./mirror.ts";
import { MESSAGE_LIMIT, renderApproval, splitMessage } from "./render.ts";

const CHAT = "ahp-chat:/1";

function newRecord(): ThreadRecord {
  return {
    session: "ahp-session:/1",
    threadId: "1",
    title: "Test",
    turnId: null,
    messageIds: [],
    showPrompt: true,
    typedHere: [],
    approvals: {},
  };
}

function setup(record = newRecord(), folder = "C:\\none") {
  const images: string[] = [];
  const messages = new Map<string, { text: string; buttons: Button[] }>();
  const calls: unknown[] = [];
  const pings: string[] = [];
  const thread: Thread = {
    finished: async (text, startedHere) => void pings.push(`${text}${startedHere ? " (from Discord)" : ""}`),
    send: async (text, buttons, notify) => {
      const id = `m${messages.size + 1}`;
      if (notify) pings.push(text.split("\n")[0]!);
      messages.set(id, { text, buttons });
      return id;
    },
    edit: async (id, { text, buttons }) => void messages.set(id, { text: text ?? messages.get(id)!.text, buttons }),
    sendImage: async (name) => void images.push(name),
    folders: () => [folder],
  };
  const host = {
    answerQuestion: (_chat: string, id: string, answers?: object) => calls.push(["question", id, answers]),
    send: (...args: unknown[]) => calls.push(["send", ...args]),
    answerTool: (tool: { toolCallId: string }, approved: boolean) => calls.push(["answer", tool.toolCallId, approved]),
    stopTurn: (_chat: string, turnId: string) => calls.push(["stop", turnId]),
  } as unknown as AgentHost;
  const restart = () => new ChatMirror(structuredClone(record), host, thread, async () => {});
  return { mirror: new ChatMirror(record, host, thread, async () => {}), restart, messages, calls, pings, images };
}

const text = (content: string): ResponsePart => ({ kind: ResponsePartKind.Markdown, id: "p", content });
const user = (content: string) => ({ text: content, origin: { kind: MessageKind.User } });

function active(id: string, prompt: string, parts: ResponsePart[]): Partial<ChatState> {
  return { activeTurn: { id, startedAt: new Date().toISOString(), message: user(prompt), responseParts: parts, usage: undefined } };
}

function done(id: string, prompt: string, parts: ResponsePart[]): ChatState["turns"][number] {
  return { id, message: user(prompt), responseParts: parts, usage: undefined, state: TurnState.Complete };
}

async function show(mirror: ChatMirror, state: Partial<ChatState>) {
  mirror.setChat({ resource: CHAT, title: "Test", status: 1, modifiedAt: "", turns: [], ...state });
  await mirror.settled();
}

function tool(status: ToolCallStatus, extra: object = {}): ResponsePart {
  const toolCall = {
    toolCallId: "call-1",
    toolName: "powershell",
    displayName: "PowerShell",
    invocationMessage: "Running a command",
    toolInput: JSON.stringify({ command: "npm test" }),
    status,
    ...extra,
  } as ToolCallState;
  return { kind: ResponsePartKind.ToolCall, toolCall };
}

test("an answer grows in one message, and a restart does not post it again", async () => {
  const { mirror, restart, messages } = setup();
  await show(mirror, active("t1", "Hello", [text("Hi")]));
  await show(mirror, active("t1", "Hello", [text("Hi there")]));
  assert.equal(messages.size, 1);
  assert.match(messages.get("m1")!.text, /> Hello[^]*Hi there[^]*Working: Writing/);
  assert.equal(messages.get("m1")!.buttons[0]!.label, "Stop");

  const after = restart();
  await show(after, { turns: [done("t1", "Hello", [text("Hi there!")]), done("t2", "More", [text("Sure")])] });
  assert.equal(messages.size, 2);
  assert.match(messages.get("m1")!.text, /Hi there![^]*Done/);
  assert.deepEqual(messages.get("m1")!.buttons, []);
  assert.match(messages.get("m2")!.text, /More[^]*Sure/);
});

test("a stopped answer stays in Discord when VS Code forgets it after a restart", async () => {
  const { mirror, restart, messages } = setup();
  await show(mirror, { turns: [{ ...done("t1", "Tell a story", [text("Once upon")]), state: TurnState.Cancelled }] });
  await show(restart(), { turns: [{ ...done("t1", "Tell a story", []), state: TurnState.Cancelled }] });
  assert.match(messages.get("m1")!.text, /Once upon[^]*Stopped/);
});

test("a chat seen for the first time shows only its latest turn", async () => {
  const { mirror, messages } = setup();
  await show(mirror, { turns: [done("t1", "Old", [text("Old answer")]), done("t2", "New", [text("New answer")])] });
  assert.equal(messages.size, 1);
  assert.match(messages.get("m1")!.text, /New answer/);
});

test("a message typed in Discord is passed on and not repeated in the thread", async () => {
  const { mirror, messages, calls } = setup();
  await show(mirror, {});
  assert.equal(await mirror.send("Fix the bug", [], "steer"), "now");
  assert.deepEqual((calls[0] as unknown[]).slice(0, 4), ["send", CHAT, "Fix the bug", "now"]);
  await show(mirror, active("t1", "Fix the bug", [text("On it")]));
  assert.doesNotMatch(messages.get("m1")!.text, /Fix the bug/);
  assert.equal(await mirror.send("And this", [], "steer"), "steer", "reaches the agent while it works");
});

test("a permission request shows the exact command and only works once", async () => {
  const { mirror, messages, calls } = setup();
  await show(mirror, active("t1", "Test it", [tool(ToolCallStatus.PendingConfirmation)]));
  const request = messages.get("m2")!;
  assert.match(request.text, /command: npm test/);
  assert.deepEqual(calls, [], "nothing is approved without an answer");

  const allow = request.buttons.find((button) => button.label === "Allow")!;
  assert.equal(mirror.press(allow.id), true);
  assert.deepEqual(calls, [["answer", "call-1", true]]);

  const running = tool(ToolCallStatus.Running, { confirmed: ToolCallConfirmationReason.UserAction });
  await show(mirror, active("t1", "Test it", [running]));
  assert.deepEqual(messages.get("m2")!.buttons.map((b) => [b.label, b.disabled]), [["Allowed", true]]);
  assert.equal(mirror.press(allow.id), false);
  assert.equal(messages.size, 2);
});

test("a request denied in VS Code is closed in Discord", async () => {
  const { mirror, messages } = setup();
  await show(mirror, active("t1", "Test it", [tool(ToolCallStatus.PendingConfirmation)]));
  const denied = tool(ToolCallStatus.Cancelled, { reason: ToolCallCancellationReason.Denied });
  await show(mirror, active("t1", "Test it", [denied]));
  assert.equal(messages.get("m2")!.buttons[0]!.label, "Not allowed");
});

test("a request whose details cannot be shown cannot be allowed from Discord", async () => {
  const { mirror, messages } = setup();
  const hidden = tool(ToolCallStatus.PendingConfirmation, { toolInput: { uri: "file:///big.json" } });
  await show(mirror, active("t1", "Test it", [hidden]));
  assert.deepEqual(messages.get("m2")!.buttons.map((b) => b.label), ["Deny"]);
});

test("only finished work, permissions and questions notify, and never twice", async () => {
  const { mirror, restart, pings } = setup();
  await show(mirror, active("t1", "Test it", [text("Working on it")]));
  assert.deepEqual(pings, [], "an answer being written is silent");
  await show(mirror, active("t1", "Test it", [tool(ToolCallStatus.PendingConfirmation)]));
  await show(mirror, { turns: [done("t1", "Test it", [text("Done")])] });
  await show(mirror, { turns: [done("t1", "Test it", [text("Done")])] });
  assert.deepEqual(pings, ["**Permission needed: PowerShell**", "Done"]);

  await show(restart(), { turns: [done("t1", "Test it", [text("Done")])] });
  await show(mirror, active("t2", "More", [text("Hm")]));
  await show(mirror, { turns: [{ ...done("t2", "More", [text("Hm")]), state: TurnState.Cancelled }] });
  assert.equal(pings.length, 2, "a restart and stopped work are silent");

  await show(mirror, active("t3", "Go", [text("Hm")]));
  await show(mirror, { turns: [done("t3", "Go", [text("Hm")])], ...active("t4", "Steer", [text("Hm")]) });
  assert.equal(pings.length, 2, "work that goes on with the next message is not finished");
  await show(mirror, { turns: [done("t4", "Steer", [text("Ok")])] });
  assert.equal(pings.length, 3);
});

test("a question can be answered or skipped once", async () => {
  const { mirror, messages, calls, pings } = setup();
  const request = { id: "q-1", message: "Which one?", questions: [{ id: "x", message: "Which one?", kind: "text" }] };
  const ask = (response?: string) => ({ kind: "inputRequest", request, response }) as unknown as ResponsePart;
  await show(mirror, active("t1", "Go", [ask()]));
  assert.deepEqual(pings, ["**The agent has a question**"]);
  const [answer, skip] = messages.get("m2")!.buttons;
  assert.equal(mirror.question(answer!.id)?.id, "q-1");
  assert.equal(mirror.press(skip!.id), true);
  assert.deepEqual(calls, [["question", "q-1", undefined]]);

  await show(mirror, active("t1", "Go", [ask("decline")]));
  assert.equal(messages.get("m2")!.buttons[0]!.label, "Skipped");
  assert.equal(mirror.question(answer!.id), undefined);
  assert.equal(mirror.press(skip!.id), false);
});

test("the thread says when Allow all is turned on and off, wherever that happens", async () => {
  const { mirror, messages } = setup();
  mirror.setSession({ config: { values: { autoApprove: "default" } }, chats: [] } as unknown as SessionState);
  await show(mirror, {});
  assert.equal(messages.size, 0);
  await show(mirror, { config: { values: { autoApprove: "autoApprove" } }, ...active("t1", "Go", [text("Hi")]) });
  assert.match(messages.get("m1")!.text, /Allow all is on/);
  assert.match(messages.get("m2")!.text, /Working: Writing · Allow all is on/);
  await show(mirror, { config: { values: { autoApprove: "default" } }, ...active("t1", "Go", [text("Hi")]) });
  assert.match(messages.get("m3")!.text, /Allow all is off/);
  assert.equal(messages.size, 3);
});

test("the thread says when a stop leaves queued messages, and when steering has to wait", async () => {
  const { mirror, messages } = setup();
  await show(mirror, active("t1", "Go", [text("Hm")]));
  assert.equal(mirror.needsAnswer, false);
  await show(mirror, active("t1", "Go", [tool(ToolCallStatus.PendingConfirmation)]));
  assert.equal(mirror.needsAnswer, true);
  const queuedMessages = [{ id: "q", message: user("Later") }] as ChatState["queuedMessages"];
  await show(mirror, { turns: [{ ...done("t1", "Go", [text("Hm")]), state: TurnState.Cancelled }], queuedMessages });
  assert.match([...messages.values()].at(-1)!.text, /still waiting: 1/);
});

test("only the latest answer has the settings button, also for answers from before it existed", async () => {
  const buttonsOf = (id: string) => messages.get(id)!.buttons.map((button) => button.id.split(":")[0]);
  const old = { ...newRecord(), turnId: "t1", messageIds: ["m1"], finished: true };
  const { mirror, messages } = setup(old);
  messages.set("m1", { text: "Old answer", buttons: [] });
  await show(mirror, { turns: [done("t1", "Old", [text("Old answer")])] });
  assert.deepEqual(buttonsOf("m1"), ["settings"]);
  assert.equal(messages.get("m1")!.text, "Old answer");

  await show(mirror, { turns: [done("t1", "Old", [text("Old answer")])], ...active("t2", "New", [text("x\n".repeat(1500))]) });
  assert.deepEqual([buttonsOf("m1"), buttonsOf("m2"), buttonsOf("m3")], [[], [], ["stop", "settings"]]);
  await show(mirror, { turns: [done("t2", "New", [text("x\n".repeat(1500))])] });
  assert.deepEqual([buttonsOf("m2"), buttonsOf("m3")], [[], ["settings"]]);
});

test("a read-only sub-agent has no buttons, and leaves permissions and notifications to its chat", async () => {
  const { mirror, messages, pings } = setup({ ...newRecord(), subAgent: "read-only" });
  await show(mirror, active("t1", "Look", [tool(ToolCallStatus.PendingConfirmation)]));
  await show(mirror, { turns: [done("t1", "Look", [text("Found it")])] });
  assert.equal(messages.size, 1);
  assert.match(messages.get("m1")!.text, /Task from the main agent[^]*Found it/);
  assert.deepEqual(messages.get("m1")!.buttons, []);
  assert.deepEqual(pings, []);
});

test("the stop button stops only the turn it belongs to", async () => {
  const { mirror, messages, calls } = setup();
  await show(mirror, active("t1", "Go", [text("Working on it")]));
  const stop = messages.get("m1")!.buttons[0]!.id;
  assert.equal(mirror.press(stop), true);
  assert.deepEqual(calls, [["stop", "t1"]]);
  await show(mirror, active("t2", "Next", [text("Another")]));
  assert.equal(mirror.press(stop), false);
});

test("long answers are split without losing text or breaking code blocks", () => {
  const code = Array.from({ length: 300 }, (_, i) => `const value${i} = ${i};`).join("\n");
  const long = `Intro\n\`\`\`ts\n${code}\n\`\`\`\nEnd ${"x".repeat(5000)}`;
  const chunks = splitMessage(long);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= MESSAGE_LIMIT, `${chunk.length} characters`);
    assert.equal((chunk.match(/^```/gm) ?? []).length % 2, 0, "every code block is closed");
  }
  const joined = chunks.join("\n");
  for (let i = 0; i < 300; i++) assert.ok(joined.includes(`const value${i} = ${i};`));
  assert.equal((joined.match(/x/g) ?? []).length, 5000);
});

test("a table becomes a list, because Discord cannot show tables", async () => {
  const shown = async (...lines: string[]) => {
    const { mirror, messages } = setup();
    await show(mirror, { turns: [done("t1", "Go", [text(lines.join("\n"))])] });
    return messages.get("m1")!.text.split("\n").slice(3, -2);
  };
  assert.deepEqual(
    await shown("Before", "", "| You dig | What happens |", "|---|:---:|", "| **Under a tire** | It [sinks](C:\\a.md) |", "| `a \\| b` | One<br>two |", "", "After"),
    ["Before", "", "-# You dig · What happens", "- **Under a tire**: It sinks", "- **`a | b`**: One · two", "", "After"],
  );
  assert.deepEqual(await shown("| | Discord | Slack |", "| --- | --- | --- |", "| Levels | 3 | 2 |", "| Price | | Paid |"), [
    ...["- **Levels**", "  - Discord: 3", "  - Slack: 2"],
    ...["- **Price**", "  - Slack: Paid"],
  ]);
  const same = ["```md", "| A | B |", "|---|---|", "| 1 | 2 |", "```", "Use a | b", "---", "| not a table |"];
  assert.deepEqual(await shown(...same), same, "code and other lines with | stay as they are");
  assert.deepEqual(await shown("| A | B |", "|---|"), ["| A | B |", "|---|"], "a table that is still being written");
});

test("a long command is shown in full", () => {
  const command = `echo ${"z".repeat(6000)} && del important.txt`;
  const { text: request } = renderApproval((tool(ToolCallStatus.PendingConfirmation, { toolInput: command }) as { toolCall: ToolCallState }).toolCall);
  const shown = splitMessage(request).join("");
  assert.equal((shown.match(/z/g) ?? []).length, 6000);
  assert.match(shown, /del important\.txt/);
});

test("a project folder matches the way VS Code writes it", { skip: process.platform !== "win32" }, () => {
  assert.equal(folderToUri("C:\\dev\\my cool game"), "file:///c%3A/dev/my%20cool%20game");
  assert.equal(isSameFolder("file:///c%3A/dev/my%20cool%20game", "C:\\Dev\\My Cool Game"), true);
  assert.equal(isSameFolder("file:///c%3A/dev/other", "C:\\dev\\my cool game"), false);
});

test("pictures of an answer and of tools are sent once, and only from places the agent may read", async () => {
  const root = await mkdtemp(join(tmpdir(), "images-"));
  try {
    const folder = join(root, "my app");
    await mkdir(folder);
    const png = (text: string) => Buffer.from(`\x89PNG\r\n${text}`, "latin1");
    await writeFile(join(folder, "chart one.png"), png("chart"));
    await writeFile(join(folder, "handed over.png"), png("handed over"));
    await writeFile(join(folder, "secret.png"), "TOKEN=1");
    await writeFile(join(folder, "huge.png"), Buffer.concat([png(""), Buffer.alloc(11 * 1024 * 1024)]));
    await writeFile(join(root, "private.png"), png("private"));
    await writeFile(join(root, "opened.png"), png("opened"));

    const result = (toolCallId: string, toolName: string, data: Buffer, path = "") => {
      const content = [{ type: ToolResultContentType.EmbeddedResource, data: data.toString("base64"), contentType: "image/png" }];
      return tool(ToolCallStatus.Completed, { toolCallId, toolName, toolInput: JSON.stringify({ path }), content });
    };
    const parts = [
      result("1", "screenshot", png("page")),
      result("2", "screenshot", png("page")),
      result("3", "view", png("only looked at"), join(folder, "other.png")),
      result("4", "view", png("opened"), join(root, "opened.png")),
      tool(ToolCallStatus.Completed, {
        toolCallId: "5",
        toolName: "add_artifact_or_reference",
        toolInput: JSON.stringify({ items: [{ type: "file", uri: folderToUri(join(folder, "handed over.png")) }, { type: "website" }] }),
      }),
      text(`![Chart](<${join(folder, "chart one.png")}>) and [again](chart%20one.png), \`![code](code.png)\``),
      text("![x](secret.png) ![x](missing.png) ![x](huge.png) ![x](../private.png) ![x](../opened.png) ![web](https://a.b/c.png)"),
    ];
    const { mirror, restart, messages, images } = setup(newRecord(), folder);
    await show(mirror, active("t1", "Draw", parts));
    assert.deepEqual(images, ["screenshot.png"], "links wait until the answer is done");
    await show(mirror, { turns: [done("t1", "Draw", parts)] });
    assert.deepEqual(images, ["screenshot.png", "handed-over.png", "chart-one.png", "opened.png"]);

    const texts = [...messages.values()].map((message) => message.text);
    assert.match(texts[0]!, /🖼️ Chart and again/);
    assert.ok(texts.some((line) => /huge\.png is too large/.test(line)));
    assert.ok(texts.some((line) => /private\.png is not shown/.test(line)));
    assert.equal(messages.size, 3);

    await show(restart(), { turns: [done("t1", "Draw", parts)] });
    assert.deepEqual([images.length, messages.size], [4, 3], "a restart sends nothing again");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a picture that cannot be sent does not hold up the answer, and there are at most ten", async () => {
  const pictures = Array.from({ length: 14 }, (_, index) => {
    const data = Buffer.from(`\x89PNG${index}`, "latin1").toString("base64");
    const content = [{ type: ToolResultContentType.EmbeddedResource, data, contentType: "image/png" }];
    return tool(ToolCallStatus.Completed, { toolCallId: `${index}`, toolName: "draw", content });
  });
  const { mirror, messages, images } = setup();
  await show(mirror, { turns: [done("t1", "Draw", pictures)] });
  assert.equal(images.length, 10);
  assert.match([...messages.values()].at(-1)!.text, /more pictures/);

  const other = setup();
  const reference = { kind: ResponsePartKind.ContentRef, uri: "ahp:/picture", contentType: "image/png" } as ResponsePart;
  await show(other.mirror, { turns: [done("t1", "Draw", [reference, text("Here it is")])] });
  assert.match([...other.messages.values()].at(-1)!.text, /could not be sent/);
  assert.equal(other.mirror.record.finished, true);
});
