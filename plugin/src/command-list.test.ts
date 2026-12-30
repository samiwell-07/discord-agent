import assert from "node:assert/strict";
import { test } from "node:test";
import { SlashCommandBuilder } from "discord.js";
import { CommandList, type CommandsApi } from "./command-list.ts";

const COMMANDS = [new SlashCommandBuilder().setName("new").setDescription("Start a chat").toJSON()];

/** Discord with the commands of the server and those for accounts. */
function discord(people = 0, canOffer = true) {
  const now = { people, server: [] as string[], accounts: [] as string[], places: [] as unknown[] };
  const api: CommandsApi = {
    set: async (commands, serverId) => {
      if (!serverId && !canOffer) throw new Error("not supported");
      if (!serverId) now.places = commands.map(({ integration_types, contexts }) => [integration_types, contexts]);
      now[serverId ? "server" : "accounts"] = commands.map(({ name }) => name);
      return commands.map(({ name, description }) => ({ id: `${serverId ? "server" : "account"} ${name}`, name, description }));
    },
    people: async () => now.people,
  };
  return { api, now };
}

test("the server keeps its commands until someone has them in their account", async () => {
  const { api, now } = discord();
  const list = await CommandList.open(api, COMMANDS, "server");
  assert.deepEqual([now.server, now.accounts, list.isPersonal], [["new"], ["new"], false]);
  assert.deepEqual(now.places, [[[1], [0]]], "only for accounts, and only in servers");
  assert.equal(list.shown[0]!.id, "server new");
  assert.equal(await list.check(), false);

  now.people = 1;
  assert.equal(await list.check(), true);
  assert.deepEqual([now.server, now.accounts, list.isPersonal, list.shown[0]!.id], [[], ["new"], true, "account new"]);
  assert.equal(await list.check(), false, "only once");

  const restarted = await CommandList.open(api, COMMANDS, "server");
  assert.deepEqual([now.server, restarted.isPersonal, restarted.shown[0]!.id], [[], true, "account new"]);
});

test("using a command of an account is enough, and without that kind of command the server keeps its own", async () => {
  const used = discord();
  const list = await CommandList.open(used.api, COMMANDS, "server");
  assert.equal(await list.check(true), true, "Discord's count can be late");
  assert.deepEqual(used.now.server, []);

  const old = discord(1, false);
  const kept = await CommandList.open(old.api, COMMANDS, "server");
  assert.deepEqual([old.now.server, kept.isPersonal, await kept.check(true)], [["new"], false, false]);
});
