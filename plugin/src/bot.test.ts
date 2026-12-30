import assert from "node:assert/strict";
import { test } from "node:test";
import { AccessList } from "./access.ts";
import { isAllowed } from "./bot.ts";
import { loadConfig, SetupError } from "./config.ts";

const SERVER = "111111111111111111";
const OWNER = "222222222222222222";
const FRIEND = "333333333333333333";
const STRANGER = "444444444444444444";

const env = { DISCORD_TOKEN: "token", DISCORD_SERVER_ID: SERVER, ALLOWED_USER_IDS: ` ${OWNER} , ${FRIEND},` };

test("only allowed people in the configured server are obeyed", async () => {
  const config = loadConfig(env);
  const access = await AccessList.open(config.allowedUserIds, "no-such-file.json");
  const from = (id: string, guildId: string | null = SERVER, bot = false) =>
    isAllowed({ author: { id, bot }, guildId }, config.serverId, access);

  assert.equal(from(OWNER), true);
  assert.equal(from(FRIEND), true);
  assert.equal(from(STRANGER), false);
  assert.equal(from(OWNER, "555555555555555555"), false, "another server");
  assert.equal(from(OWNER, null), false, "a direct message");
  assert.equal(from(OWNER, SERVER, true), false, "a bot");
});

test("every missing setting is reported at once", () => {
  assert.throws(() => loadConfig({ DISCORD_TOKEN: " " }), (error) => {
    assert.ok(error instanceof SetupError);
    assert.match(error.message, /DISCORD_TOKEN[^]*DISCORD_SERVER_ID[^]*ALLOWED_USER_IDS/);
    return true;
  });
});

test("names are refused where Discord IDs are expected", () => {
  assert.throws(() => loadConfig({ ...env, DISCORD_SERVER_ID: "My Server" }), /DISCORD_SERVER_ID must be/);
  assert.throws(() => loadConfig({ ...env, ONE_CATEGORY: "maybe" }), /ONE_CATEGORY must be yes or no/);
  assert.equal(loadConfig({ ...env, ONE_CATEGORY: " Yes " }).oneCategory, true);
  assert.equal(loadConfig({ ...env, CHATS_AS_THREADS: "yes" }).oneCategory, true, "threads need the folder's channel");
  assert.throws(() => loadConfig({ ...env, ALLOWED_USER_IDS: `${OWNER},alex` }), /contains "alex"/);
});
