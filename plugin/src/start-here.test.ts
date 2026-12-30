import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { MessageFlags } from "discord.js";
import { type Channels, ProjectStore } from "./projects.ts";
import { StartHere, text } from "./start-here.ts";

const MINUTE = 60_000;

let folder: string;
beforeEach(async () => void (folder = await mkdtemp(join(tmpdir(), "start-"))));
afterEach(() => rm(folder, { recursive: true, force: true }));

/** A server whose channels only have messages. The bot may not delete the ones whose text is in `refused`. */
async function setup(refused: string[] = [], mayPin = true) {
  const places = new Map<string, { id: string; content: string; createdAt: number }[]>([["start", []], ["other", []]]);
  let pins: string[] = [];
  let made = 0;
  let edits = 0;
  const write = (channelId: string, content: string, age = 0) => {
    const id = String(1587000000000000000n + BigInt(++made));
    places.get(channelId)!.push({ id, content, createdAt: Date.now() - age });
    return id;
  };
  const contentOf = (message: any) => message.components[0].content as string;
  const channels = {
    post: async (channelId: string, message: unknown) => write(channelId, contentOf(message)),
    edit: async (channelId: string, id: string, message: unknown) => {
      edits++;
      const found = places.get(channelId)!.find((other) => other.id === id);
      if (found) found.content = contentOf(message);
      return Boolean(found);
    },
    pinsIn: async () => pins,
    pin: async (_channelId: string, id: string) => {
      if (mayPin) pins = [id, ...pins.filter((other) => other !== id)];
      return mayPin;
    },
    messagesIn: async (channelId: string, limit: number) => places.get(channelId)!.slice(-limit).reverse(),
    removeMessage: async (channelId: string, id: string) => {
      const list = places.get(channelId)!;
      const index = list.findIndex((other) => other.id === id);
      if (refused.includes(list[index]?.content ?? "")) return false;
      if (index >= 0) list.splice(index, 1);
      return true;
    },
  } as unknown as Channels;
  const file = join(folder, "projects.json");
  await (await ProjectStore.open(file)).saveHeading({ channelId: "start" });
  const texts = { map: "map", guide: "guide" };
  const build = (key: "map" | "guide") => () => ({ flags: MessageFlags.IsComponentsV2 as const, components: [text(texts[key])] });
  const open = async () => {
    const store = await ProjectStore.open(file);
    const messages = [{ key: "mapId" as const, build: build("map") }, { key: "guideId" as const, build: build("guide") }];
    return { store, startHere: new StartHere(store, channels, messages) };
  };
  const shown = (channelId = "start") => places.get(channelId)!.map(({ content }) => content);
  const erase = (content: string) => {
    const list = places.get("start")!;
    list.splice(list.findIndex((message) => message.content === content), 1);
  };
  const pinned = () => pins.map((id) => places.get("start")!.find((message) => message.id === id)?.content);
  const pinByHand = (id: string) => void (pins = [id, ...pins]);
  return { open, write, shown, erase, texts, pinned, pinByHand, edits: () => edits };
}

test("the map is above the guide, and both are edited in place and not posted again after a restart", async () => {
  const { open, shown, texts, edits } = await setup();
  const { startHere } = await open();
  await Promise.all([startHere.update(), startHere.update()]);
  assert.deepEqual([shown(), edits()], [["map", "guide"], 0]);
  texts.map = "new map";
  await startHere.update();
  assert.deepEqual([shown(), edits()], [["new map", "guide"], 1]);
  await (await open()).startHere.update();
  assert.deepEqual(shown(), ["new map", "guide"]);
});

test("a guide above the map is posted again below it, also when the map was deleted", async () => {
  const { open, write, shown, erase, texts } = await setup();
  const guideId = write("start", "old guide");
  const mapId = write("start", "map");
  const { store, startHere } = await open();
  await store.saveHeading({ channelId: "start", guideId, mapId, mapClosed: true });
  await startHere.update();
  assert.deepEqual(shown(), ["map", "guide"]);
  assert.deepEqual([store.heading!.mapId, store.heading!.mapClosed], [mapId, true], "the map stays, because it can be pinned");

  erase("map");
  texts.map = "changed map";
  await startHere.update();
  assert.deepEqual(shown(), ["changed map", "guide"]);
});

test("both messages are pinned with the map first, also when only the map was pinned", async () => {
  const { open, write, pinned, pinByHand } = await setup();
  const mapId = write("start", "map");
  const guideId = write("start", "guide");
  pinByHand(mapId);
  const { store, startHere } = await open();
  await store.saveHeading({ channelId: "start", mapId, guideId });
  await startHere.tidy();
  assert.deepEqual(pinned(), ["map", "guide"]);
  pinByHand(write("start", "pinned by someone"));
  await startHere.tidy();
  assert.deepEqual(pinned(), ["pinned by someone", "map", "guide"], "other pins are left alone");
});

test("without the right to pin, old messages are still deleted", async () => {
  const { open, write, shown, pinned } = await setup([], false);
  const { startHere } = await open();
  await startHere.update();
  write("start", "old", 60 * MINUTE);
  await startHere.tidy();
  assert.deepEqual([shown(), pinned()], [["map", "guide"], []]);
});

test("other messages in start-here go after ten minutes, also ones from before a restart", async () => {
  const { open, write, shown } = await setup();
  write("start", "written while the bot was off", 60 * MINUTE);
  write("other", "in another channel", 60 * MINUTE);
  const { startHere } = await open();
  await startHere.tidy();
  assert.equal(shown().length, 1, "nothing is deleted before the bot knows its own messages");

  await startHere.update();
  write("start", "new", 9 * MINUTE);
  write("start", "almost old", 10 * MINUTE - 100);
  await startHere.tidy();
  assert.deepEqual(shown(), ["map", "guide", "new", "almost old"]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(shown(), ["map", "guide", "new"], "it comes back for the next one");
  assert.deepEqual(shown("other"), ["in another channel"]);
});

test("a new message does not make an older one stay longer", async () => {
  const { open, write, shown } = await setup();
  const { startHere } = await open();
  await startHere.update();
  write("start", "almost old", 10 * MINUTE - 100);
  // Discord reports a new message, such as its note about a pin, while the others are being looked at.
  const tidying = startHere.tidy();
  startHere.tidyLater();
  await tidying;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(shown(), ["map", "guide"]);
});

test("a message the bot may not delete does not hold up the others", async () => {
  const { open, write, shown } = await setup(["not allowed"]);
  const { startHere } = await open();
  await startHere.update();
  write("start", "reply of the bot", 60 * MINUTE);
  write("start", "not allowed", 60 * MINUTE);
  await startHere.tidy();
  assert.deepEqual(shown(), ["map", "guide", "not allowed"]);
});
