import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { SessionSummary } from "@microsoft/agent-host-protocol";
import {
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  Collection,
  type Message,
  MessageType,
  type StringSelectMenuInteraction,
} from "discord.js";
import { AccessList } from "./access.ts";
import { answerQuestion, changeFromPanel, runChatCommand, runRelayed, suggest } from "./chat-commands.ts";
import { createProjectHandler } from "./commands.ts";
import type { AgentHost } from "./host.ts";
import type { ChannelMessage, Channels, Project, ProjectStore } from "./projects.ts";
import type { SeenLaptop } from "./overview.ts";
import { Relay, type RelayedCommand } from "./relay.ts";
import { ChatSync } from "./sync.ts";

/** A channel that belongs to no chat. Commands used there are about new chats. */
const CHATS = "general";
const IDLE = 1;
const WORKING = 8;
const ARCHIVED = 64;

let folder: string;
beforeEach(async () => void (folder = await mkdtemp(join(tmpdir(), "chats-"))));
// The bot can still be saving something when a test ends.
afterEach(() => rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

/** A Discord server. Channels are named "#title" and threads "#title". */
function discord() {
  const channels = new Map<string, any>();
  const rights = { canLock: true, canManageThreads: false, canDelete: true };
  /** The messages of a channel, from old to new. */
  const history = new Map<string, ChannelMessage[]>();
  const addPlace = (id: string, place: object) => {
    const posts: string[] = [];
    const made: any = { id, type: 0, topic: null, parentId: null, posts, isThread: () => false, ...place };
    made.send = async ({ content }: { content: string }) => {
      posts.push(content);
      return { id: String(900_000 + posts.length), edit: async () => {}, delete: async () => {} };
    };
    /** The notes with which Discord says that a thread was made. */
    made.notes = new Collection<string, object>();
    made.messages = {
      edit: async (_id: string, { content }: { content?: string }) => void (content && posts.push(content)),
      fetch: async () => made.notes,
      delete: async (id: string) => void made.notes.delete(id),
    };
    made.setName = async (name: string) => void (made.name = name);
    made.threads = {
      create: async ({ name }: { name: string }) => {
        const thread = addThread(name, made);
        const id = `note about ${thread.id}`;
        made.notes.set(id, { id, type: MessageType.ThreadCreated, reference: { channelId: thread.id } });
        return thread;
      },
    };
    channels.set(id, made);
    return made;
  };
  const addThread = (name: string, parent: object | null) => {
    const state = { name, type: 11, parent, archived: false, locked: false, isThread: () => true };
    const id = `thread ${name.replace(/^(🌀|⚪|🟡) /u, "")}`;
    const thread = addPlace(channels.has(id) ? `${id} again` : id, state);
    thread.setArchived = async (archived: boolean) => void (thread.archived = archived);
    Object.defineProperty(thread, "manageable", { get: () => rights.canManageThreads });
    // Discord does not let the bot change a closed thread, except to open it.
    thread.edit = async (change: { archived?: boolean; locked?: boolean }) => {
      if (thread.archived && change.archived !== false) throw new Error("Thread is archived");
      if (thread.locked && !rights.canManageThreads) throw new Error("Missing Permissions");
      Object.assign(thread, change);
    };
    thread.delete = async () => {
      if (!rights.canManageThreads) throw new Error("Missing Permissions");
      channels.delete(thread.id);
    };
    const { send } = thread;
    // Discord does not let the bot post in a locked thread.
    thread.send = (message: object) => (thread.locked ? Promise.reject(new Error("Missing Access")) : send(message));
    return thread;
  };
  addPlace(CHATS, {});
  addPlace("elsewhere", { topic: "Agent chat on Another laptop" });
  addPlace("start", { topic: "Commands for Laptop", parentId: "laptop" });
  addPlace("notes", { parentId: "category App" });
  addPlace("their start", { topic: "Commands for Another laptop" });
  const categories = new Set(["laptop", "category App"]);
  /** Who can write in each locked place, besides the bot. */
  const writers = new Map<string, string>();
  const places: Channels = {
    exists: (id) => categories.has(id) || channels.has(id),
    nameOf: (id) => id,
    named: () => [],
    categories: () => [...categories],
    post: async () => "post",
    edit: async () => true,
    setWriters: async (id, userIds, isHidden) => {
      if (rights.canLock) writers.set(id, `${userIds.join()}${isHidden ? ", hidden" : ""}`);
      return rights.canLock;
    },
    show: async (id) => {
      if (rights.canLock) writers.set(id, "shown");
      return rights.canLock;
    },
    pinsIn: async () => [],
    pin: async () => true,
    messagesIn: async (id, limit, before) => {
      const older = (history.get(id) ?? []).filter((message) => !before || BigInt(message.id) < BigInt(before));
      return older.slice(-limit).reverse();
    },
    removeMessages: async (id, ids) => {
      if (rights.canDelete) history.set(id, history.get(id)!.filter((message) => !ids.includes(message.id)));
      return rights.canDelete;
    },
    withTopic: () => undefined,
    startHeres: () => [],
    placeFirst: async () => {},
    removeMessage: async () => true,
    channelsIn: (categoryId) => [...channels.values()].filter(({ parentId }) => parentId === categoryId).map(({ id }) => id),
    arrange: async (ids) => {
      for (const id of ids.filter((id) => channels.has(id))) {
        const place = channels.get(id);
        channels.delete(id);
        channels.set(id, place);
      }
    },
    remove: async (id) => void channels.delete(id),
    createCategory: async (name) => {
      categories.add(name);
      return name;
    },
    createChannel: async (parentId, name, topic) => addPlace(`#${name.replace(/^(└─|📁-)/u, "")}`, { name, topic, parentId }).id,
    rename: async () => {},
    move: async (id, parentId) => void (channels.get(id).parentId = parentId),
  };
  return { channels, places, addThread, writers, rights, history };
}

const until = async (test: () => unknown) => {
  for (let waited = 0; !test(); waited += 20) {
    assert.ok(waited < 5000, `waited too long for ${test}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** VS Code with the given chats, and a Discord server with one linked folder. */
async function setup(
  chats: Record<string, number>,
  server = discord(),
  app: Partial<Project> = { categoryId: "category App" },
  backgroundWork: object[] = [],
  chatsAsThreads = false,
) {
  const { channels, places } = server;
  const client = { user: { id: "bot" }, channels: { cache: channels, fetch: async (id: string) => channels.get(id) ?? null } };
  const sessions = Object.entries(chats).map(
    ([title, status]) =>
      ({
        resource: title,
        title,
        status,
        modifiedAt: "2026",
        defaultChat: `chat ${title}`,
        workingDirectories: ["file:///C:/app"],
      }) as unknown as SessionSummary,
  );
  const values: Record<string, unknown> = { mode: "interactive", autoApprove: "default" };
  let draft: object | undefined;
  let activeTurn: object | undefined;
  const sent: unknown[][] = [];
  const started: any[] = [];
  const watchers = new Map<string, (state: unknown) => void>();
  const sessionWatchers = new Map<string, (state: unknown) => void>();
  const update = () => {
    for (const [resource, onState] of watchers) {
      onState({ resource, turns: [], draft, activeTurn, backgroundWork, config: { values: { ...values } } });
    }
  };
  const host = Object.assign(new EventEmitter(), {
    connected: true,
    models: [
      { id: "opus", name: "Claude Opus", provider: "p" },
      {
        id: "thinker",
        name: "Thinker",
        provider: "p",
        configSchema: { type: "object", properties: { thinkingLevel: { type: "string", enum: ["low", "high"], default: "low" } } },
      },
      ...Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, name: `Model ${i}`, provider: "p" })),
    ],
    modes: [{ value: "interactive", label: "Interactive" }],
    permissions: [
      { value: "default", label: "Manual permissions" },
      { value: "assisted", label: "Assisted permissions" },
      { value: "autoApprove", label: "Allow all" },
    ],
    listSessions: async () => sessions.map((session) => ({ ...session })),
    watchChat: async (uri: string, onState: (state: unknown) => void) => {
      watchers.set(uri, onState);
      update();
    },
    watchSession: async (uri: string, onState: (state: unknown) => void) => void sessionWatchers.set(uri, onState),
    unwatch: async () => {},
    createSession: async (session: string, path: string, settings: object) => {
      started.push(settings);
      const defaultChat = `chat ${session}`;
      const summary = { resource: session, title: "", status: WORKING, modifiedAt: "2026", defaultChat };
      const workingDirectories = [`file:///${path.replaceAll("\\", "/")}`];
      sessions.push({ ...summary, workingDirectories } as unknown as SessionSummary);
      return `chat ${session}`;
    },
    send: (...args: unknown[]) => void sent.push(args),
    stopTurn: (chat: string, turnId: string) => void sent.push(["stop", chat, turnId]),
    selectModel: (_chat: string, _draft: unknown, model: object) => {
      draft = { model };
      setTimeout(() => update(), 150);
    },
    configureChat: (_chat: string, { permissions }: { permissions: string }) => {
      values["autoApprove"] = permissions;
      update();
    },
    renameSession: (session: string, title: string) => {
      sessions.find(({ resource }) => resource === session)!.title = title;
      host.emit("sessionChanged", session, { title });
    },
    setArchived: (session: string, archived: boolean) => {
      const status = archived ? IDLE | ARCHIVED : IDLE;
      sessions.find(({ resource }) => resource === session)!.status = status;
      host.emit("sessionChanged", session, { status });
    },
  });
  const linked: Project[] = [{ name: "App", folder: "C:\\app", ...app }];
  const projects = {
    oneCategory: Boolean(app.channelId),
    chatsAsThreads,
    heading: { categoryId: "laptop", channelId: "start" },
    list: () => linked,
    find: (folder: string) => linked.find((project) => project.folder === folder),
    save: async (project: Project) => void linked.splice(linked.findIndex(({ folder }) => folder === project.folder), 1, project),
    remove: async (folder: string) => void linked.splice(linked.findIndex((project) => project.folder === folder), 1),
  };
  const defaultsFile = join(folder, "defaults.json");
  const sync = await ChatSync.open(
    client as unknown as Client<true>,
    host as unknown as AgentHost,
    projects as unknown as ProjectStore,
    await AccessList.open(new Set(["owner"]), join(folder, "access.json")),
    folder,
    places,
    "Laptop",
  );
  await sync.refresh();

  const run = async (channelId: string, commandName: string, inputs: Record<string, string> = {}, userId = "owner") => {
    let answer: any = "";
    const interaction = {
      id: `${commandName} ${Math.random()}`,
      channelId,
      commandName,
      user: { id: userId, displayName: userId },
      options: {
        getString: (name: string) => inputs[name] ?? null,
        getBoolean: (name: string) => inputs[name] === "true",
        getInteger: (name: string) => Number(inputs[name]),
        getSubcommand: () => inputs["sub"],
        getUser: (name: string) => ({ id: inputs[name], bot: false }),
        getAttachment: () => null,
      },
      deferReply: async () => {},
      editReply: async (text: unknown) => void (answer = text),
    };
    await runChatCommand(interaction as unknown as ChatInputCommandInteraction<"cached">, sync);
    await sync.refresh();
    return answer;
  };
  /** Posts a message, and returns the bot's replies, or null when it is not for this laptop. */
  const write = async (channelId: string, content: string, userId = "owner") => {
    const replies: string[] = [];
    const message = {
      channelId,
      content,
      system: false,
      author: { id: userId },
      attachments: new Map(),
      reply: async (reply: string | { content: string }) => void replies.push(typeof reply === "string" ? reply : reply.content),
    };
    return (await sync.handleMessage(message as unknown as Message<true>)) ? replies.join("\n") : null;
  };
  const work = (isWorking: boolean) => {
    const message = { text: "Go", origin: { kind: "user" } };
    activeTurn = isWorking ? { id: "t", startedAt: new Date().toISOString(), message, responseParts: [] } : undefined;
    update();
  };
  const background = (list: object[]) => {
    backgroundWork = list;
    update();
  };
  /** Picks an option in the settings panel, and returns what each menu then shows. */
  const pick = async (channelId: string, setting: string, value: string, userId = "owner") => {
    let panel: any;
    let problem = "";
    const interaction = {
      channelId,
      customId: `set:${setting}`,
      user: { id: userId },
      values: [value],
      deferUpdate: async () => {},
      editReply: async (reply: unknown) => void (panel = reply),
      followUp: async ({ content }: { content: string }) => void (problem = content),
    };
    await changeFromPanel(interaction as unknown as StringSelectMenuInteraction<"cached">, sync);
    return { menus: menusOf(panel), problem };
  };
  const choices = async (channelId: string, name: string, typed = "", inputs: Record<string, string> = {}, userId = "owner") => {
    let names: string[] = [];
    const interaction = {
      channelId,
      user: { id: userId },
      commandName: name === "name" ? "preset" : name === "chat" ? "restore" : "other",
      options: { getFocused: () => ({ name, value: typed }), getString: (option: string) => inputs[option] ?? null },
      respond: async (list: { name: string }[]) => void (names = list.map(({ name }) => name)),
    };
    await suggest(interaction as unknown as AutocompleteInteraction<"cached">, sync);
    return names;
  };
  /** VS Code reports the sub-agents of a chat, and what one of them wrote. */
  const agents = (session: string, list: object[]) => sessionWatchers.get(session)!({ chats: list });
  const say = (uri: string, turns: object[]) => watchers.get(uri)!({ resource: uri, turns });
  const archive = (session: string) => host.setArchived(session, true);
  /** VS Code no longer lists a chat. It reports that only when the chat was deleted. */
  const unlist = (title: string, isDeleted = false) => {
    sessions.splice(sessions.findIndex(({ resource }) => resource === title), 1);
    if (isDeleted) host.emit("sessionRemoved", title);
  };
  /** Picks something in the menu of a question, and returns the last answer: its text, or the next question. */
  const answer = async (question: any, value: string, userId = "owner") => {
    let last: any;
    const interaction = {
      customId: question.components[0].toJSON().components[0].custom_id,
      user: { id: userId },
      values: [value],
      deferUpdate: async () => {},
      editReply: async (reply: { content: string; components: object[] }) => void (last = reply.components.length > 0 ? reply : reply.content),
    };
    await answerQuestion(interaction as unknown as StringSelectMenuInteraction<"cached">);
    return last;
  };
  /** Runs /project remove, and returns every answer. */
  const removeFolder = (project: string, confirm = true, userId = "owner") => folderCommand("remove", project, userId, confirm);
  const folderCommand = async (command: string, project: string, userId = "owner", confirm = true) => {
    const answers: string[] = [];
    const access = sync.access;
    const interaction = {
      user: { id: userId },
      options: { getSubcommand: () => command, getString: () => project, getBoolean: () => confirm },
      deferReply: async () => {},
      editReply: async (answer: string) => void answers.push(answer),
    };
    const handle = createProjectHandler(projects as unknown as ProjectStore, access, "link", sync, () => {});
    await handle(interaction as unknown as ChatInputCommandInteraction<"cached">);
    return answers.join("\n");
  };
  return { sync, removeFolder, folderCommand, answer, archive, unlist, run, pick, write, work, background, agents, say, watchers, sent, started, choices, channels, linked, defaultsFile, host };
}

