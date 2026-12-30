import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Events } from "discord.js";
import { explainDisconnect, startBot } from "./bot.ts";
import { loadConfig, SetupError } from "./config.ts";
import { AgentHost } from "./host.ts";
import { ProjectStore } from "./projects.ts";
import { setUp } from "./setup.ts";
import { claimSingleInstance } from "./single.ts";

const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
const dataFolder = fileURLToPath(new URL("../../data/", import.meta.url));

try {
  await claimSingleInstance();
  if (process.argv.includes("--setup")) await setUp(envFile);
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const host = new AgentHost();
  const client = await startBot(
    loadConfig(process.env),
    await ProjectStore.open(join(dataFolder, "projects.json")),
    host,
    dataFolder,
  );
  console.log(`${client.user.tag} is online. Press Ctrl+C to stop.`);

  client.once(Events.ShardDisconnect, ({ code }) => {
    console.error(explainDisconnect(code).message);
    process.exit(1);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, async () => {
      await host.stop();
      await client.destroy();
      process.exit(0);
    });
  }

  await host.run();
} catch (error) {
  console.error(error instanceof SetupError ? error.message : error);
  process.exit(1);
}
