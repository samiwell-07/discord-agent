import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseEnv } from "node:util";
import {
  type APIApplication,
  ApplicationFlags,
  DiscordAPIError,
  REST,
  type RESTAPIPartialCurrentUserGuild,
  Routes,
} from "discord.js";
import { inviteLink } from "./bot.ts";
import { DISCORD_ID, loadConfig, SetupError } from "./config.ts";

const POLL_MS = 5000;
const PORTAL = "https://discord.com/developers/applications";

type Saved = Record<string, string | undefined>;
type Discord = Pick<REST, "get" | "patch">;

export interface Terminal {
  say(text: string): void;
  /** `isSecret` hides what is typed. */
  ask(question: string, isSecret?: boolean): Promise<string>;
  /** Opens a page in the browser. */
  open(url: string): void;
  copy(text: string): void;
}

/**
 * Guides someone through everything that is missing in .env, and finds the rest at Discord. Each answer is saved
 * at once, because Discord shows a token only one time and adding the bot to a server can take someone else a while.
 */
export async function setUp(
  file: string,
  terminal: Terminal = keyboard,
  connect: (token: string) => Discord = (token) => new REST().setToken(token),
  pollMs = POLL_MS,
): Promise<void> {
  const settings = await readSettings(file);
  if (isComplete(settings)) {
    terminal.say("This laptop is already set up. Its settings are in the .env file. Starting the bot.\n");
    return;
  }
  terminal.say("This sets up your laptop, one step at a time. To stop, press Ctrl+C. Run it again to continue where you stopped.");
  const save = async (changes: Saved) => {
    Object.assign(settings, changes);
    const lines = Object.entries(settings).map(([key, value]) => `${key}="${value ?? ""}"`);
    await writeFile(file, `# The token is a password. Never share or commit this file.\n${lines.join("\n")}\n`);
  };

  const { token, discord, app } = await signIn(terminal, connect, settings.DISCORD_TOKEN);
  await save({ DISCORD_TOKEN: token });
  await allowMessageContent(terminal, discord, app);
  terminal.say("\nSTEP 2 OF 4: YOU AND THIS LAPTOP\n");
  if (!areIds(settings.ALLOWED_USER_IDS)) await save({ ALLOWED_USER_IDS: await askOwner(terminal, app) });
  if (!settings.LAPTOP_NAME) await save({ LAPTOP_NAME: await askName(terminal) });
  if (!areIds(settings.DISCORD_SERVER_ID)) {
    terminal.say("\nSTEP 3 OF 4: ADD THE BOT TO A SERVER\n");
    await save({ DISCORD_SERVER_ID: await findServer(terminal, discord, app, pollMs) });
  }
  terminal.say(
    [
      "\nSTEP 4 OF 4: START\n",
      "  1. Open VS Code, and check that you are signed in and can send a message to an agent there.",
      "  2. After the bot starts, go to Discord and open the start-here channel that begins with the first letters of your laptop's name.",
      "  3. Type /project add there, and paste the full path of a folder with code.",
      "  4. Type /new and say what the agent should do.\n",
      "Keep this window and VS Code open while you use the bot. To start it again later, run setup.cmd again.\n",
    ].join("\n"),
  );
  await terminal.ask("Press Enter to start the bot. ");
}

