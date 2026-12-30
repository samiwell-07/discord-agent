import assert from "node:assert/strict";
import { test } from "node:test";
import { PermissionFlagsBits } from "discord.js";
import { HIDING, type Overwrite, showingChanges, WRITING, writingChanges } from "./lock.ts";

const EVERYONE = "everyone";
const ALL = WRITING.reduce((sum, name) => sum | PermissionFlagsBits[name], 0n);
const { ViewChannel, ManageMessages, SendMessages } = PermissionFlagsBits;

/** Does what Discord does with each change. */
function applyTo(current: Overwrite[], writers: string[], names: typeof WRITING | typeof HIDING = WRITING) {
  const all = names.reduce((sum, name) => sum | PermissionFlagsBits[name], 0n);
  const after = new Map(current.map((overwrite) => [overwrite.id, { ...overwrite }]));
  const changes = writingChanges(current, EVERYONE, writers, names);
  for (const { id, isPerson, canWrite } of changes) {
    const { allow, deny } = after.get(id) ?? { allow: 0n, deny: 0n };
    after.set(id, {
      id,
      isPerson,
      allow: canWrite ? allow | all : allow & ~all,
      deny: canWrite === false ? deny | all : deny & ~all,
    });
  }
  return { after, changes, list: [...after.values()] };
}

test("only the writers can write, the bot is first and everyone is last, and doing it again changes nothing", () => {
  const { after, changes, list } = applyTo([], ["bot", "owner"]);
  assert.deepEqual(changes.map(({ id, canWrite }) => [id, canWrite]), [["bot", true], ["owner", true], [EVERYONE, false]]);
  assert.equal(after.get(EVERYONE)!.deny, ALL);
  assert.deepEqual(writingChanges(list, EVERYONE, ["bot", "owner"]), []);
});

test("someone who gets or loses access is the only change, and other permissions stay", () => {
  const isPrivate: Overwrite = { id: EVERYONE, isPerson: false, allow: 0n, deny: ViewChannel };
  const byHand: Overwrite[] = [
    isPrivate,
    { id: "bot", isPerson: true, allow: ViewChannel | ManageMessages, deny: 0n },
    { id: "team", isPerson: false, allow: SendMessages, deny: 0n },
  ];
  const locked = applyTo(byHand, ["bot"]);
  assert.equal(locked.after.get(EVERYONE)!.deny, ALL | ViewChannel, "a private folder stays private");
  assert.equal(locked.after.get("bot")!.allow, ALL | ViewChannel | ManageMessages);
  assert.equal(locked.after.get("team")!.allow, SendMessages, "a role set by hand stays");

  const given = applyTo(locked.list, ["bot", "guest"]);
  assert.deepEqual(given.changes, [{ id: "guest", isPerson: true, canWrite: true }]);
  const removed = applyTo(given.list, ["bot"]);
  assert.deepEqual(removed.changes, [{ id: "guest", isPerson: true, canWrite: null }]);
  assert.equal(removed.after.get("guest")!.allow, 0n);
});

test("a hidden channel is only seen by its writers, also not by a role set by hand, and the bot never loses it", () => {
  const byHand: Overwrite[] = [
    { id: "guest", isPerson: true, allow: ALL, deny: 0n },
    { id: "team", isPerson: false, allow: ViewChannel, deny: 0n },
  ];
  const hidden = applyTo(byHand, ["bot", "owner"], HIDING);
  assert.deepEqual(hidden.changes.map(({ id, canWrite }) => [id, canWrite]), [["bot", true], ["owner", true], ["guest", null], ["team", null], [EVERYONE, false]]);
  assert.equal(hidden.after.get(EVERYONE)!.deny, ALL | ViewChannel);
  assert.equal(hidden.after.get("team")!.allow, 0n);
  assert.deepEqual(writingChanges(hidden.list, EVERYONE, ["bot", "owner"], HIDING), []);

  const shown = showingChanges(hidden.list, EVERYONE).map(({ id }) => id);
  assert.deepEqual([shown[0], shown.slice(1).sort()], [EVERYONE, ["bot", "owner"]]);
  assert.deepEqual(showingChanges(byHand, EVERYONE), []);
});
