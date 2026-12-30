import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionModelInfo } from "@microsoft/agent-host-protocol";
import { ChannelNames, channelName, circleOf, threadName } from "./names.ts";
import { applyPreset, describePreset } from "./presets.ts";
import { UserError } from "./projects.ts";
import { type Catalog, change, choicesFor, describe } from "./settings.ts";

function model(id: string, name: string, effort: string[], context: number[]): SessionModelInfo {
  const properties = {
    ...(effort.length > 0 && { thinkingLevel: { type: "string", title: "", enum: effort, default: "medium" } }),
    ...(context.length > 0 && {
      contextSize: { type: "number", title: "", enum: context, enumLabels: ["200K", "1M"], default: context[0] },
    }),
  };
  return { id, name, provider: "p", configSchema: { type: "object", properties } } as unknown as SessionModelInfo;
}

const catalog: Catalog = {
  models: [
    model("opus", "Claude Opus", ["low", "medium", "xhigh"], [200000, 1000000]),
    model("codex", "Codex", ["low", "medium"], []),
    model("haiku", "Haiku", [], []),
    { ...model("off", "Turned off", [], []), policyState: "disabled" } as unknown as SessionModelInfo,
  ],
  agents: [{ value: "builtin:/ask.md", label: "Ask" }],
  modes: [{ value: "plan", label: "Plan" }],
  permissions: [{ value: "autoApprove", label: "Allow all" }],
};

test("a new model keeps the effort and context size only when it supports them", () => {
  let settings = change("model", "Claude Opus", catalog, {});
  settings = change("thinking", "xhigh", catalog, settings);
  settings = change("context", "1M", catalog, settings);
  assert.deepEqual(settings.model, { id: "opus", config: { thinkingLevel: "xhigh", contextSize: 1000000 } });
  assert.deepEqual(change("model", "codex", catalog, settings).model, { id: "codex", config: { thinkingLevel: "medium" } });
  assert.deepEqual(change("model", "haiku", catalog, settings).model, { id: "haiku" });
});

test("the effort saved by VS Code under its other name is understood", () => {
  const settings = { model: { id: "opus", config: { reasoningEffort: "xhigh", contextSize: 200000 } } };
  assert.equal(describe("thinking", catalog, settings), "xhigh");
  assert.deepEqual(change("context", "1M", catalog, settings).model!.config, { thinkingLevel: "xhigh", contextSize: 1000000 });
});

test("only what the chosen model supports is offered, and anything else is refused", () => {
  const codex = { model: { id: "codex" } };
  assert.deepEqual(choicesFor("thinking", catalog, codex).map(({ value }) => value), ["low", "medium"]);
  assert.deepEqual(choicesFor("context", catalog, codex), []);
  assert.ok(!choicesFor("model", catalog, {}).some(({ value }) => value === "off"));
  assert.throws(() => change("thinking", "xhigh", catalog, codex), UserError);
  assert.throws(() => change("thinking", "low", catalog, {}), /model first/);
});

test("a preset whose model is gone changes nothing, and an agent of another project is skipped", () => {
  const settings = { mode: "plan", agent: "file:///other/reviewer.agent.md" };
  const gone = { name: "Old", settings: { ...settings, model: "gone" } };
  assert.throws(() => applyPreset(gone, catalog, {}), /no longer available/);
  assert.deepEqual(applyPreset({ name: "Review", settings }, catalog, {}), { settings: { mode: "plan" }, skipped: ["agent"] });
  assert.equal(describePreset({ name: "Review", settings }, catalog), "reviewer · Plan");
});

test("choosing the normal agent removes a custom one", () => {
  const settings = change("agent", "ask", catalog, {});
  assert.equal(settings.agent, "builtin:/ask.md");
  assert.equal(change("agent", "Agent", catalog, settings).agent, undefined);
});

test("a circle shows working, finished or needs you", () => {
  const read = 32;
  assert.equal(circleOf(8 | read), "🌀", "working");
  assert.equal(circleOf(24 | read), "🟡", "waits for a permission or an answer");
  assert.equal(circleOf(2), "🟡", "failed");
  assert.equal(circleOf(1), "⚪", "finished");
  assert.equal(circleOf(1 | read), "⚪", "finished, and read in VS Code");
  assert.ok(threadName(1, "x".repeat(100)).length <= 100);
  assert.equal(channelName("193: own Price & rules, été!"), "193-own-price-rules-été");
  assert.equal(channelName("???"), "chat");
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("working and finished both show at once, and while Discord refuses only the newest waits", async () => {
  const names: string[] = [];
  let isLimited = false;
  const channels = new ChannelNames(async (_id, name) => {
    if (isLimited) {
      isLimited = false;
      throw Object.assign(new Error("limited"), { retryAfter: 20 });
    }
    names.push(name);
  }, 5);
  const keepAlive = setInterval(() => {}, 10);
  channels.set("1", "working", "finished");
  await sleep(60);
  channels.set("1", "finished", "working");
  await sleep(60);
  assert.deepEqual(names, ["working", "finished"]);

  isLimited = true;
  channels.set("1", "working", "finished");
  await sleep(60);
  channels.set("1", "needs you", "finished");
  channels.set("1", "working again", "finished");
  await sleep(900);
  clearInterval(keepAlive);
  assert.deepEqual(names, ["working", "finished", "working again"]);
});