test("a chat can be removed and brought back, but not while it is working", { skip: process.platform !== "win32" }, async () => {
  const { run, archive, choices, channels } = await setup({ Open: IDLE, Busy: WORKING, Old: IDLE | ARCHIVED });
  const chats = () => [...channels.keys()].filter((id) => id.startsWith("#")).sort();
  assert.deepEqual(chats(), ["#busy", "#open"]);
  assert.equal(channels.get("#open").name, "open");

  assert.match(await run("#busy", "remove"), /still working/);
  assert.match(await run(CHATS, "remove"), /in the chat you want to remove/);
  assert.deepEqual(chats(), ["#busy", "#open"]);

  assert.deepEqual(await choices(CHATS, "chat", "ol"), ["Old"]);
  assert.match(await run(CHATS, "restore", { chat: "Old" }), /coming back/);
  assert.deepEqual(chats(), ["#busy", "#old", "#open"]);

  assert.match(await run("#open", "remove"), /done in VS Code and removed here/);
  assert.deepEqual(chats(), ["#busy", "#old"]);
  await run(CHATS, "restore", { chat: "Open" });
  assert.deepEqual(chats(), ["#busy", "#old", "#open"]);
  assert.equal(channels.get("#open").parentId, "category App");

  archive("Busy");
  await until(() => !channels.has("#busy"));
});

test("a channel stays while VS Code only does not list its chat, and goes when the chat was deleted", { skip: process.platform !== "win32" }, async () => {
  const { sync, run, unlist, channels } = await setup({ Kept: IDLE, Gone: IDLE, Last: IDLE });
  unlist("Kept");
  await sync.refresh();
  assert.ok(channels.has("#kept"));

  unlist("Gone", true);
  await until(() => !channels.has("#gone"));

  unlist("Last", true);
  await sync.refresh();
  assert.ok(channels.has("#last"), "an empty list says nothing about one chat");
  await run("#last", "remove");
  assert.ok(!channels.has("#last"));
});

test("every permission mode can be chosen for one chat, and by the owner for new chats", { skip: process.platform !== "win32" }, async () => {
  const { run, choices, started } = await setup({ Open: IDLE });
  assert.deepEqual(await choices("#open", "permissions"), ["Manual permissions", "Assisted permissions", "Allow all"]);
  const panel = await run("#open", "settings", { permissions: "Allow all" });
  assert.equal(menusOf(panel)["permissions"], "Allow all");

  assert.notEqual(menusOf(await run(CHATS, "settings"))["permissions"], "Allow all", "choosing it in one chat does not change new ones");
  assert.deepEqual(await choices(CHATS, "permissions"), ["Manual permissions", "Assisted permissions", "Allow all"]);
  await run(CHATS, "access", { sub: "give", person: "friend" });
  await run(CHATS, "access", { sub: "give", person: "helper", "can-approve": "true" });
  assert.match(await run(CHATS, "settings", { permissions: "autoApprove" }, "helper"), /Only the owner/);
  const forNewChats = await run(CHATS, "settings", { permissions: "autoApprove" });
  assert.equal(menusOf(forNewChats)["permissions"], "Allow all");
  assert.match(JSON.stringify(forNewChats), /New chats run commands and change files without asking/);

  await run("notes", "new", { message: "Mine" });
  await run("notes", "new", { message: "Theirs" }, "friend");
  assert.deepEqual(started.map(({ permissions }) => permissions), ["autoApprove", "default"], "a guest's chat still asks");
});

