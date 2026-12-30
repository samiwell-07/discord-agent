import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { SetupError } from "./config.ts";
import {
  arrangeChats,
  categoryForChat,
  type Channels,
  linkProject,
  prepareLaptop,
  ProjectStore,
  saveFolder,
  unlinkProject,
  UserError,
} from "./projects.ts";

let root: string;
let app: string;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "projects-"));
  app = join(root, "My App");
  file = join(root, "data", "projects.json");
  await mkdir(app);
});

afterEach(() => rm(root, { recursive: true, force: true }));

/** A server with some categories, whose ID is their name. `shown` lists everything in Discord's order. */
function fakeDiscord(...start: string[]) {
  const names = new Map(start.map((name) => [name, name]));
  const inside = new Map<string, string[]>(start.map((name) => [name, []]));
  let order = [...start];
  let top: string[] = [];
  let made = 0;
  let arranged = 0;
  const add = (name: string) => {
    const id = `id-${++made}`;
    names.set(id, name);
    return id;
  };
  const takeOut = (id: string) => {
    order = order.filter((other) => other !== id);
    top = top.filter((other) => other !== id);
    for (const [category, list] of inside) inside.set(category, list.filter((other) => other !== id));
  };
  const put = (id: string, categoryId: string | null) => void (categoryId ? inside.get(categoryId)! : top).push(id);
  const channels: Channels = {
    exists: (id) => names.has(id),
    nameOf: (id) => names.get(id),
    named: (name) => [...names].filter(([, other]) => other === name).map(([id]) => id),
    categories: () => [...order],
    channelsIn: (id) => [...(inside.get(id) ?? [])],
    createCategory: async (name) => {
      const id = add(name);
      order.push(id);
      inside.set(id, []);
      return id;
    },
    createChannel: async (categoryId, name) => {
      const id = add(name);
      put(id, categoryId);
      return id;
    },
    post: async () => "post",
    edit: async () => true,
    setWriters: async () => true,
    pinsIn: async () => [],
    pin: async () => true,
    messagesIn: async () => [],
    removeMessages: async () => true,
    withTopic: () => undefined,
    startHeres: () => [],
    show: async () => true,
    placeFirst: async () => {},
    removeMessage: async () => true,
    rename: async (id, name) => void names.set(id, name),
    move: async (id, categoryId) => {
      takeOut(id);
      put(id, categoryId);
    },
    remove: async (id) => remove(id),
    arrange: async (ids) => {
      arranged++;
      const category = [...inside].find(([, list]) => list.includes(ids[0]!))?.[0];
      if (category) inside.set(category, ids);
      else order = ids;
    },
  };
  const remove = (id: string) => {
    takeOut(id);
    names.delete(id);
  };
  const shown = () => [
    ...top.map((id) => `# ${names.get(id)}`),
    ...order.flatMap((id) => [names.get(id), ...inside.get(id)!.map((channel) => `  ${names.get(channel)}`)]),
  ];
  return { channels, remove, shown, changes: () => [made, arranged] };
}

test("a linked folder is still linked after a restart, however its path is written", async () => {
  const { channels, shown } = fakeDiscord();
  await linkProject(await ProjectStore.open(file), channels, app);

  const reopened = await ProjectStore.open(file);
  const variants = [`"${app}"`, join(app, "..", "My App")];
  if (process.platform === "win32") variants.push(`${app.toUpperCase()}\\`);
  for (const path of variants) {
    assert.equal((await linkProject(reopened, channels, path)).alreadyLinked, true, path);
  }

  assert.deepEqual(shown(), ["📁 My App"]);
  assert.equal(reopened.list().length, 1);
});

