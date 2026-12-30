import assert from "node:assert/strict";
import { test } from "node:test";
import { type MapFolder, mapOf, readMap, statusOf } from "./map.ts";

const SERVER = "666666666666666666";
const ID = "777777777777777777";

/** What is in the message: the button, the sections, and every text with how many components there are. */
function read(folders: MapFolder[], laptop?: { name: string; isClosed?: boolean }) {
  const all: any[] = [];
  const visit = (component: any) => {
    all.push(component);
    for (const child of [...(component.components ?? []), ...(component.accessory ? [component.accessory] : [])]) visit(child);
    for (const item of component.items ?? []) item.components.forEach(visit);
  };
  mapOf(SERVER, folders, laptop).components.forEach(visit);
  const blocks = all.filter(({ items }) => items).map(({ items }) => items as { label: string; components: any[] }[]);
  const texts = all.filter(({ content }) => content !== undefined).map(({ content }) => content as string);
  return { count: all.length, button: all.find(({ custom_id }) => custom_id)?.label, blocks, items: blocks.flat(), texts };
}

test("the map shows folders, chats and sub-agents, and a laptop that is one category can be closed", () => {
  const folders: MapFolder[] = [
    {
      name: "App",
      chats: [
        { id: "1", circle: "🌀", title: "Fix [urgent] https://a.b/c", subAgents: [{ id: "2", circle: "⚪", title: "Explore" }] },
        { id: "3", circle: "⚪", title: "Write *docs*", subAgents: [] },
      ],
    },
    { name: "Empty", chats: [] },
  ];
  const { items, button } = read(folders);
  const url = `https://discord.com/channels/${SERVER}`;
  assert.deepEqual(
    items.map(({ label, components }) => [label, components[0].content]),
    [
      ["📁 App", `🌀 [Fix (urgent) a.b/c](${url}/1)\n\u2003\u2003└ ⚪ 🤖 [Explore](${url}/2)\n⚪ [Write \\*docs\\*](${url}/3)`],
      ["📁 Empty", "-# No open chats"],
    ],
  );
  assert.equal(button, undefined);

  const laptop = read(folders, { name: "Laptop" });
  assert.deepEqual([laptop.items.length, laptop.button, laptop.texts[0]], [2, "▼ Close", "### 💻 Laptop"]);
  const closed = read(folders, { name: "Laptop", isClosed: true });
  assert.deepEqual([closed.items.length, closed.button, closed.texts], [0, "▶ Open", ["### 💻 Laptop"]]);
  assert.match(read([]).texts.join(), /\/project add/);
});

test("another bot reads the same folders, chats and sub-agents from a map", () => {
  const folders: MapFolder[] = [
    {
      name: "App",
      chats: [
        { id: "1", circle: "🌀", title: "Fix *the* 🤖 (urgent) thing_one", subAgents: [{ id: "2", circle: "⚪", title: "Explore" }] },
        { id: "3", circle: "🟡", title: "Docs", subAgents: [] },
      ],
    },
    { name: "Empty", chats: [] },
  ];
  assert.deepEqual(readMap(mapOf(SERVER, folders).components), folders);
  assert.deepEqual(readMap(mapOf(SERVER, folders, { name: "Laptop" }).components), folders);
  assert.equal(readMap(mapOf(SERVER, []).components), undefined);
  assert.equal(readMap([]), undefined);
});

test("the bot's status counts the chats of all folders, and what needs the owner is first", () => {
  const status = (...folders: string[][]) =>
    statusOf(folders.map((circles) => ({ name: "App", chats: circles.map((circle) => ({ id: ID, circle, title: "Chat", subAgents: [] })) })), true);
  assert.equal(status(["🌀", "⚪"], ["🟡", "🌀"]), "🟡 1 needs you · 🌀 2 working");
  assert.equal(status(["🟡", "🟡"]), "🟡 2 need you");
  assert.equal(status(["⚪"], []), "⚪ Nothing is working");
  assert.equal(statusOf([], false), "VS Code is closed");
});

test("the map stays within Discord's limits, and says what it leaves out", () => {
  const subAgents = Array.from({ length: 9 }, () => ({ id: ID, circle: "⚪", title: "s".repeat(100) }));
  const folderWith = (chats: number, name = "f".repeat(100)): MapFolder => ({
    name,
    chats: Array.from({ length: chats }, (_, index) => ({ id: ID, circle: "⚪", title: `${index} ${"c".repeat(97)}`, subAgents })),
  });
  for (const [folders, chats] of [[1, 50], [2, 10], [10, 5], [33, 50]] as const) {
    const { count, blocks, items, texts } = read(Array.from({ length: folders }, () => folderWith(chats)), { name: "Laptop" });
    const about = `${folders} folders with ${chats} chats`;
    assert.ok(count <= 40, `${about}: ${count} components`);
    assert.ok(texts.join("").length <= 4000, `${about}: ${texts.join("").length} characters`);
    assert.ok(blocks.every(({ length }) => length >= 1 && length <= 10), about);
    assert.ok(items.every(({ label, components }) => label.length <= 100 && components[0].content), about);
  }
  // The newest chats stay, and they are more important than sub-agents.
  const [folder] = read([folderWith(50)]).items;
  assert.match(folder!.components[0].content, /\[49 c+…\][^]*and \d+ more in the channel list$/);
  assert.doesNotMatch(folder!.components[0].content, /🤖/);
  assert.match(read(Array.from({ length: 33 }, () => folderWith(1))).texts.at(-1)!, /and 3 more/);
});