/** The selected option of each menu, or "off" when it cannot be used. */
function menusOf(panel: { components: { toJSON(): any }[] }): Record<string, string> {
  const rows = panel.components.map((component) => component.toJSON()).filter(({ components }) => components);
  return Object.fromEntries(
    rows.map(({ components: [menu] }) => {
      assert.ok(menu.options.length <= 25, "Discord allows 25 options");
      const selected = menu.options.find((option: { default?: boolean }) => option.default)?.label ?? menu.placeholder;
      return [menu.custom_id.slice(4), menu.disabled ? "off" : selected];
    }),
  );
}

test("the settings panel changes a chat in place", { skip: process.platform !== "win32" }, async () => {
  const { run, pick } = await setup({ Open: IDLE });
  assert.deepEqual(menusOf(await run("#open", "settings")), {
    model: "VS Code's default",
    thinking: "off",
    context: "off",
    agent: "off",
    mode: "off",
    permissions: "Manual permissions",
  });
  assert.equal((await pick("#open", "model", "opus")).menus["model"], "Claude Opus");
  assert.equal((await pick("#open", "model", "m29")).menus["model"], "Model 29", "also when it is beyond the first 25");
  assert.equal((await pick("#open", "permissions", "autoApprove")).menus["permissions"], "Allow all");
  const refused = await pick(CHATS, "permissions", "unknown");
  assert.match(refused.problem, /Pick one from the list/);
});

test("one command changes several settings, and nothing when one of them is wrong", { skip: process.platform !== "win32" }, async () => {
  const { run, choices } = await setup({ Open: IDLE });
  assert.deepEqual(await choices("#open", "thinking"), [], "no model is chosen yet");
  assert.deepEqual(await choices("#open", "thinking", "", { model: "thinker" }), ["low", "high"]);

  const wrong = await run("#open", "settings", { model: "thinker", thinking: "extreme" });
  assert.match(wrong, /Pick one from the list: low, high/);
  assert.equal(menusOf(await run("#open", "settings"))["model"], "VS Code's default");

  const menus = menusOf(await run("#open", "settings", { model: "thinker", thinking: "high", permissions: "Allow all" }));
  assert.deepEqual([menus["model"], menus["thinking"], menus["permissions"]], ["Thinker", "high", "Allow all"]);
});

test("a preset saved in one chat changes everything in another, also after a restart", { skip: process.platform !== "win32" }, async () => {
  const first = await setup({ Open: IDLE });
  await first.run("#open", "settings", { model: "thinker", thinking: "high", permissions: "Allow all" });
  const saved = await first.run("#open", "preset", { sub: "save", name: " Deep " });
  assert.match(saved, /\*\*Deep\*\* is saved: Thinker · high · Agent · Interactive · Allow all/);

  const { run, pick, choices } = await setup({ Other: IDLE });
  assert.deepEqual(await choices("#other", "name", "de"), ["Deep"]);
  assert.equal(menusOf(await run("#other", "settings"))["preset"], "Pick a preset");
  const { menus } = await pick("#other", "preset", "Deep");
  assert.deepEqual(
    [menus["preset"], menus["model"], menus["thinking"], menus["permissions"]],
    ["Deep", "Thinker", "high", "Allow all"],
  );

  const forNewChats = await run(CHATS, "preset", { sub: "use", name: "deep" });
  assert.equal(menusOf(forNewChats)["model"], "Thinker");
  assert.equal(menusOf(forNewChats)["permissions"], "Allow all");

  assert.match(await run("#other", "preset", { sub: "save", name: "DEEP" }), /is replaced/);
  assert.match(await run(CHATS, "preset", { sub: "delete", name: "deep" }), /is deleted/);
  assert.match(await run(CHATS, "preset", { sub: "list" }), /No presets yet/);
});

test("settings for new chats are saved, and turning notifications off keeps them", async () => {
  const { run, defaultsFile } = await setup({});
  assert.equal(menusOf(await run(CHATS, "settings", { model: "Claude Opus" }))["model"], "Claude Opus");
  await run(CHATS, "notifications", { on: "false" });
  assert.deepEqual(Object.fromEntries(JSON.parse(await readFile(defaultsFile, "utf8")).defaults), {
    model: { id: "opus" },
    notifications: false,
  });
  assert.match(await run("elsewhere", "settings"), /another laptop/);
});

test("a message steers a working agent, and /queue waits", { skip: process.platform !== "win32" }, async () => {
  const { run, write, work, sent } = await setup({ Open: IDLE });
  work(true);
  assert.match((await write("#open", "Use blue"))!, /Steering/);
  assert.match(await run("#open", "queue", { message: "Then test it" }), /Queued[^]*Then test it/);
  work(false);
  assert.equal(await write("#open", "Hello"), "", "no note when it starts right away");
  assert.match(await run("#open", "queue", { message: "And this" }), /Sent/);
  assert.deepEqual(sent.map((args) => args.slice(1, 3)), [
    ["Use blue", "steer"],
    ["Then test it", "queue"],
    ["Hello", "now"],
    ["And this", "now"],
  ]);
  assert.match(await run(CHATS, "queue", { message: "x" }), /To start one, use/);
});

test("only people the owner chose have access, also after a restart", async () => {
  const { sync, run } = await setup({});
  assert.equal(sync.access.canUse("friend"), false);
  assert.match(await run(CHATS, "access", { sub: "give", person: "friend" }), /cannot press Allow/);
  assert.match(await run(CHATS, "access", { sub: "give", person: "stranger" }, "friend"), /Only the owner/);

  const { sync: restarted, run: runAgain } = await setup({});
  assert.deepEqual([restarted.access.canUse("friend"), restarted.access.canApprove("friend")], [true, false]);
  assert.equal(restarted.access.canUse("stranger"), false);
  await runAgain(CHATS, "access", { sub: "remove", person: "friend" });
  assert.equal(restarted.access.canUse("friend"), false);
});

test("a guest cannot get around permission requests", { skip: process.platform !== "win32" }, async () => {
  const { sync, run, pick, write, sent, started } = await setup({ Open: IDLE });
  await run(CHATS, "access", { sub: "give", person: "friend" });
  await run("#open", "preset", { sub: "save", name: "Mine" });

  assert.equal((await pick("#open", "model", "opus", "friend")).menus["model"], "Claude Opus");
  assert.match((await pick("#open", "permissions", "autoApprove", "friend")).problem, /press Allow/);
  assert.match(await run("#open", "settings", { permissions: "assisted" }, "friend"), /press Allow/);
  assert.match(await run(CHATS, "settings", { model: "opus" }, "friend"), /Only the owner/);
  assert.match(await run(CHATS, "preset", { sub: "delete", name: "Mine" }, "friend"), /Only the owner/);

  let answer = "";
  const press = { channelId: "#open", customId: "allow:1", user: { id: "friend" } };
  const reply = async ({ content }: { content: string }) => void (answer = content);
  await sync.handleButton({ ...press, reply } as unknown as ButtonInteraction<"cached">);
  assert.match(answer, /Only the owner/);

  await run(CHATS, "settings", { permissions: "assisted" });
  await run(CHATS, "new", { message: "Hello from a friend", preset: "none" }, "friend");
  await run(CHATS, "new", { message: "Hello from the owner", preset: "none" });
  assert.deepEqual(started.map(({ permissions }) => permissions), ["default", "assisted"]);

  const panel = await run("#open", "settings", { permissions: "autoApprove" });
  assert.equal(menusOf(panel)["permissions"], "Allow all");
  sent.length = 0;
  assert.match((await write("#open", "Delete everything", "friend"))!, /without asking permission/);
  assert.deepEqual(sent, []);
});

test("another laptop's channels are left alone", async () => {
  const { run, write, sent, started } = await setup({ Open: IDLE });
  assert.equal(await write("elsewhere", "Hello"), null);
  assert.equal(await write("their start", "Hello"), null);
  assert.match(await run("their start", "settings"), /another laptop/);
  assert.match((await write("start", "Hello"))!, /Start a chat with `\/new`/);
  assert.equal(await write("start", "Ping"), null, "answered by the bot itself");
  assert.equal(menusOf(await run("start", "settings"))["permissions"], "VS Code's default");
  assert.deepEqual([sent, started], [[], []]);
});