test("a path that is not an existing folder is refused and creates nothing", async () => {
  const { channels, shown } = fakeDiscord();
  const store = await ProjectStore.open(file);
  const note = join(root, "note.txt");
  await writeFile(note, "");

  const refused = (path: string, reason: RegExp) =>
    assert.rejects(linkProject(store, channels, path), (error) => error instanceof UserError && reason.test(error.message));
  await refused(join(root, "missing"), /does not exist/);
  await refused(note, /is a file/);
  await refused("my-app", /full path/);

  assert.deepEqual(shown(), []);
  assert.deepEqual(store.list(), []);
});

test("linking again makes a category that failed or was deleted, and a restart does not", async () => {
  const { channels, shown, remove } = fakeDiscord();
  const store = await ProjectStore.open(file);
  const failing: Channels = { ...channels, createCategory: () => Promise.reject(new Error("Discord is down")) };

  await assert.rejects(linkProject(store, failing, app), /Discord is down/);
  const { project } = await linkProject(await ProjectStore.open(file), channels, app);
  remove(project.categoryId!);
  await prepareLaptop(await ProjectStore.open(file), channels, "Laptop");
  assert.deepEqual(shown(), ["# lap-start-here"]);
  assert.equal((await linkProject(await ProjectStore.open(file), channels, app)).alreadyLinked, false);
  assert.deepEqual(shown(), ["# lap-start-here", "📁 LAP · My App"]);
});

test("a folder added from the PC gets one category, also while the bot runs", async () => {
  const { channels, shown } = fakeDiscord();
  const bot = await ProjectStore.open(file);
  assert.equal(await saveFolder(await ProjectStore.open(file), app), true);
  assert.equal(await saveFolder(await ProjectStore.open(file), app), false);

  await bot.reload();
  await prepareLaptop(bot, channels, "Laptop");
  await prepareLaptop(await ProjectStore.open(file), channels, "Laptop");
  assert.deepEqual(shown(), ["# lap-start-here", "📁 LAP · My App"]);
});

test("a damaged list of projects is reported and left as it is", async () => {
  await mkdir(join(root, "data"));
  await writeFile(file, '{"projects": [');
  await assert.rejects(ProjectStore.open(file), SetupError);
  assert.equal(await readFile(file, "utf8"), '{"projects": [');
});

test("two laptops in one server each keep their folders together", async () => {
  const { channels, shown, changes } = fakeDiscord("General", "Music");
  const stores = new Map<string, ProjectStore>();
  for (const [laptopName, name] of [["Laptop", "My App"], ["Friend", "Their App"], ["Laptop", "Another"]] as const) {
    const store = stores.get(laptopName) ?? (await ProjectStore.open(join(root, laptopName, "projects.json")));
    stores.set(laptopName, store);
    await prepareLaptop(store, channels, laptopName);
    await mkdir(join(root, name), { recursive: true });
    const { project } = await linkProject(store, channels, join(root, name));
    await channels.createChannel(categoryForChat(store, channels, project), "open", "");
  }
  const laptop = ["📁 LAP · Another", "  open", "📁 LAP · My App", "  open"];
  const friend = ["📁 FRI · Their App", "  open"];
  assert.deepEqual(shown(), ["# lap-start-here", "# fri-start-here", "General", "Music", ...laptop, ...friend]);

  const before = changes();
  for (const laptopName of ["Laptop", "Friend", "Laptop"]) {
    await prepareLaptop(await ProjectStore.open(join(root, laptopName, "projects.json")), channels, laptopName);
  }
  assert.deepEqual(changes(), before, "restarts change nothing, and the laptops do not undo each other's order");
});

