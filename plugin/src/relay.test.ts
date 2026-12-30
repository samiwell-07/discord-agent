import assert from "node:assert/strict";
import { test } from "node:test";
import type { SeenLaptop } from "./overview.ts";
import { UserError } from "./projects.ts";
import { isFromDiscord, Relay, type RelayedCommand, type RelayRules } from "./relay.ts";

const ALEX = "100";
const ROBIN = "200";
const laptop = (botId: string, name: string, owner: string, guests: string[]): SeenLaptop => ({
  botId, name, owners: [owner], guests, folders: [], presets: [],
});
const LAPTOPS = [laptop(ALEX, "Alex", "alex", ["robin"]), laptop(ROBIN, "Robin", "robin", ["alex"])];
const command = (change: Partial<RelayedCommand> = {}): RelayedCommand => ({
  userId: "alex", userName: "Alex", command: "new", channelId: "1", inputs: { message: "Hi" }, files: [], ...change,
});

/** The channel that the bots share. Each message reaches every bot. */
function channel() {
  const messages = new Map<string, { authorId: string; name: string; data: string }>();
  const bots = new Map<string, Relay>();
  let count = 0;
  const deliver = async (id: string) => {
    const { authorId, name, data } = messages.get(id)!;
    const files = [{ name, url: id, size: data.length }];
    await Promise.all([...bots.values()].map((bot) => bot.receive({ id, authorId, files })));
  };
  const add = (botId: string, rules: Partial<RelayRules> = {}, timeoutMs = 300) => {
    const relay = new Relay(
      {
        post: async (_content, name, data) => {
          const id = `${++count}`;
          messages.set(id, { authorId: botId, name, data });
          setTimeout(() => void deliver(id), 5);
          return id;
        },
        remove: async (id) => messages.delete(id),
        read: async (id) => messages.get(id)!.data,
      },
      botId,
      { accepts: () => true, run: async () => ({ text: "done" }), laptops: async () => LAPTOPS, ...rules },
      timeoutMs,
    );
    bots.set(botId, relay);
    return relay;
  };
  const forge = async (authorId: string, name: string, data: object) => {
    const id = `${++count}`;
    messages.set(id, { authorId, name, data: JSON.stringify(data) });
    await deliver(id);
  };
  return { add, forge, messages };
}

test("a command reaches only the bot it is for, and its answer comes back", async () => {
  const { add, messages } = channel();
  const done: RelayedCommand[] = [];
  const alex = add(ALEX);
  const answer = { text: "Changed", panel: [{ type: 10 }], settings: { model: "opus" }, diff: "+line" };
  add(ROBIN, { run: async (request) => (done.push(request), answer) });
  add("300", { run: async () => assert.fail("not for this bot") });
  assert.deepEqual((await alex.laptopsFor("alex")).map(({ name }) => name), ["Robin"]);
  assert.deepEqual(await alex.laptopsFor("stranger"), []);
  assert.deepEqual(await alex.send(LAPTOPS[1]!, command()), answer);
  assert.deepEqual(done, [command()]);
  assert.ok(![...messages.values()].some(({ name }) => name === "request.json"), "the request is gone");
});

test("a laptop refuses bots it did not accept, commands that are not for others, and wrong requests", async () => {
  const { add } = channel();
  const asked: string[] = [];
  const alex = add(ALEX);
  add(ROBIN, { accepts: (botId, userId) => (asked.push(`${botId} ${userId}`), userId === "alex") });
  const answers = [];
  for (const change of [{ userId: "robin" }, { command: "access" }, { command: "project" }, { files: [{ name: "a", size: 1, url: "http://localhost/secret", contentType: null }] }]) {
    answers.push(await alex.send(LAPTOPS[1]!, command(change)));
  }
  assert.match(answers[0]!.text, /does not accept your bot yet/);
  for (const answer of answers.slice(1)) assert.match(answer.text, /cannot be used on another laptop/);
  assert.deepEqual(asked, ["100 robin"], "who really sent it, and for whom");
});

test("the person is told when the other bot fails or is off, and nobody else can answer for it", async () => {
  const { add, forge } = channel();
  const alex = add(ALEX);
  const waiting = alex.send(LAPTOPS[1]!, command());
  await new Promise((resolve) => setTimeout(resolve, 20));
  await forge("300", "answer.json", { request: "1", text: "wrong bot" });
  await assert.rejects(waiting, (error) => error instanceof UserError && /did not answer/.test(error.message));

  add(ROBIN, { run: async () => { throw new UserError("Open VS Code on the PC"); } });
  assert.deepEqual(await alex.send(LAPTOPS[1]!, command()), { text: "Open VS Code on the PC" });
  await assert.rejects(alex.laptopNamed("Alex", "alex"), /no access/);
  await assert.rejects(alex.laptopNamed("Not updated", "alex"), /needs an update/);
});

test("only files from Discord are opened", () => {
  assert.ok(isFromDiscord("https://cdn.discordapp.com/ephemeral-attachments/1/2/a.png?ex=1"));
  for (const url of ["http://cdn.discordapp.com/a", "https://cdn.discordapp.com.evil.com/a", "https://localhost/a", "file:///C:/secret", "x"]) {
    assert.ok(!isFromDiscord(url), url);
  }
});