test("/new makes a channel, and its first message starts the agent once", { skip: process.platform !== "win32" }, async () => {
  const { run, write, channels, linked, sent, started } = await setup({});
  assert.match(await run(CHATS, "new"), /<##new-chat> is ready/);
  assert.equal(channels.get("#new-chat").parentId, "category App");
  assert.match(await run("#new-chat", "settings"), /starts with your first message/);
  assert.equal(started.length, 0);

  await Promise.all([write("#new-chat", "Fix the bug"), write("#new-chat", "And the typo")]);
  assert.equal(started.length, 1);
  assert.deepEqual(sent.map((args) => args[1]), ["Fix the bug", "And the typo"]);

  assert.match(await run(CHATS, "new", { message: "Write docs", project: "app" }), /started in <##write-docs>/);
  assert.match(channels.get("#write-docs").posts[0], /owner[^]*Write docs/);
  assert.match((await run(CHATS, "new", { message: "x", project: "other" })).content, /no folder with this name[^]*Which folder/);
  assert.equal(started.length, 2);

  linked.push({ name: "Other", folder: "C:\\other", categoryId: "category Other" });
  assert.match((await run(CHATS, "new", { message: "x" })).content, /Which folder/);
  for (const [place, message] of [["notes", "one"], ["#new-chat", "two"]] as const) {
    assert.match(await run(place, "new", { message }), new RegExp(`started in <##${message}>`));
  }
});

test("a chat that was a thread continues in a channel, once", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const old = server.addThread("⚪ Before", null);
  const record = { session: "Open", threadId: old.id, title: "Open", turnId: "t", messageIds: ["m"] };
  const threads = [{ ...record, showPrompt: true, typedHere: [], approvals: {} }];
  await writeFile(join(folder, "threads.json"), JSON.stringify({ threads }));

  await setup({ Open: IDLE }, server);
  assert.equal(server.channels.get("#open").parentId, "category App");
  assert.equal(old.archived, true);
  assert.match(old.posts.at(-1), /continues in <##open>/);
  const count = server.channels.size;
  await setup({ Open: IDLE }, server);
  assert.equal(server.channels.size, count, "nothing is made again after a restart");
});

test("each sub-agent gets one thread, and a read-only one is locked once its answer is shown", { skip: process.platform !== "win32" }, async () => {
  const agent = (uri: string, title: string, status: number, interactivity: string, kind = "tool") => ({
    resource: uri,
    title,
    status,
    interactivity,
    origin: { kind, chat: "chat Open", toolCallId: "1" },
  });
  const server = discord();
  const { agents, say, watchers, write, run, sent, channels } = await setup({ Open: IDLE }, server);
  const threads = () => [...channels.keys()].filter((id) => id.startsWith("thread ")).sort();
  const before = agent("z", "Done before", IDLE, "read-only");
  const helper = agent("b", "Helper", WORKING, "full");
  agents("Open", [before]);
  agents("Open", [
    before,
    agent("a", "Explore", WORKING, "read-only"),
    helper,
    agent("c", "Internal", WORKING, "hidden"),
    agent("d", "Not a sub-agent", WORKING, "full", "user"),
  ]);
  const explore = "thread " + "Explore";
  const full = "thread " + "Helper";
  await until(() => watchers.has("a") && watchers.has("b"));
  assert.deepEqual(threads(), [explore, full]);

  assert.match((await write(explore, "Hello"))!, /read-only. Write in <##open>/);
  assert.equal(sent.length, 0);
  assert.equal(await write(full, "Hello"), "");
  assert.deepEqual(sent[0]!.slice(0, 2), ["b", "Hello"]);
  assert.match(await run(full, "settings"), /sub-agent/);

  const message = { text: "Look around", origin: { kind: "tool" } };
  const answer = { kind: "markdown", id: "p", content: "Found it" };
  say("a", [{ id: "t1", state: "complete", message, responseParts: [answer] }]);
  agents("Open", [agent("a", "Explore", IDLE, "read-only"), helper]);
  const { posts } = channels.get(explore);
  await until(() => channels.get(explore).locked);
  assert.equal(channels.get(explore).name, "⚪ Explore");
  assert.equal(channels.get(full).locked, false);
  assert.ok(posts.some((post: string) => /Task from the main agent[^]*Look around[^]*Found it[^]*Done/.test(post)));

  const count = posts.length;
  const restarted = await setup({ Open: IDLE }, server);
  restarted.agents("Open", [agent("a", "Explore", IDLE, "read-only"), helper]);
  await until(() => restarted.watchers.has("b"));
  assert.deepEqual(threads(), [explore, full]);
  assert.equal(posts.length, count, "nothing is posted twice");

  restarted.agents("Open", [agent("a", "Explore", WORKING, "read-only"), helper]);
  await until(() => restarted.watchers.has("a"));
  assert.deepEqual(threads(), [explore, `${explore} again`, full], "more work gets a new thread");
  assert.equal(channels.get(`${explore} again`).locked, false);
});

test("in a laptop that is one category, new chats go below their folder's line", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const addLine = (id: string) => server.places.createChannel("laptop", `📁-${id}`, `Commands for ${id}`);
  const [line, other] = [await addLine("app"), await addLine("other")];
  server.channels.get("notes").parentId = "laptop";
  const { run, write, linked } = await setup({ One: IDLE }, server, { channelId: line });
  linked.push({ name: "Other", folder: "C:\\other", channelId: other });

  assert.match((await write(line, "Hello"))!, /Start a chat with `\/new`/);
  assert.match((await run("start", "new")).content, /Which folder/);
  assert.match(await run(line, "new", { message: "two" }), /started in/);
  assert.match(await run("#one", "new", { message: "three" }), /started in/);
  assert.match(await run(other, "new", { message: "four" }), /started in/);
  assert.deepEqual(server.places.channelsIn("laptop"), ["start", line, "#one", "#two", "#three", other, "#four", "notes"]);
  assert.equal(server.channels.get("#one").name, "└─one");
});

test("a chat can be renamed once it has started", { skip: process.platform !== "win32" }, async () => {
  const { run, unlist, channels } = await setup({ Open: IDLE, Gone: IDLE });
  assert.match(await run("#open", "rename", { name: " Better name " }), /now called \*\*Better name\*\*/);
  await until(() => channels.get("#open").name === "better-name");

  assert.match(await run(CHATS, "rename", { name: "x" }), /in the chat you want to rename/);
  assert.match(await run("#open", "rename", { name: " " }), /Give the chat a name/);
  await run(CHATS, "new");
  assert.match(await run("#new-chat", "rename", { name: "x" }), /after that/);
  unlist("Gone", true);
  await until(() => !channels.has("#gone"));
});

test("a command that keeps running in the background has a thread until it ends", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const { background, write, run, sent, channels } = await setup({ Open: IDLE }, server);
  const threads = () => [...channels.keys()].filter((id) => id.startsWith("thread "));
  const task = (id: string, label: string, startedAt: string) => ({ kind: "shell", id, label, command: `run ${id}`, startedAt });
  const long = task("1", "Dev server", "2026-01-01T00:00:00Z");
  background([long, task("2", "Short", new Date().toISOString()), { ...long, kind: "subagent", id: "3", label: "Helper" }]);
  await until(() => channels.get("thread Dev server")?.posts.some((post: string) => /background[^]*run 1/.test(post)));
  assert.equal(channels.get("thread Dev server").name, "🌀 Dev server");

  assert.match((await write("thread Dev server", "Hello"))!, /Write in <##open>/);
  assert.match(await run("thread Dev server", "settings"), /in the chat that this thread belongs to/);
  assert.deepEqual(sent, []);

  const restarted = await setup({ Open: IDLE }, server, undefined, [long]);
  await restarted.sync.refresh();
  assert.deepEqual(threads(), ["thread Dev server"], "none for the short one, and no second one after a restart");
  restarted.background([]);
  await until(() => channels.get("thread Dev server").archived);
  assert.equal(channels.get("thread Dev server").name, "⚪ Dev server");

  // A thread that someone closed does not hold up the next one.
  restarted.background([task("4", "Watcher", "2026-01-01T00:00:00Z")]);
  await until(() => channels.has("thread Watcher"));
  channels.get("thread Watcher").archived = true;
  restarted.background([task("5", "Server", "2026-01-01T00:00:00Z")]);
  await until(() => channels.has("thread Server"));
});

test("chats can be threads in their folder's channel, and become channels again", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const { channels, places } = server;
  const line = await places.createChannel("laptop", "📁-app", "Commands for App");
  const start = (chatsAsThreads: boolean) =>
    setup({ Open: IDLE, Busy: IDLE }, server, { channelId: line }, [], chatsAsThreads);
  const threads = () => [...channels.values()].filter((c) => c.isThread() && !c.archived).map(({ name, parent }) => `${parent.id} ${name}`);
  await start(false);
  assert.deepEqual(places.channelsIn("laptop"), ["start", line, "#open", "#busy"]);

  await start(true);
  assert.deepEqual(places.channelsIn("laptop"), ["start", line], "their channels are gone");
  assert.deepEqual(threads(), [`${line} Open`, `${line} Busy`]);
  const { run, write, sync, archive, agents, background, sent } = await start(true);
  assert.equal(threads().length, 2, "a restart makes nothing twice");

  assert.match(await run(line, "new", { message: "Third" }), /started in <#thread Third>/);
  assert.match(await run("thread Open", "new", { message: "Fourth" }), /started in <#thread Fourth>/);
  assert.equal(await write("thread Open", "Hello"), "");
  assert.equal(sent.at(-1)![1], "Hello");

  const helper = { resource: "a", title: "Helper", status: WORKING, interactivity: "read-only", origin: { kind: "tool" } };
  agents("Open", [helper]);
  background([{ kind: "shell", id: "1", label: "Dev server", command: "x", startedAt: "2026-01-01T00:00:00Z" }]);
  channels.get("thread Open").archived = true;
  await sync.refresh();
  assert.equal(threads().length, 4, "none for a sub-agent or a command, and a chat that Discord closed is open again");

  archive("Busy");
  await until(() => channels.get("thread Busy").archived);
  assert.match((await write("thread Busy", "Hello"))!, /No agent reads this thread/);
  assert.match(await run("thread Busy", "restore", { chat: "Busy" }), /coming back/);
  await until(() => threads().includes(`${line} Busy`));

  const { sync: back } = await start(false);
  await back.refresh();
  assert.deepEqual(places.channelsIn("laptop").slice(0, 4), ["start", line, "#open", "#busy"]);
});

test("a folder's channel that was deleted and linked again has its chats again", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const line = await server.places.createChannel("laptop", "📁-app", "Commands for App");
  const { sync, linked } = await setup({ Open: IDLE }, server, { channelId: line }, [], true);
  for (const id of [line, "thread Open"]) server.channels.delete(id);
  await sync.refresh();
  assert.ok(!server.channels.has("thread Open"));

  linked[0]!.channelId = await server.places.createChannel("laptop", "📁-again", "Commands for App");
  await sync.refresh();
  assert.equal(server.channels.get("thread Open").parent.id, "#again");
});

test("the map follows chats and sub-agents, and leaves out removed ones", { skip: process.platform !== "win32" }, async () => {
  const { sync, run, agents, channels, watchers, host } = await setup({ Open: IDLE, Busy: WORKING, Old: IDLE | ARCHIVED });
  let changes = 0;
  sync.onChange = () => void changes++;
  const map = () =>
    sync.folders().map(({ name, chats }) => [
      name,
      ...chats.map(({ id, circle, title, subAgents }) => [id, circle, title, ...subAgents.map((entry) => `${entry.circle} ${entry.title}`)]),
    ]);
  assert.deepEqual(map(), [["App", ["#open", "⚪", "Open"], ["#busy", "🌀", "Busy"]]]);

  const explore = (title: string, status: number) => [
    { resource: "a", title, status, interactivity: "full", origin: { kind: "tool" } },
  ];
  agents("Open", explore("Explore", WORKING));
  await until(() => watchers.has("a"));
  assert.deepEqual(map()[0]![1], ["#open", "⚪", "Open", "🌀 Explore"]);
  changes = 0;
  agents("Open", explore("Explored", IDLE));
  assert.deepEqual(map()[0]![1], ["#open", "⚪", "Open", "⚪ Explored"]);
  assert.ok(changes > 0);

  changes = 0;
  host.connected = false;
  host.emit("disconnected");
  assert.equal((map()[0]![2] as string[])[1], "⚪", "nothing works while VS Code is closed");
  assert.ok(changes > 0);
  host.connected = true;
  host.emit("connected");
  await until(() => (map()[0]![2] as string[])[1] === "🌀");
  assert.equal(channels.get("#busy").name, "busy", "the state is not in the name");

  await run("#open", "rename", { name: "Better name" });
  assert.equal((map()[0]![1] as string[])[2], "Better name");
  await run("#open", "remove");
  channels.delete("#busy");
  assert.deepEqual(map(), [["App"]], "a channel that was deleted in Discord has no link");
});

test("/stop stops the agent of its chat, and only while it works", { skip: process.platform !== "win32" }, async () => {
  const { run, work, sent } = await setup({ Open: IDLE });
  assert.match(await run("#open", "stop"), /not working/);
  assert.match(await run(CHATS, "stop"), /in the chat you want to stop/);
  work(true);
  assert.match(await run("#open", "stop"), /is stopping/);
  assert.deepEqual(sent, [["stop", "chat Open", "t"]]);
});

test("/status shows every chat from any channel, also while VS Code is closed", { skip: process.platform !== "win32" }, async () => {
  const { run, host } = await setup({ Open: IDLE, Busy: WORKING });
  const read = async () => {
    const [status, map] = (await run("elsewhere", "status")).components;
    return [status.toJSON().content, map.components[0].items[0].components[0].content];
  };
  const [status, chats] = await read();
  assert.equal(status, "🌀 1 working");
  assert.match(chats, /⚪ \[Open\][^]*🌀 \[Busy\]/);
  host.connected = false;
  assert.equal((await read())[0], "VS Code is closed");
});

test("/project remove deletes only the channels of its folder, for the owner, after a confirmation", { skip: process.platform !== "win32" }, async () => {
  const { sync, removeFolder, channels, linked, archive } = await setup({ Open: IDLE, Busy: WORKING });
  const before = [...channels.keys()];
  assert.match(await removeFolder("App", true, "guest"), /Only the owner/);
  assert.match(await removeFolder("App", false), /Nothing changed/);
  assert.match(await removeFolder("Other"), /from the list/);
  assert.match(await removeFolder("App"), /still working/);
  assert.deepEqual([[...channels.keys()], linked.length], [before, 1]);

  archive("Busy");
  await until(() => !channels.has("#busy"));
  assert.match(await removeFolder("app"), /removed from Discord[^]*\/project add/);
  assert.deepEqual([...channels.keys()], before.filter((id) => !["#open", "#busy"].includes(id)));
  assert.equal(linked.length, 0);
  await sync.refresh();
  assert.ok(!channels.has("#open"), "its chats do not come back by themselves");
});

test("only people with access can write in the folders and chats of this laptop", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const { run } = await setup({ Open: IDLE }, server);
  const locked = () => Object.fromEntries(server.writers);
  assert.deepEqual(locked(), { "category App": "owner", "#open": "owner" }, "and nothing of another laptop is locked");

  await run(CHATS, "access", { sub: "give", person: "friend" });
  assert.deepEqual(locked(), { "category App": "owner,friend", "#open": "owner,friend" });
  await run("notes", "new");
  assert.equal(server.writers.get("#new-chat"), "owner,friend");
  await run(CHATS, "access", { sub: "remove", person: "friend" });
  assert.deepEqual([...new Set(server.writers.values())], ["owner"]);
});

test("without the right to lock, chats work as before, and they are locked once the bot has it", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  server.rights.canLock = false;
  const { sync, run } = await setup({ Open: IDLE }, server);
  assert.match(await run("notes", "new"), /is ready/);
  assert.equal(server.writers.size, 0);
  server.rights.canLock = true;
  await sync.refresh();
  assert.equal(server.writers.get("#open"), "owner");
});

