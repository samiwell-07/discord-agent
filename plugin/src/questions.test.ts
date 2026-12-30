import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatInputRequest } from "@microsoft/agent-host-protocol";
import { downloadFiles } from "./files.ts";
import { UserError } from "./projects.ts";
import { answersFrom, fieldsFor, renderQuestion } from "./questions.ts";
import { toForm } from "./sync.ts";

const options = [
  { id: "a", label: "Apple" },
  { id: "b", label: "Banana", description: "Yellow", recommended: true },
];

function request(...questions: object[]): ChatInputRequest {
  return {
    id: "r1",
    message: "Before I start",
    questions: questions.map((question, index) => ({ id: `id${index}`, message: `Question ${index}`, ...question })),
  } as unknown as ChatInputRequest;
}

const fill = (values: Record<string, string[]>) => new Map(Object.entries(values));

test("a choice, several choices, a number and a yes or no reach the agent in its own format", () => {
  const asked = request(
    { kind: "single-select", options },
    { kind: "multi-select", options },
    { kind: "integer" },
    { kind: "boolean" },
  );
  assert.deepEqual(answersFrom(asked, fill({ q0: ["1"], q1: ["0", "1"], q2: ["12"], q3: ["1"] })), {
    id0: { state: "submitted", value: { kind: "selected", value: "b" } },
    id1: { state: "submitted", value: { kind: "selected-many", value: ["a", "b"] } },
    id2: { state: "submitted", value: { kind: "number", value: 12 } },
    id3: { state: "submitted", value: { kind: "boolean", value: false } },
  });
});

test("a typed answer replaces the choices", () => {
  const asked = request({ kind: "single-select", options });
  assert.deepEqual(fieldsFor(asked)!.map(({ id }) => id), ["q0", "q0t"]);
  assert.deepEqual(answersFrom(asked, fill({ q0: ["0"], q0t: [" Mango "] })), {
    id0: { state: "submitted", value: { kind: "selected", value: "", freeformValues: ["Mango"] } },
  });
});

test("an empty answer is skipped, unless the agent requires it", () => {
  assert.deepEqual(answersFrom(request({ kind: "text" }), fill({ q0: [" "] })), { id0: { state: "skipped" } });
  assert.throws(() => answersFrom(request({ kind: "text", required: true }), fill({ q0: [""] })), UserError);
  assert.throws(() => answersFrom(request({ kind: "integer" }), fill({ q0: ["1.5"] })), /whole number/);
});

test("a question Discord cannot show is left to VS Code", () => {
  const six = request(...Array.from({ length: 6 }, () => ({ kind: "text" })));
  assert.equal(fieldsFor(six), null);
  assert.match(renderQuestion(six), /only be answered in VS Code/);
  assert.match(renderQuestion(request({ kind: "single-select", options })), /Banana \(recommended\): Yellow/);
});

test("the form respects Discord's limits", () => {
  const long = "x".repeat(300);
  const asked = request(
    { kind: "multi-select", title: long, message: long, options: [{ id: "1", label: long, description: long }] },
    { kind: "text", title: long, required: true, defaultValue: "start" },
  );
  assert.doesNotThrow(() => toForm("answer:1", fieldsFor(asked)!).toJSON());
});

test("files that are too large are refused before downloading", async () => {
  const file = { name: "video.mp4", size: 9 * 1024 * 1024, url: "http://127.0.0.1:1/", contentType: null };
  await assert.rejects(downloadFiles([file]), (error) => error instanceof UserError && /9\.0 MB/.test(error.message));
});
