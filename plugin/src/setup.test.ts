import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { ApplicationFlags, DiscordAPIError, Routes } from "discord.js";
import { loadConfig, SetupError } from "./config.ts";
import { setUp } from "./setup.ts";

const APP = "111111111111111111";
const SERVER = "222222222222222222";
const MAKER = "333333333333333333";
const ME = "444444444444444444";
const INTENT = ApplicationFlags.GatewayMessageContentLimited;
const OTHER_INTENT = ApplicationFlags.GatewayPresenceLimited;

/** A person who gives these answers in order, and a Discord that knows one bot. */
async function laptop({ flags = INTENT as number, canChangeFlags = true, addedAfter = 0 } = {}) {
  const file = join(await mkdtemp(join(tmpdir(), "setup-")), ".env");
  const said: string[] = [];
  const asked: string[] = [];
  const opened: string[] = [];
  const copied: string[] = [];
  const app = { id: APP, name: "Alex", flags, bot_public: true, owner: { id: MAKER, username: "alex" }, team: null };
  let looks = 0;
  const refuse = (status: number) => new DiscordAPIError({ code: 0, message: "no" }, 0, status, "GET", "", {});

  const connect = (token: string) => ({
    get: async (route: string) => {
      if (token !== "good.token") throw refuse(401);
      if (route === Routes.currentApplication()) return { ...app };
      assert.equal(route, Routes.userGuilds());
      return looks++ < addedAfter ? [] : [{ id: SERVER, name: "My server" }];
    },
    patch: async (_route: string, { body }: { body?: unknown } = {}) => {
      if (!canChangeFlags) throw refuse(403);
      app.flags = (body as { flags: number }).flags;
      return { ...app };
    },
  });
  const run = (...answers: string[]) =>
    setUp(
      file,
      {
        say: (text) => void said.push(text),
        open: (url) => void opened.push(url),
        copy: (text) => void copied.push(text),
        ask: async (question) => {
          asked.push(question);
          if (question.includes("press Enter here")) app.flags |= INTENT;
          const answer = answers.shift();
          if (answer === undefined) throw new SetupError("stopped");
          return answer;
        },
      },
      connect as unknown as Parameters<typeof setUp>[2],
      1,
    );
  return { app, asked, copied, file, opened, run, said, config: async () => loadConfig(parseEnv(await readFile(file, "utf8")) as Record<string, string>) };
}

test("a new laptop needs only the token, and waits until the owner of the server added the bot", async () => {
  const { run, said, opened, copied, config } = await laptop({ addedAfter: 3 });
  await run("", "not a token", "wrong.token", "good.token", "", `Alex's "big" laptop`, "1", "");

  assert.deepEqual(await config(), {
    laptopName: "Alex's big laptop",
    token: "good.token",
    serverId: SERVER,
    allowedUserIds: new Set([MAKER]),
    oneCategory: false,
    chatsAsThreads: false,
  });
  const text = said.join("\n");
  assert.equal(text.match(/refused this token/g)?.length, 2);
  assert.deepEqual(opened, ["https://discord.com/developers/applications"]);
  assert.match(copied[0]!, new RegExp(`authorize\\?client_id=${APP}&scope=bot\\+applications\\.commands&permissions=\\d+$`));
  assert.ok(text.includes(copied[0]!), "the link is also shown");
  assert.doesNotMatch(text, /good\.token/);
});

test("someone with their own server adds the bot in the browser", async () => {
  const { run, opened, copied } = await laptop({ addedAfter: 2 });
  await run("", "good.token", "", "", "2", "", "");
  assert.match(opened[1]!, /authorize\?client_id=/);
  assert.equal(copied.length, 0);
});

test("the maker of the bot only becomes the owner when the person says so", async () => {
  const { run, config } = await laptop();
  await run("", "good.token", "that is someone else", "Robin", ME, "", "");
  assert.deepEqual((await config()).allowedUserIds, new Set([ME]));
});

test("a stopped setup continues without the token, and a finished one changes nothing", async () => {
  const { asked, file, run, config } = await laptop();
  await assert.rejects(run("", "good.token"), SetupError);
  asked.length = 0;
  await run("y", "Alex", "");
  assert.equal(asked.length, 3, "the token is not asked again");
  assert.equal((await config()).laptopName, "Alex");

  const mine = `${await readFile(file, "utf8")}# my own note\n`;
  await writeFile(file, mine);
  await run();
  assert.equal(await readFile(file, "utf8"), mine);
});

test("Message Content Intent is turned on without changing other intents, or by hand when Discord refuses", async () => {
  const automatic = await laptop({ flags: OTHER_INTENT | ApplicationFlags.ApplicationCommandBadge });
  await automatic.run("", "good.token", "", "", "");
  assert.equal(automatic.app.flags, OTHER_INTENT | INTENT);

  const byHand = await laptop({ flags: 0, canChangeFlags: false });
  await byHand.run("", "good.token", "", "", "", "");
  assert.equal(byHand.opened[1], `https://discord.com/developers/applications/${APP}/bot`);
  assert.equal(byHand.asked.filter((question) => question.includes("press Enter here")).length, 1);
});