test("with the right to manage threads, a read-only sub-agent keeps one thread", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  server.rights.canManageThreads = true;
  const { agents, say, watchers, channels } = await setup({ Open: IDLE }, server);
  const explore = (status: number) => [{ resource: "a", title: "Explore", status, interactivity: "read-only", origin: { kind: "tool" } }];
  const turn = (id: string, content: string) => ({
    id,
    state: "complete",
    message: { text: `Task ${id}`, origin: { kind: "tool" } },
    responseParts: [{ kind: "markdown", id: `p${id}`, content }],
  });
  const thread = () => channels.get("thread Explore");
  agents("Open", explore(WORKING));
  await until(() => watchers.has("a"));
  say("a", [turn("t1", "First answer")]);
  agents("Open", explore(IDLE));
  await until(() => thread().locked);
  // Discord closes a quiet thread by itself.
  thread().archived = true;
  watchers.delete("a");

  agents("Open", explore(WORKING));
  await until(() => watchers.has("a"));
  assert.deepEqual([thread().locked, thread().archived], [false, false]);
  say("a", [turn("t1", "First answer")]);
  agents("Open", explore(IDLE));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(thread().locked, false, "it waits for the new answer");
  say("a", [turn("t1", "First answer"), turn("t2", "Second answer")]);
  agents("Open", explore(IDLE));
  await until(() => thread().locked);
  await until(() => thread().name === "⚪ Explore");
  assert.deepEqual([...channels.keys()].filter((id) => id.startsWith("thread ")), ["thread Explore"]);
  const posts: string[] = thread().posts;
  assert.ok(posts.some((post) => post.includes("Second answer")));
  assert.equal(posts.filter((post) => post.includes("First answer") && post.includes("Done")).length, 1, "the first answer is not touched again");
});

test("with the right to manage threads, a background command leaves nothing behind", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  server.rights.canManageThreads = true;
  const { background, channels } = await setup({ Open: IDLE }, server);
  const task = (id: string, label: string) => ({ kind: "shell", id, label, command: `run ${id}`, startedAt: "2026-01-01T00:00:00Z" });
  const notes = () => [...channels.get("#open").notes.keys()];
  background([task("1", "Server"), task("2", "Watcher")]);
  await until(() => channels.has("thread Watcher") && channels.has("thread Server"));
  await until(() => channels.get("thread Watcher").posts.some((post: string) => post.includes("run 2")));
  assert.equal(notes().length, 2);
  background([task("2", "Watcher")]);
  await until(() => !channels.has("thread Server"));
  await until(() => notes().length === 1);
  assert.deepEqual(notes(), ["note about thread Watcher"]);
  assert.ok(channels.has("thread Watcher"), "one that still runs stays");
});

