import assert from "node:assert/strict";
import { test } from "node:test";
import { chatCommands } from "./chat-commands.ts";
import { accountLink } from "./command-list.ts";
import { projectCommand } from "./commands.ts";
import { guideFor } from "./guide.ts";

test("the guide has every command, and stays within Discord's limits with many presets", () => {
  const commands = [projectCommand, ...chatCommands].map((command) => ({ id: "888888888888888888", ...command.toJSON() }));
  const presets = Array.from({ length: 25 }, (_, index) => ({ name: `Preset ${index}`, text: "x".repeat(200) }));
  const account = { link: accountLink("888888888888888888"), isPersonal: true };
  const { content, embeds } = guideFor("Laptop", commands, presets, { account });
  assert.ok(embeds[0]!.description!.includes(account.link));
  for (const { name, options = [] } of commands) {
    const subcommands = options.filter(({ type }) => type === 1).map((option) => `${name} ${option.name}`);
    for (const command of subcommands.length > 0 ? subcommands : [name]) {
      assert.ok(embeds[0]!.description!.includes(`</${command}:`), command);
    }
  }
  assert.match(embeds[1]!.description!, /\*\*Preset 0\*\*: x+\n[^]*and \d+ more/);
  assert.ok(content.length <= 2000);
  assert.ok(embeds.every(({ description }) => description!.length <= 4096));
  assert.ok(embeds.reduce((sum, { title, description }) => sum + title!.length + description!.length, 0) <= 6000);
  assert.match(guideFor("Laptop", commands, []).embeds[1]!.description!, /None yet.*<\/preset save:/);
});
