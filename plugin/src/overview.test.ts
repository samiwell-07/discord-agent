import assert from "node:assert/strict";
import { test } from "node:test";
import { chatCommands } from "./chat-commands.ts";
import { projectCommand } from "./commands.ts";
import { type MapFolder, mapOf } from "./map.ts";
import { copyView, generalView, type Laptop, laptopView, Overview } from "./overview.ts";
import type { Channels } from "./projects.ts";

const MINUTE = 60_000;
const COMMANDS = [projectCommand, ...chatCommands].map((command) => ({ id: "888888888888888888", ...command.toJSON() }));

/** One server that several bots share. */
function server() {
  const messages: { id: string; authorId: string; isBot: boolean; createdAt: number; title: string; components?: () => object[] }[] = [];
  /** The laptops that have a start-here, with its map. */
  const starts: { id: string; laptop: string; letters: string; folders: MapFolder[] }[] = [];
  const made: string[] = [];
  const first: string[] = [];
  const removedByOthers: string[] = [];
  let count = 0;
  let edits = 0;
  const titleOf = (message: any): string => message.content ?? message.components[0].components[0].content;
  const write = (authorId: string, title: string, age = 0, components?: object[]) => {
    const id = String(1000 + ++count);
    messages.push({ id, authorId, isBot: /^\d+$/.test(authorId), createdAt: Date.now() - age, title, components: components && (() => components) });
    return id;
  };
  const channelsFor = (botId: string) =>
    ({
      withTopic: () => made[0],
      startHeres: () => starts,
      createChannel: async (parent: string | null, name: string) => {
        assert.equal(parent, null);
        made.push(name);
        return name;
      },
      placeFirst: async (id: string) => void first.push(id),
      post: async (_id: string, message: any) => write(botId, titleOf(message), 0, message.components),
      edit: async (_id: string, id: string, message: any) => {
        const found = messages.find((other) => other.id === id);
        if (found) assert.equal(found.authorId, botId, "a bot can only edit its own messages");
        if (found) Object.assign(found, { title: titleOf(message), components: () => message.components });
        edits++;
        return Boolean(found);
      },
      messagesIn: async (id: string) => {
        const start = starts.find((other) => other.id === id);
        if (start) return [{ isBot: true }, { isBot: true, components: () => mapOf("1", start.folders).components }];
        return messages.map((message) => ({ ...message })).reverse();
      },
      removeMessage: async (_id: string, id: string) => {
        const [gone] = messages.splice(messages.findIndex((other) => other.id === id), 1);
        if (gone!.isBot && gone!.authorId !== botId) removedByOthers.push(gone!.title);
        return true;
      },
    }) as unknown as Channels;
  const laptops: Record<string, Laptop> = {};
  const bot = (botId: string, name: string) => {
    laptops[botId] ??= { name, letters: name.slice(0, 3).toUpperCase(), folders: [], isConnected: true, owners: ["1"], guests: [], presets: [], link: "https://link" };
    return new Overview(channelsFor(botId), "server", botId, () => laptops[botId]!, () => COMMANDS);
  };
  const shown = () => messages.map(({ authorId, title }) => `${authorId} ${title.split("\n")[0]}`);
  const textOf = (title: string) => JSON.stringify(messages.find((message) => message.title.startsWith(title))?.components?.());
  return { bot, laptops, starts, textOf, shown, write, made, first, removedByOthers, edits: () => edits };
}

const ALEX = "100 ### 💻 Alex · ALE";
const ROBIN = "200 ### 💻 Robin · ROB";

test("all laptops share one channel, with the general part below them, also when one joins later", async () => {
  const { bot, shown, made, first, laptops, edits, removedByOthers } = server();
  const alex = bot("100", "Alex");
  await alex.update();
  assert.deepEqual([made, first], [["general-view"], ["general-view"]]);
  assert.deepEqual(shown(), [ALEX, "100 # General view"]);

  const robin = bot("200", "Robin");
  await robin.update();
  await alex.update();
  assert.deepEqual(shown(), [ALEX, ROBIN, "100 # General view"]);
  assert.equal(made.length, 1);

  const before = edits();
  await alex.update();
  assert.equal(edits(), before, "nothing changed");
  laptops["100"] = { ...laptops["100"]!, isConnected: false };
  await alex.update();
  assert.equal(edits(), before + 1);

  await bot("200", "Robin").update();
  await bot("100", "Alex").update();
  assert.deepEqual(shown(), [ALEX, ROBIN, "100 # General view"], "a restart posts nothing twice");
  assert.deepEqual(removedByOthers, []);
});

test("when two bots start at the same time, one general part stays, and the other laptop can keep it too", async () => {
  const both = server();
  const [alex, robin] = [both.bot("100", "Alex"), both.bot("200", "Robin")];
  await Promise.all([alex.update(), robin.update()]);
  await robin.update();
  await alex.update();
  const [one, two, ...rest] = both.shown();
  assert.deepEqual([[one, two].sort(), rest], [[ALEX, ROBIN], ["100 # General view"]], "the faster laptop is first");

  const later = server();
  await later.bot("200", "Robin").update();
  await later.bot("100", "Alex").update();
  assert.equal(later.shown().filter((line) => line.includes("General view")).length, 1);
  await later.bot("200", "Robin").update();
  assert.deepEqual(later.shown(), [ROBIN, ALEX, "200 # General view"]);
  assert.deepEqual([...both.removedByOthers, ...later.removedByOthers], []);
});