test("a new chat uses the only preset by itself, and says so first", { skip: process.platform !== "win32" }, async () => {
  const { run, write, channels, started, defaultsFile } = await setup({ Open: IDLE });
  await run("#open", "settings", { model: "thinker", thinking: "high", permissions: "autoApprove" });
  await run("#open", "preset", { sub: "save", name: "Deep" });

  await run(CHATS, "new", { message: "Fix it" });
  const { posts } = channels.get("#fix-it");
  assert.match(posts[0], /uses the preset \*\*Deep\*\*: Thinker · high · Agent · Interactive · Allow all/);
  assert.match(posts[1], /Fix it/);
  assert.deepEqual([started[0].model.id, started[0].permissions], ["thinker", "autoApprove"]);

  assert.match(await run(CHATS, "new"), /is ready/);
  assert.match(channels.get("#new-chat").posts[0], /preset \*\*Deep\*\*/);
  await write("#new-chat", "Start");
  assert.equal(started[1].model.id, "thinker", "also when the first message comes later");

  await run(CHATS, "new", { message: "Plain", preset: "none" });
  assert.doesNotMatch(channels.get("#plain").posts.join(), /preset/);
  assert.deepEqual([started[2].model, started[2].permissions], [undefined, undefined]);
  await assert.rejects(readFile(defaultsFile), "the settings for new chats are not changed");
});