async function readSettings(file: string): Promise<Saved> {
  try {
    return { ...parseEnv(await readFile(file, "utf8")) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function isComplete(settings: Saved): boolean {
  try {
    loadConfig(settings);
    return true;
  } catch {
    return false;
  }
}

function areIds(text = ""): boolean {
  return text.split(",").every((id) => DISCORD_ID.test(id.trim()));
}

async function signIn(terminal: Terminal, connect: (token: string) => Discord, saved?: string) {
  let token = saved?.trim();
  if (!token) {
    terminal.say("\nSTEP 1 OF 4: CREATE YOUR BOT\n\nEvery laptop needs its own bot. Do not use the one of another laptop.");
    await terminal.ask("Press Enter to open Discord's Developer Portal in your browser. ");
    terminal.open(PORTAL);
    terminal.say(
      [
        `\nIf it did not open, go to ${PORTAL}\n`,
        "  1. Sign in with your own Discord account.",
        "  2. Click New Application. Name it after your laptop and click Create.",
        "  3. Click Bot in the menu on the left.",
        "  4. Click Reset Token, confirm, and click Copy.",
        "  5. Come back to this window.\n",
        "The token is a password. Only paste it here, and never send it to anyone.\n",
      ].join("\n"),
    );
  }
  for (;;) {
    token ||= await terminal.ask("Paste the token here with Ctrl+V and press Enter. Nothing shows while you paste: ", true);
    if (/^[\w.-]+$/.test(token)) {
      const discord = connect(token);
      try {
        const app = (await discord.get(Routes.currentApplication())) as APIApplication;
        terminal.say(`The token works. Your bot is "${app.name}".`);
        return { token, discord, app };
      } catch (error) {
        if (!isRefused(error)) throw unreachable(error);
      }
    }
    terminal.say("Discord refused this token. Click Reset Token on the Bot page of the Developer Portal and copy the new one.");
    token = "";
  }
}

/** Without this intent, Discord does not send the bot what people write. */
async function allowMessageContent(terminal: Terminal, discord: Discord, app: APIApplication): Promise<void> {
  const { GatewayMessageContent, GatewayMessageContentLimited, GatewayPresenceLimited, GatewayGuildMembersLimited } =
    ApplicationFlags;
  const isOn = (current: unknown) =>
    (((current as APIApplication).flags ?? 0) & (GatewayMessageContent | GatewayMessageContentLimited)) !== 0;
  if (isOn(app)) return;

  // Discord only accepts the flags of intents, and turns off the ones that are left out.
  const others = (app.flags ?? 0) & (GatewayPresenceLimited | GatewayGuildMembersLimited);
  const flags = others | GatewayMessageContentLimited;
  if (isOn(await discord.patch(Routes.currentApplication(), { body: { flags } }).catch(() => ({})))) {
    terminal.say("Message Content Intent is now on.");
    return;
  }
  terminal.open(`${PORTAL}/${app.id}/bot`);
  terminal.say(`\nOne setting must be changed on the Bot page: ${PORTAL}/${app.id}/bot`);
  do {
    await terminal.ask("Turn on Message Content Intent there and click Save Changes. Then press Enter here: ");
  } while (!isOn(await discord.get(Routes.currentApplication()).catch(() => ({}))));
}

/** The owner fully controls this laptop, so an account is only used after the person confirms it. */
async function askOwner(terminal: Terminal, { name, owner, team }: APIApplication): Promise<string> {
  const maker = team ? team.members.find(({ user }) => user.id === team.owner_user_id)?.user : owner;
  if (maker) {
    terminal.say(`"${name}" was made by the Discord account ${maker.username}. The owner fully controls this laptop.`);
    const answer = await terminal.ask("Is that your account? (Y/n) ");
    if (!answer || /^y(es)?$/i.test(answer)) return maker.id;
  }
  terminal.say(
    "Your own user ID is needed. In Discord, turn on User Settings > Advanced > Developer Mode, right-click your own name and click Copy User ID.",
  );
  for (;;) {
    const id = await terminal.ask("Your user ID: ");
    if (DISCORD_ID.test(id)) return id;
    terminal.say("That is not a user ID. It has 17 to 20 digits.");
  }
}

async function askName(terminal: Terminal): Promise<string> {
  const answer = await terminal.ask(`Name of this laptop in Discord (press Enter for ${hostname()}): `);
  return answer.replace(/["\\]/g, "").trim() || hostname();
}

async function findServer(terminal: Terminal, discord: Discord, app: APIApplication, pollMs: number): Promise<string> {
  const list = async () => {
    try {
      return (await discord.get(Routes.userGuilds())) as RESTAPIPartialCurrentUserGuild[];
    } catch (error) {
      if (isRefused(error)) throw new SetupError("The token was reset. Run the setup again and paste the new one.");
      return [];
    }
  };

  let servers = await list();
  if (servers.length === 0) {
    const link = inviteLink(app.id);
    const problems = [
      ...(app.bot_public ? [] : ["turn on Public Bot, or only you can add the bot"]),
      ...(app.bot_require_code_grant ? ["turn off Requires OAuth2 Code Grant"] : []),
    ];
    if (problems.length > 0) {
      terminal.open(`${PORTAL}/${app.id}/bot`);
      terminal.say(`On the Bot page, ${problems.join(" and ")}. Click Save Changes.\n${PORTAL}/${app.id}/bot\n`);
    }
    const answer = await terminal.ask("Whose server do you want to use? Type 1 for someone else's, or 2 for your own: ");
    if (answer === "2") {
      terminal.say("\nNo server yet? In Discord, click the + below your servers, then Create My Own.");
      await terminal.ask("Press Enter to open the page that adds the bot. ");
      terminal.open(link);
      terminal.say(`\nChoose your server and click Authorize. If the page did not open, use this link:\n\n  ${link}\n`);
    } else {
      terminal.copy(link);
      terminal.say(
        [
          "\n  1. Ask the owner of the server for an invitation, and join it in Discord.",
          "  2. Send the owner the link below. It is already copied, so you can paste it in a message. It is safe to share.",
          "  3. The owner opens it, chooses the server and clicks Authorize.",
          `\n  ${link}\n`,
        ].join("\n"),
      );
    }
    terminal.say("Waiting for Authorize. This continues by itself. You can also stop, and run it again later.");
  }
  while (servers.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    servers = await list();
  }
  if (servers.length === 1) {
    terminal.say(`The bot is in the server "${servers[0]!.name}".`);
    return servers[0]!.id;
  }

  terminal.say(`The bot is in several servers:\n${servers.map(({ name }, index) => `  ${index + 1}. ${name}`).join("\n")}`);
  for (;;) {
    const server = servers[Number(await terminal.ask("Number of the server for this laptop: ")) - 1];
    if (server) return server.id;
  }
}

function isRefused(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.status === 401;
}

function unreachable(error: unknown): SetupError {
  const reason = error instanceof Error ? error.message : String(error);
  return new SetupError(`Discord did not answer: ${reason}\nCheck your internet connection, then run the setup again.`);
}

/** Runs a Windows program. The person can also do its work by hand, so it may fail. */
function runProgram(name: string, args: string[], input = ""): void {
  if (process.platform !== "win32") return;
  const child = spawn(name, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.end(input);
}

const keyboard: Terminal = {
  say: (text) => console.log(text),
  open: (url) => runProgram("rundll32", ["url.dll,FileProtocolHandler", url]),
  copy: (text) => runProgram("clip", [], text),
  ask: (question, isSecret = false) =>
    new Promise((resolve, reject) => {
      let isHidden = false;
      const output = new Writable({
        write(chunk, _encoding, done) {
          if (!isHidden) process.stdout.write(chunk);
          done();
        },
      });
      const lines = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
      let answer: string | undefined;
      lines.once("close", () => {
        if (isHidden) process.stdout.write("\n");
        if (answer === undefined) reject(new SetupError("\nThe setup was stopped. Run it again to continue."));
        else resolve(answer.trim());
      });
      lines.question(question, (text) => {
        answer = text;
        lines.close();
      });
      isHidden = isSecret;
    }),
};