test("a laptop whose bot does not write there is copied from its map, until it does", async () => {
  const { bot, starts, textOf, shown, write, edits, removedByOthers } = server();
  const chats = (circle: string) => [{ name: "App", chats: [{ id: "5", circle, title: "Fix it", subAgents: [] }] }];
  starts.push({ id: "11", laptop: "Alex", letters: "ALE", folders: chats("🌀") }, { id: "22", laptop: "Robin", letters: "ROB", folders: chats("🌀") });
  starts.push({ id: "33", laptop: "New", letters: "NEW", folders: [] });
  const alex = bot("100", "Alex");
  await alex.update();
  const copy = "100 ### 🖥️ Robin · ROB";
  assert.deepEqual(shown(), [ALEX, copy, "100 # General view"], "not itself, and not one without folders");
  assert.match(textOf("### 🖥️ Robin"), /🌀 1 working[^]*🌀 \[Fix it\]\(https:\/\/discord.com\/channels\/server\/5\)/);
  assert.deepEqual((await alex.laptops()).map(({ name }) => name), ["Alex"], "a copy cannot get commands");

  const before = edits();
  await alex.update();
  assert.equal(edits(), before, "nothing changed");
  starts[1]!.folders = chats("⚪");
  alex.changedIn("33");
  alex.changedIn("22");
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.equal(edits(), before + 1);
  assert.match(textOf("### 🖥️ Robin"), /Nothing is working[^]*⚪ \[Fix it\]/);
  await bot("100", "Alex").update();
  assert.deepEqual(shown(), [ALEX, copy, "100 # General view"], "a restart posts nothing twice");

  write("100", "left", 60 * MINUTE);
  const robin = bot("200", "Robin");
  await robin.update();
  await alex.update();
  await robin.update();
  assert.deepEqual(shown(), [ALEX, ROBIN, "100 # General view"], "its own part replaces the copy, and only one bot makes copies");
  assert.deepEqual(removedByOthers, []);
});

test("the bots read each other's part", async () => {
  const { bot, laptops } = server();
  const alex = bot("100", "Alex");
  laptops["100"] = {
    ...laptops["100"]!,
    name: "Alex's *big* laptop",
    owners: ["11"],
    guests: ["22", "33"],
    presets: [{ name: "Deep work", text: "Opus · Allow all" }, { name: "Quick_one", text: "Haiku" }],
    folders: [{ name: "plugin", repository: "samiwell-07/discord-agent", chats: [] }, { name: "notes", chats: [] }],
  };
  await alex.update();
  const robin = bot("200", "Robin");
  await robin.update();
  assert.deepEqual(await robin.laptops(), [
    {
      botId: "100",
      name: "Alex's *big* laptop",
      owners: ["11"],
      guests: ["22", "33"],
      folders: [{ name: "plugin", repository: "samiwell-07/discord-agent" }, { name: "notes", repository: undefined }],
      presets: ["Deep work", "Quick_one"],
    },
    { botId: "200", name: "Robin", owners: ["1"], guests: [], folders: [], presets: [] },
  ]);
});

test("what people write there is deleted after ten minutes, and nothing of the bots", async () => {
  const { bot, write, shown } = server();
  const alex = bot("100", "Alex");
  await alex.update();
  write("300", "message of a bot that is not a laptop", 60 * MINUTE);
  write("owner", "old", 11 * MINUTE);
  write("owner", "almost old", 10 * MINUTE - 100);
  write("owner", "new");
  await alex.update();
  assert.deepEqual(shown().slice(2), ["300 message of a bot that is not a laptop", "owner almost old", "owner new"]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(shown().slice(2), ["300 message of a bot that is not a laptop", "owner new"]);
});

test("the general view stays within Discord's limits, and lists every command without links", () => {
  const folders: MapFolder[] = Array.from({ length: 33 }, () => ({
    name: "f".repeat(100),
    chats: Array.from({ length: 50 }, () => ({ id: "777777777777777777", circle: "🌀", title: "c".repeat(100), subAgents: [] })),
  }));
  const people = Array.from({ length: 9 }, () => "777777777777777777");
  const presets = Array.from({ length: 25 }, () => ({ name: "p".repeat(50), text: "s".repeat(100) }));
  const laptop = { name: "*".repeat(100), letters: "ABCDE", folders, isConnected: true, owners: people, guests: people, presets, link: `https://discord.com/${"x".repeat(120)}` };
  const start = { id: "666666666666666666", laptop: laptop.name, letters: laptop.letters };
  for (const { components } of [laptopView("666666666666666666", laptop), copyView("666666666666666666", start, folders)]) {
    let count = 0;
    let characters = 0;
    const visit = (component: any) => {
      count++;
      characters += component.content?.length ?? 0;
      component.components?.forEach(visit);
      for (const item of component.items ?? []) item.components.forEach(visit);
    };
    components.forEach(visit);
    assert.ok(count <= 40, `${count} components`);
    assert.ok(characters <= 4000, `${characters} characters`);
  }

  const { embeds, components } = generalView(COMMANDS);
  assert.deepEqual(components, [], "Discord keeps the old buttons without this");
  assert.ok(embeds.every(({ description }) => description!.length <= 4096));
  for (const { name } of COMMANDS) assert.ok(embeds[1]!.description!.includes(`\`/${name}`), name);
  assert.doesNotMatch(embeds[1]!.description!, /<\//);
});