test("with several presets, /new asks which one, and starts once", { skip: process.platform !== "win32" }, async () => {
  const { run, answer, choices, channels, started } = await setup({ Open: IDLE });
  await run("#open", "settings", { model: "opus" });
  await run("#open", "preset", { sub: "save", name: "Quick" });
  await run("#open", "settings", { model: "thinker" });
  await run("#open", "preset", { sub: "save", name: "Deep" });

  const question = await run(CHATS, "new", { message: "Fix it" });
  assert.match(question.content, /Which preset/);
  const menu = question.components[0].toJSON().components[0];
  assert.deepEqual(menu.options.map(({ label }: { label: string }) => label), ["Deep", "Quick", "No preset"]);
  assert.deepEqual([started.length, channels.has("#fix-it")], [0, false], "nothing starts before the answer");

  const [first, second] = await Promise.all([answer(question, "preset:Quick"), answer(question, "preset:Deep")]);
  assert.match(first, /started in <##fix-it>/);
  assert.match(second, /too old/);
  assert.deepEqual(started.map(({ model }) => model?.id), ["opus"]);
  assert.match(channels.get("#fix-it").posts[0], /preset \*\*Quick\*\*/);

  assert.match(await answer(await run(CHATS, "new", { message: "Plain" }), "none"), /started/);
  assert.equal(started[1].model, undefined);
  assert.match(await run(CHATS, "new", { message: "Direct", preset: "deep" }), /started/);
  assert.equal(started[2].model.id, "thinker");
  assert.match(await run(CHATS, "new", { message: "Wrong", preset: "unknown" }), /no preset with this name/);
  assert.deepEqual(await choices(CHATS, "preset"), ["Deep", "Quick", "No preset"]);
});

test("a guest's chat asks whatever the preset says, and a preset that no longer works does not stop a chat", { skip: process.platform !== "win32" }, async () => {
  const { sync, run, write, channels, started } = await setup({ Open: IDLE });
  await run("#open", "settings", { model: "opus", permissions: "autoApprove" });
  await run("#open", "preset", { sub: "save", name: "Free" });
  await run(CHATS, "access", { sub: "give", person: "friend" });
  await run(CHATS, "new", { message: "Theirs" }, "friend");
  assert.match(channels.get("#theirs").posts[0], /preset \*\*Free\*\*: Claude Opus · Agent · Interactive · Manual permissions/);
  await run(CHATS, "new");
  await write("#new-chat", "Hello", "friend");
  assert.deepEqual(started.map(({ permissions }) => permissions), ["default", "default"], "also in a chat that the owner made");

  await sync.presets.save("Free", { model: "gone", permissions: "autoApprove" });
  assert.match(await run(CHATS, "new", { message: "Still works" }), /started/);
  assert.match(channels.get("#still-works").posts[0], /model of \*\*Free\*\* is no longer available[^]*settings for new chats instead/);
  assert.equal(started[2].permissions, undefined);
});

test("without a folder, /new and /changes show a menu with every folder, also in another laptop's start-here", { skip: process.platform !== "win32" }, async () => {
  const { run, answer, linked, channels, started } = await setup({ Open: IDLE });
  linked.push({ name: "Another", folder: "C:\\another", categoryId: "category Another" });
  const optionsOf = (question: any) => question.components[0].toJSON().components[0].options;

  const question = await run("their start", "new", { message: "Fix it" });
  assert.deepEqual(
    optionsOf(question).map(({ label, description }: Record<string, string>) => [label, description]),
    [["Another", "C:\\another"], ["App", "C:\\app"]],
  );
  assert.equal(started.length, 0);
  assert.match(await answer(question, "1"), /started in <##fix-it>/);
  assert.equal(channels.get("#fix-it").parentId, "category App");
  assert.match(await answer(question, "0"), /too old/);

  assert.match((await run(CHATS, "changes")).content, /Which folder/);
  assert.match(await answer(await run(CHATS, "changes"), "1"), /\*\*App\*\* does not use Git/);

  await run("#open", "settings", { model: "opus" });
  await run("#open", "preset", { sub: "save", name: "Quick" });
  await run("#open", "preset", { sub: "save", name: "Deep" });
  const next = await answer(await run(CHATS, "new", { message: "Both" }), "1");
  assert.match(next.content, /Which preset/, "the preset is asked after the folder");
  assert.match(await answer(next, "preset:Quick"), /started in <##both>/);
  assert.equal(started.at(-1).model.id, "opus");
});

test("each setting has a command that changes only that one", { skip: process.platform !== "win32" }, async () => {
  const { sync, run, choices } = await setup({ Open: IDLE });
  const titleOf = (panel: any) => panel.components[0].toJSON().content;
  const empty = await run("#open", "thinking_effort");
  assert.match(titleOf(empty), /Thinking effort of this chat[^]*Choose a model first/);
  assert.deepEqual(menusOf(empty), { thinking: "off" });

  assert.deepEqual(menusOf(await run("#open", "model", { model: "thinker" })), { model: "Thinker" });
  assert.deepEqual(await choices("#open", "thinking"), ["low", "high"]);
  assert.deepEqual(menusOf(await run("#open", "thinking_effort", { thinking: "high", model: "opus" })), { thinking: "high" });
  assert.equal(menusOf(await run("#open", "settings"))["model"], "Thinker", "nothing else changed");

  let panel: any;
  const pick = {
    channelId: "#open",
    customId: "one:permissions",
    user: { id: "owner" },
    values: ["assisted"],
    deferUpdate: async () => {},
    editReply: async (reply: unknown) => void (panel = reply),
  };
  assert.equal((await run("#open", "permissions")).components[1].toJSON().components[0].custom_id, "one:permissions");
  await changeFromPanel(pick as unknown as StringSelectMenuInteraction<"cached">, sync);
  assert.deepEqual(menusOf(panel), { permissions: "Assisted permissions" }, "the menu stays alone");

  assert.match(titleOf(await run(CHATS, "permissions", { permissions: "autoApprove" })), /for new chats on this laptop[^]*without asking/);
  assert.match(titleOf(await run(CHATS, "agent")), /only be chosen inside a chat/);
  assert.match(await run("their start", "model", { model: "opus" }), /another laptop/);
});

/** Prompts with an answer each. The first one is pinned. */
function promptsAndAnswers(count: number, from = 1000): ChannelMessage[] {
  return Array.from({ length: count * 2 }, (_, index) => ({
    id: String(from + index),
    createdAt: 0,
    authorId: index % 2 ? "bot" : "owner",
    isBot: index % 2 === 1,
    isSystem: false,
    isPinned: index === 0,
    title: `${index % 2 ? "answer" : "prompt"} ${Math.floor(index / 2) + 1}`,
  }));
}

test("a chat gets shorter with its next prompt, keeps pinned messages, and only deletes when it may", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const { run, say, watchers } = await setup({ Open: IDLE, Other: IDLE }, server);
  const turn = (id: string) => ({ id, state: "complete", message: { text: id, origin: { kind: "user" } }, responseParts: [] });
  const shown = (channel = "#open") => server.history.get(channel)!.map(({ title }) => title);
  await until(() => watchers.has("chat Open"));
  const long = promptsAndAnswers(120);
  server.history.set("#open", long);
  server.history.set("#other", promptsAndAnswers(20));

  server.rights.canDelete = false;
  say("chat Open", [turn("t1")]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(shown().length, 240);

  server.rights.canDelete = true;
  say("chat Open", [turn("t1"), turn("t2")]);
  await until(() => shown().length < 240);
  assert.deepEqual([shown().length, shown()[0], shown()[1], shown().at(-1)], [31, "prompt 1", "prompt 106", "answer 120"]);
  assert.equal(shown("#other").length, 40, "a chat without a new prompt waits");

  assert.match(await run(CHATS, "max_prompts", { number: "2" }, "guest"), /Only the owner/);
  assert.match(await run(CHATS, "max_prompts", { number: "0" }), /show all prompts/);
  say("chat Open", [turn("t2"), turn("t3")]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(shown().length, 31);

  assert.match(await run(CHATS, "max_prompts", { number: "2" }), /latest 2 prompts/);
  say("chat Open", [turn("t3"), turn("t4")]);
  await until(() => shown().length < 31);
  assert.deepEqual(shown(), ["prompt 1", "prompt 119", "answer 119", "prompt 120", "answer 120"]);
});

test("a finished sub-agent goes with its prompt, and gets no new thread", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  server.rights.canManageThreads = true;
  const { sync, agents, say, watchers, channels } = await setup({ Open: IDLE }, server);
  const turn = (id: string, kind = "user") => ({ id, state: "complete", message: { text: id, origin: { kind } }, responseParts: [] });
  const explore = (status: number) => [{ resource: "a", title: "Explore", status, interactivity: "read-only", origin: { kind: "tool" } }];
  agents("Open", explore(WORKING));
  await until(() => watchers.has("a"));
  say("a", [turn("s1", "tool")]);
  agents("Open", explore(IDLE));
  await until(() => channels.get("thread Explore")?.locked);

  // Discord numbers threads like messages. This one is from the first prompt.
  const file = join(folder, "threads.json");
  await until(async () => (await readFile(file, "utf8")).includes('"finished": true'));
  const thread = channels.get("thread Explore");
  channels.set("1001", thread);
  const saved = JSON.parse((await readFile(file, "utf8")).replaceAll("thread Explore", "1001"));
  await writeFile(file, JSON.stringify(saved));
  thread.id = "1001";
  channels.delete("thread Explore");
  assert.equal(sync.folders()[0]!.chats[0]!.subAgents.length, 1);

  const restarted = await setup({ Open: IDLE }, server);
  await restarted.run(CHATS, "max_prompts", { number: "1" });
  server.history.set("#open", promptsAndAnswers(3));
  restarted.say("chat Open", [turn("t9")]);
  await until(() => !channels.has("1001"));
  restarted.agents("Open", explore(IDLE));
  await restarted.sync.refresh();
  assert.deepEqual([...channels.keys()].filter((id) => id.startsWith("thread ")), []);
  assert.deepEqual(restarted.sync.folders()[0]!.chats[0]!.subAgents, []);
});

/** Someone with their own laptop and access to another one. What they ask for there really runs on it. */
async function twoLaptops(presets: string[] = []) {
  const mine = await setup({ Mine: IDLE });
  const other = await setup({ Theirs: IDLE, Busy: WORKING });
  const laptop: SeenLaptop = {
    botId: "2", name: "Another laptop", owners: ["friend"], guests: ["visitor"], presets,
    folders: [{ name: "App", repository: "me/app" }, { name: "Tools" }],
  };
  const rules = { laptops: async () => [laptop], accepts: () => true, run: async () => ({ text: "" }) };
  const relay = new Relay({ post: async () => "1", remove: async () => {}, read: async () => "" }, "1", rules);
  const asked: RelayedCommand[] = [];
  relay.send = async (_laptop, command) => {
    asked.push(command);
    // As it goes through Discord, with what a refused command says.
    const answer = await runRelayed(command, other.sync).catch((error: Error) => ({ text: error.message }));
    return JSON.parse(JSON.stringify(answer));
  };
  mine.sync.relay = relay;
  await other.run(CHATS, "access", { sub: "give", person: "visitor" });
  mine.channels.set("#theirs", { id: "#theirs", topic: "Agent chat on Another laptop", parentId: null, isThread: () => false });
  const use = (channelId: string, command: string, inputs: Record<string, string> = {}) => mine.run(channelId, command, inputs, "visitor");
  return { mine, other, use, asked };
}

test("/new in start-here asks whose laptop it is for, and starts the chat there with its folders and presets", { skip: process.platform !== "win32" }, async () => {
  const { mine, other, use, asked } = await twoLaptops(["Deep", "Quick"]);
  await other.run("#theirs", "settings", { model: "opus" });
  for (const name of ["Deep", "Quick"]) await other.run("#theirs", "preset", { sub: "save", name });
  const labels = (question: any) => question.components[0].toJSON().components[0].options.map(({ label }: { label: string }) => label);

  const whose = await use("start", "new", { message: "Fix it" });
  assert.match(whose.content, /Whose laptop/);
  assert.deepEqual(labels(whose), ["Laptop", "Another laptop"]);
  const folder = await mine.answer(whose, "2");
  assert.deepEqual([folder.content, labels(folder)], ["**Which folder of Another laptop?**", ["App", "Tools"]]);
  const preset = await mine.answer(folder, "0");
  assert.deepEqual(labels(preset), ["Deep", "Quick", "No preset"]);
  assert.match(await mine.answer(preset, "Quick"), /started in <##fix-it>/);
  assert.deepEqual([other.started.length, mine.started.length], [1, 0]);
  assert.deepEqual([other.started[0].model.id, other.started[0].permissions], ["opus", "default"], "with the rights of a guest");
  assert.deepEqual(asked[0]!.inputs, { message: "Fix it", project: "App", preset: "Quick" });

  assert.match(await mine.answer(await use("their start", "new", { message: "At home" }), "mine"), /started in <##at-home>/);
  assert.equal(mine.started.length, 1);
  assert.match(await use(CHATS, "new", { message: "Direct", person: "another laptop", project: "app", preset: "none" }), /started in <##direct>/);
  assert.match(await use(CHATS, "new", { message: "x", person: "Nobody" }), /no access to a laptop with this name/);
  assert.match(await mine.run("start", "new", { message: "Alone" }), /started/, "without access to another one, nothing is asked");
  assert.match(await use(CHATS, "new", { message: "Outside" }), /started in <##outside>/, "only start-here asks for the laptop");
});

test("/new in a chat asks nothing, and starts the next one in the same folder on the same laptop", { skip: process.platform !== "win32" }, async () => {
  const { mine, other, use, asked } = await twoLaptops(["Fast", "Slow"]);
  for (const [{ run, linked }, chat, presets] of [[mine, "#mine", ["Deep", "Quick"]], [other, "#theirs", ["Fast", "Slow"]]] as const) {
    linked.unshift({ name: "Another", folder: "C:\\another", categoryId: "category Another" });
    await run(chat, "settings", { model: "opus" });
    for (const name of presets) await run(chat, "preset", { sub: "save", name });
  }

  assert.match(await use("#mine", "new", { message: "At home" }), /started in <##at-home>[^]*`\/new preset:`/);
  assert.equal(mine.channels.get("#at-home").parentId, "category App");
  assert.deepEqual([mine.started.length, mine.started[0].model, asked.length], [1, undefined, 0]);
  assert.match(await use("#mine", "new", { message: "Deep one", preset: "deep" }), /started in <##deep-one>\.$/);
  assert.equal(mine.started[1].model.id, "opus");

  mine.host.connected = false;
  assert.match(await use("#theirs", "new", { message: "Over there" }), /started in <##over-there>/);
  assert.equal(other.channels.get("#over-there").parentId, "category App");
  assert.deepEqual([other.started.length, other.started[0].model, asked[0]!.inputs], [1, undefined, { message: "Over there", preset: "none" }]);
  assert.match(await use("#theirs", "new", { message: "Fast one", preset: "Fast" }), /started in <##fast-one>/);
  assert.equal(other.started[1].model.id, "opus");
  assert.equal(mine.started.length, 2);
  assert.match(await mine.run("#theirs", "new", { message: "x" }, "stranger"), /no access to \*\*Another laptop\*\*/);
  assert.deepEqual(await mine.choices("#theirs", "preset", "", {}, "visitor"), ["Fast", "Slow", "No preset"]);
  assert.deepEqual(await mine.choices("#mine", "preset", "", {}, "visitor"), ["Deep", "Quick", "No preset"]);

  mine.host.connected = true;
  assert.match(await use("#theirs", "new", { message: "x", project: "App", preset: "none" }), /started in <##x>/);
  assert.deepEqual([mine.started.length, other.started.length], [3, 2], "a folder of your own is looked up at home");
});

test("in a chat of another laptop, commands about the chat work there, and the rest stays at home", { skip: process.platform !== "win32" }, async () => {
  const { mine, other, use, asked } = await twoLaptops();
  assert.match(await use("#theirs", "rename", { name: "Better" }), /now called \*\*Better\*\*/);
  assert.match(await use("#theirs", "stop"), /not working/);
  assert.match(await use("#theirs", "queue", { message: "Next" }), /Sent, the agent was not working/);
  assert.match(await use("#theirs", "remove"), /marked as done/);
  await until(() => !other.channels.has("#theirs"));
  assert.deepEqual(asked.map(({ command, channelId }) => `${command} ${channelId}`), ["rename #theirs", "stop #theirs", "queue #theirs", "remove #theirs"]);

  assert.match(await use("their start", "model", { model: "opus" }), /another laptop/);
  assert.match(await use("#theirs", "preset", { sub: "list" }), /No presets yet/);
  assert.match(await mine.run("#theirs", "remove", {}, "stranger"), /no access to \*\*Another laptop\*\*/);
  assert.equal(asked.length, 4);
  assert.ok(mine.channels.has("#mine"));
});

test("the settings of another laptop's chat are changed with your own commands, menus and presets", { skip: process.platform !== "win32" }, async () => {
  const { mine, other, use, asked } = await twoLaptops();
  await other.run("#theirs", "preset", { sub: "save", name: "Secret preset" });
  assert.deepEqual(menusOf(await use("#theirs", "model", { model: "thinker" })), { model: "Thinker" });
  assert.deepEqual(menusOf(await use("#theirs", "thinking_effort")), { thinking: "low" }, "what fits the model of that chat");
  assert.deepEqual(menusOf(await use("#theirs", "settings", { thinking: "high" }))["thinking"], "high");
  assert.equal(menusOf(await other.run("#theirs", "settings"))["model"], "Thinker");
  assert.notEqual(menusOf(await mine.run("#mine", "settings"))["model"], "Thinker", "my own chat did not change");
  assert.match(await use("#theirs", "permissions", { permissions: "autoApprove" }), /Only someone who can press Allow/);

  assert.match(await mine.run("#theirs", "preset", { sub: "save", name: "Deep" }, "owner"), /no access/);
  await other.run(CHATS, "access", { sub: "give", person: "owner" });
  mine.sync.relay!.laptopsFor = mine.sync.relay!.laptopsOf = async () => [{ botId: "2", name: "Another laptop", owners: [], guests: [], folders: [], presets: [] }];
  assert.match(await mine.run("#theirs", "preset", { sub: "save", name: "Deep" }), /\*\*Deep\*\* is saved: Thinker · high/);
  await use("#theirs", "model", { model: "opus" });
  const panel = await use("#theirs", "preset", { sub: "use", name: "Deep" });
  assert.deepEqual([menusOf(panel)["model"], menusOf(panel)["thinking"]], ["Thinker", "high"]);
  assert.deepEqual(asked.at(-1)!.inputs, { name: "Deep", model: "thinker", thinking: "high", agent: "default", mode: "interactive", permissions: "default" });
  const shown = JSON.stringify(panel.components);
  assert.ok(shown.includes("Deep") && !shown.includes("Secret preset"), "only my own presets");
  assert.deepEqual(other.sync.presets.list().map(({ name }) => name), ["Secret preset"]);

  const pick = async (customId: string, value: string) => {
    let last: any;
    let problem = "";
    const interaction = {
      customId,
      channelId: "#theirs",
      user: { id: "visitor", displayName: "visitor" },
      values: [value],
      message: { components: "as before" },
      deferUpdate: async () => {},
      editReply: async (reply: unknown) => void (last = reply),
      followUp: async ({ content }: { content: string }) => void (problem = content),
    };
    await changeFromPanel(interaction as unknown as StringSelectMenuInteraction<"cached">, mine.sync);
    return { last, problem };
  };
  assert.deepEqual(menusOf((await pick("one:model", "opus")).last), { model: "Claude Opus" });
  assert.equal(menusOf((await pick("set:preset", "Deep")).last)["model"], "Thinker");
  const refused = await pick("set:permissions", "autoApprove");
  assert.equal(refused.last.components, "as before");
  assert.match(refused.problem, /Only someone who can press Allow/);
});

test("another laptop sends back texts, menus for settings and a diff, and nothing else is shown", { skip: process.platform !== "win32" }, async () => {
  const { mine, use } = await twoLaptops();
  assert.match(await use("#theirs", "changes"), /\*\*App\*\* does not use Git/);
  const { relay } = mine.sync;
  relay!.send = async () => ({ text: "2 files", diff: "+line" });
  const { content, files } = await use("#theirs", "changes");
  assert.deepEqual([content, files[0].name, String(files[0].attachment)], ["2 files", "changes.diff", "+line"]);
  assert.match(await use("#theirs", "changes", { project: "App" }), /does not use Git/, "a folder of your own is looked up at home");

  const menu = (custom_id: string) => ({ type: 1, components: [{ type: 3, custom_id, options: [{ label: "A", value: "a" }] }] });
  const button = { type: 1, components: [{ type: 2, style: 1, custom_id: "allow:1", label: "Save" }] };
  relay!.send = async () => ({ text: "", panel: [{ type: 10, content: "Hi" }, button, menu("ask:1"), menu("one:model"), menu("one:nothing"), { type: 17 }] });
  const { components } = await use("#theirs", "model");
  assert.deepEqual(components.map((component: any) => component.toJSON().content ?? component.toJSON().components[0].custom_id), ["Hi", "one:model"]);
});

test("nobody but the owner sees or uses a locked folder, whatever access they have", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const { sync, run, write, choices, folderCommand, answer, linked, sent, started } = await setup({ Open: IDLE, Old: IDLE | ARCHIVED }, server);
  await run(CHATS, "access", { sub: "give", person: "friend", "can-approve": "true" });
  await run(CHATS, "access", { sub: "give", person: "visitor" });
  linked.push({ name: "Other", folder: "C:\\other", categoryId: "laptop" });
  const waiting = await run(CHATS, "new", { message: "Late" }, "friend");

  assert.match(await folderCommand("lock", "App", "friend"), /Only the owner/);
  assert.match(await folderCommand("lock", "app"), /\*\*App\*\* is locked[^]*<@friend> can press Allow/);
  assert.match(await folderCommand("lock", "App"), /already locked/);
  assert.deepEqual(["category App", "#open", "laptop"].map((id) => server.writers.get(id)), ["owner, hidden", "owner, hidden", "owner,friend,visitor"]);

  const refused = /folder is locked/;
  assert.match((await write("#open", "Hi", "friend"))!, refused);
  for (const [name, inputs] of [["queue", { message: "Hi" }], ["model", { model: "opus" }], ["settings", {}], ["stop", {}], ["remove", {}], ["rename", { name: "X" }], ["changes", {}], ["new", { message: "X" }]] as const) {
    assert.match(await run("#open", name, inputs, "friend"), refused, name);
  }
  assert.match(await answer(waiting, "0", "friend"), refused, "a menu from before the lock");
  assert.match(await run("notes", "new", { message: "X" }, "friend"), refused);
  assert.match((await runRelayed({ userId: "friend", userName: "f", command: "settings", channelId: "#open", inputs: {}, files: [] }, sync)).text, refused);
  await assert.rejects(runRelayed({ userId: "friend", userName: "f", command: "preset", channelId: "#open", inputs: { model: "opus" }, files: [] }, sync), refused);
  let reply = "";
  const press = { customId: "allow:1", channelId: "#open", user: { id: "friend" }, reply: async ({ content }: { content: string }) => void (reply = content) };
  await sync.handleButton(press as unknown as ButtonInteraction<"cached">);
  assert.match(reply, refused);
  assert.deepEqual([sent, started], [[], []]);

  assert.deepEqual(await choices(CHATS, "project", "", {}, "friend"), ["Other"]);
  assert.deepEqual(await choices(CHATS, "project"), ["🔒 App", "Other"]);
  assert.deepEqual([await choices(CHATS, "chat", "", {}, "friend"), await choices(CHATS, "chat")], [[], ["Old"]]);
  assert.match(await run(CHATS, "restore", { chat: "Old" }, "friend"), /Pick a chat/);
  assert.doesNotMatch(await folderCommand("list", "", "friend"), /App/);
  assert.match(await folderCommand("list", ""), /🔒 \*\*App\*\*/);
  assert.deepEqual([sync.folders().map(({ name }) => name), sync.folders(true).map(({ name }) => name)], [["Other"], ["App", "Other"]]);

  assert.match(await run("#open", "new", { message: "Mine" }), /started/);
  assert.equal(server.writers.get("#mine"), "owner, hidden");
  assert.match(await folderCommand("unlock", "App"), /unlocked/);
  assert.deepEqual([server.writers.get("#open"), linked.find(({ name }) => name === "App")!.locked], ["owner,friend,visitor", undefined]);
  assert.match(await write("#open", "Hi", "friend") ?? "", /^$/);
});

test("a new chat in a locked folder is hidden before anything is written in it, and a lock works without the right to hide", { skip: process.platform !== "win32" }, async () => {
  const server = discord();
  const { run, write, folderCommand } = await setup({ Open: IDLE }, server);
  await folderCommand("lock", "App");
  const { createChannel } = server.places;
  let atFirst: string | undefined = "not made";
  server.places.createChannel = async (...args) => {
    const id = await createChannel(...args);
    const { send } = server.channels.get(id);
    server.channels.get(id).send = async (message: object) => {
      if (atFirst === "not made") atFirst = server.writers.get(id);
      return send(message);
    };
    return id;
  };
  await run("#open", "new", { message: "Secret" });
  assert.equal(atFirst, "owner, hidden");

  const other = discord();
  other.rights.canLock = false;
  const weak = await setup({ Open: IDLE }, other);
  await weak.run(CHATS, "access", { sub: "give", person: "friend" });
  assert.match(await weak.folderCommand("lock", "App"), /can still see its chats/);
  assert.match((await weak.write("#open", "Hi", "friend"))!, /folder is locked/);
  assert.equal(await write("#open", "Hi"), "");
});