test("a laptop shows its letters in names from before, but not in ones that someone changed", async () => {
  const { channels, shown } = fakeDiscord("Theirs");
  const store = await ProjectStore.open(file);
  await store.saveHeading({ channelId: await channels.createChannel(null, "start-here", "") });
  const { project } = await linkProject(store, channels, app);
  const other = join(root, "Other");
  await mkdir(other);
  await channels.rename((await linkProject(store, channels, other)).project.categoryId!, "My own name");
  assert.deepEqual(shown(), ["# start-here", "Theirs", "📁 My App", "My own name"]);

  await prepareLaptop(store, channels, "Alex's laptop");
  assert.deepEqual(shown(), ["# ale-start-here", "Theirs", "📁 ALE · My App", "My own name"]);
  await prepareLaptop(await ProjectStore.open(file), channels, "Alex's laptop");
  assert.deepEqual(shown(), ["# ale-start-here", "Theirs", "📁 ALE · My App", "My own name"]);

  store.chosenLetters = "AX";
  const refusing: Channels = { ...channels, rename: async (id, name) => (id === project.categoryId ? channels.rename(id, name) : Promise.reject(new Error("rate limit"))) };
  await prepareLaptop(store, refusing, "Alex's laptop");
  assert.deepEqual(shown(), ["# ale-start-here", "Theirs", "📁 AX · My App", "My own name"], "one refused rename does not stop the others");
  await prepareLaptop(store, channels, "Alex's laptop");
  assert.equal(shown()[0], "# ax-start-here");
});

test("laptops in one server never have the same letters, and keep theirs after a restart", async () => {
  const { channels, shown } = fakeDiscord();
  const prepare = async (laptopName: string) =>
    prepareLaptop(await ProjectStore.open(join(root, laptopName, "projects.json")), channels, laptopName);
  const laptops = ["Alex's laptop", "robin-laptop", "alex_pc", "Alexa"];
  for (const laptopName of laptops) await prepare(laptopName);
  const expected = ["# ale-start-here", "# rob-start-here", "# ap-start-here", "# ale2-start-here"];
  assert.deepEqual(shown(), expected);
  for (const laptopName of laptops.toReversed()) await prepare(laptopName);
  assert.deepEqual(shown(), expected);
});

test("a laptop that had its own category above its folders loses only that category", async () => {
  const { channels, shown, changes } = fakeDiscord("General");
  const store = await ProjectStore.open(file);
  const categoryId = await channels.createCategory("💻 Laptop");
  const channelId = await channels.createChannel(categoryId, "start-here", "");
  await store.saveHeading({ categoryId, channelId, guideId: "guide", mapId: "map" });
  const { project } = await linkProject(store, channels, app);
  await channels.createChannel(categoryForChat(store, channels, project), "chat", "");

  await prepareLaptop(store, channels, "Laptop");
  assert.deepEqual(shown(), ["# lap-start-here", "General", "📁 LAP · My App", "  chat"]);
  const saved = await ProjectStore.open(file);
  assert.deepEqual(saved.heading, { channelId, guideId: "guide", mapId: "map", letters: "LAP" });

  const before = changes();
  await prepareLaptop(saved, channels, "Laptop");
  assert.deepEqual(changes(), before, "a restart changes nothing");
});

test("a removed folder loses its category only when that is empty, and can be linked again", async () => {
  const { channels, shown } = fakeDiscord();
  const store = await ProjectStore.open(file);
  const { project } = await linkProject(store, channels, app);
  await unlinkProject(store, channels, project);
  assert.deepEqual([shown(), (await ProjectStore.open(file)).list()], [[], []]);

  const again = await linkProject(store, channels, app);
  assert.equal(again.alreadyLinked, false);
  await channels.createChannel(again.project.categoryId!, "my notes", "");
  await unlinkProject(store, channels, again.project);
  assert.deepEqual(shown(), ["📁 My App", "  my notes"]);
});

test("a full folder refuses another chat", async () => {
  const { channels } = fakeDiscord();
  const store = await ProjectStore.open(file);
  const { project } = await linkProject(store, channels, app);
  const category = categoryForChat(store, channels, project);
  while (channels.channelsIn(category).length < 50) await channels.createChannel(category, "chat", "");
  assert.throws(() => categoryForChat(store, channels, project), UserError);
});

test("a laptop that is one category has its chats below their folder's line, and keeps to itself", async () => {
  const { channels, shown, changes, remove } = fakeDiscord("General");
  const friend = await ProjectStore.open(join(root, "Friend", "projects.json"));
  const open = async () => Object.assign(await ProjectStore.open(file), { oneCategory: true });
  const store = await open();
  await prepareLaptop(store, channels, "Laptop");
  await prepareLaptop(friend, channels, "Friend");
  const other = join(root, "Another");
  await mkdir(other);

  const chats: { channelId: string; folder: string }[] = [];
  for (const [path, title] of [[app, "one"], [other, "two"], [app, "three"]] as const) {
    const { project } = await linkProject(store, channels, path);
    const channelId = await channels.createChannel(categoryForChat(store, channels, project), title, "");
    chats.push({ channelId, folder: project.folder });
    await arrangeChats(store, channels, chats);
  }
  const laptop = ["💻 Laptop", "  start-here", "  📁-another", "  two", "  📁-my-app", "  one", "  three"];
  assert.deepEqual(shown(), ["# fri-start-here", "General", ...laptop]);

  const before = changes();
  const restarted = await open();
  await prepareLaptop(restarted, channels, "Laptop");
  await arrangeChats(restarted, channels, chats);
  assert.deepEqual(changes(), before, "a restart changes nothing");

  remove(restarted.find(other)!.channelId!);
  await prepareLaptop(restarted, channels, "Laptop");
  assert.ok(!shown().includes("  📁-another"), "a line deleted in Discord stays gone");
  assert.equal((await linkProject(restarted, channels, other)).alreadyLinked, false);
  assert.ok(shown().includes("  📁-another"));
});

test("a laptop can become one category and go back, without losing a chat", async () => {
  const { channels, shown, remove } = fakeDiscord();
  const store = await ProjectStore.open(file);
  await prepareLaptop(store, channels, "Laptop");
  const { project } = await linkProject(store, channels, app);
  await channels.createChannel(categoryForChat(store, channels, project), "chat", "");
  const deleted = join(root, "Deleted");
  await mkdir(deleted);
  remove((await linkProject(store, channels, deleted)).project.categoryId!);

  store.oneCategory = true;
  await prepareLaptop(store, channels, "Laptop");
  assert.deepEqual(shown(), ["💻 Laptop", "  start-here", "  📁-my-app", "  chat"]);

  store.oneCategory = false;
  await prepareLaptop(store, channels, "Laptop");
  assert.deepEqual(shown(), ["# lap-start-here", "💻 Laptop", "  chat", "📁 LAP · My App"], "the chat follows when its folder is synced");

  const [chat] = channels.channelsIn(store.heading!.categoryId!);
  await channels.move(chat!, store.find(project.folder)!.categoryId!);
  await prepareLaptop(store, channels, "New name");
  assert.deepEqual(shown(), ["# new-start-here", "📁 NEW · My App", "  chat"]);

  store.oneCategory = true;
  await prepareLaptop(store, channels, "New name");
  assert.deepEqual(shown(), ["💻 New name", "  start-here", "  📁-my-app", "  chat"]);
  await prepareLaptop(store, channels, "Newer name");
  assert.equal(shown()[0], "💻 Newer name");
});

test("chats that do not fit in the laptop's category stay where they are", async () => {
  const { channels } = fakeDiscord();
  const store = await ProjectStore.open(file);
  await prepareLaptop(store, channels, "Laptop");
  const { project } = await linkProject(store, channels, app);
  for (let i = 0; i < 50; i++) await channels.createChannel(project.categoryId!, `chat ${i}`, "");

  store.oneCategory = true;
  await prepareLaptop(store, channels, "Laptop");
  const { categoryId } = store.find(project.folder)!;
  assert.equal(channels.channelsIn(store.heading!.categoryId!).length, 50);
  assert.equal(channels.channelsIn(categoryId!).length, 2, "start-here and the line took two places");
});
