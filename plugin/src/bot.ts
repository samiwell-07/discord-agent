import {
  ActivityType,
  ApplicationIntegrationType,
  AttachmentBuilder,
  Client,
  DiscordjsError,
  DiscordjsErrorCodes,
  Events,
  GatewayCloseCodes,
  GatewayDispatchEvents,
  GatewayIntentBits,
  MessageFlags,
  MessageType,
  OAuth2Routes,
  OAuth2Scopes,
  PermissionFlagsBits,
  PermissionsBitField,
  Routes,
} from "discord.js";
import { watchFile } from "node:fs";
import { join } from "node:path";
import { AccessList } from "./access.ts";
import { type Config, SetupError } from "./config.ts";
import {
  answerQuestion,
  changeFromPanel,
  chatCommands,
  openSettings,
  QUESTION_PREFIX,
  runChatCommand,
  runRelayed,
  suggest,
} from "./chat-commands.ts";
import { accountLink, CommandList } from "./command-list.ts";
import { channelsOf, createProjectHandler, projectCommand } from "./commands.ts";
import { type Command, guideFor } from "./guide.ts";
import type { AgentHost } from "./host.ts";
import { MAP_BUTTON, mapOf, statusOf } from "./map.ts";
import { SETTINGS_BUTTON } from "./mirror.ts";
import { Overview } from "./overview.ts";
import { isFromDiscord, Relay } from "./relay.ts";
import { describePreset } from "./presets.ts";
import { placeOf, prepareLaptop, type ProjectStore } from "./projects.ts";
import { StartHere } from "./start-here.ts";
import { ChatSync } from "./sync.ts";

interface IncomingMessage {
  author: { id: string; bot: boolean };
  guildId: string | null;
}

export function isAllowed(message: IncomingMessage, serverId: string, access: AccessList): boolean {
  return !message.author.bot && message.guildId === serverId && access.canUse(message.author.id);
}

/** How often the bot looks whether someone added the commands to their account. */
const ACCOUNT_CHECK_MS = 60_000;

/** Connects to Discord and resolves once the bot is online in the configured server. */
export async function startBot(
  config: Config,
  projects: ProjectStore,
  host: AgentHost,
  dataFolder: string,
): Promise<Client<true>> {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [], repliedUser: false },
    // Renames are limited for minutes at a time. ChannelNames waits for them and keeps only the newest name.
    rest: {
      rejectOnRateLimit: ({ route, method, sublimitTimeout }) =>
        route === "/channels/:id" && method === "PATCH" && sublimitTimeout > 0,
    },
  });

  client.on(Events.Error, (error) => console.error("Discord connection error:", error.message));

  // Discord can accept the login and then close the connection for good, for example when an
  // intent is turned off. discord.js reports that only through ShardDisconnect.
  const ready = new Promise<Client<true>>((resolve, reject) => {
    client.once(Events.ClientReady, resolve);
    client.once(Events.ShardDisconnect, ({ code }) => reject(explainDisconnect(code)));
  });

  let online: Client<true>;
  try {
    [online] = await Promise.all([ready, client.login(config.token)]);
  } catch (error) {
    await client.destroy();
    throw explainLoginError(error);
  }

  const server = online.guilds.cache.get(config.serverId);
  if (!server) {
    const invite = inviteLink(online.application.id);
    await online.destroy();
    throw new SetupError(
      `The bot is not in the server set as DISCORD_SERVER_ID.\nCheck the ID, or add the bot to the server with this link:\n  ${invite}`,
    );
  }

  const access = await AccessList.open(config.allowedUserIds, join(dataFolder, "access.json"));
  const channels = channelsOf(server);
  projects.oneCategory = config.oneCategory;
  projects.chatsAsThreads = config.chatsAsThreads;
  projects.chosenLetters = config.laptopLetters;
  await prepareLaptop(projects, channels, config.laptopName).catch((error) =>
    console.error("Could not make this laptop's channels:", error instanceof Error ? error.message : error),
  );
  const chats = await ChatSync.open(online, host, projects, access, dataFolder, channels, config.laptopName);
  await chats.refresh();
  const { id: appId } = online.application;
  const commands = await CommandList.open(
    {
      set: async (body, serverId) => {
        const route = serverId ? Routes.applicationGuildCommands(appId, serverId) : Routes.applicationCommands(appId);
        return (await online.rest.put(route, { body })) as Command[];
      },
      people: async () => (await online.application.fetch()).approximateUserInstallCount ?? 0,
    },
    [projectCommand, ...chatCommands].map((command) => command.toJSON()),
    config.serverId,
  );
  const map = () => {
    const laptop = projects.oneCategory ? { name: config.laptopName, isClosed: projects.heading?.mapClosed } : undefined;
    return mapOf(config.serverId, chats.folders(), laptop);
  };
  const describePresets = () => {
    const catalog = chats.catalogOf({});
    return chats.presets.list().map((preset) => ({ name: preset.name, text: describePreset(preset, catalog) }));
  };
  const guide = () => {
    const presets = describePresets();
    const account = { link: accountLink(appId), isPersonal: commands.isPersonal };
    return guideFor(config.laptopName, commands.shown, presets, { chatsAsThreads: config.chatsAsThreads, account });
  };
  const startHere = new StartHere(projects, channels, [
    { key: "mapId", build: map },
    { key: "guideId", build: guide },
  ]);

  const laptop = () => ({
    name: config.laptopName,
    letters: projects.heading?.letters,
    folders: chats.folders(),
    isConnected: chats.connected,
    owners: [...access.ownerIds],
    guests: access.guests().map(({ userId }) => userId),
    presets: describePresets(),
    link: accountLink(appId),
  });
  const overview = new Overview(channels, config.serverId, online.user.id, laptop, () => commands.shown);
  const generalView = () => {
    const channel = server.channels.cache.get(overview.channelId ?? "");
    if (!channel?.isTextBased()) throw new Error("The general view is not there yet.");
    return channel;
  };
  const relay = new Relay(
    {
      post: async (content, name, data) =>
        (await generalView().send({ content, files: [new AttachmentBuilder(Buffer.from(data), { name })], flags: MessageFlags.SuppressNotifications })).id,
      remove: (id) => generalView().messages.delete(id),
      read: async (url) => {
        if (!isFromDiscord(url)) throw new Error("This file is not from Discord.");
        return (await fetch(url, { signal: AbortSignal.timeout(20_000) })).text();
      },
    },
    online.user.id,
    {
      accepts: (botId, userId) => access.accepts(botId, userId),
      run: (command) => runRelayed(command, chats),
      laptops: () => overview.laptops(),
    },
  );
  chats.relay = relay;
  /** Shows the right links once the commands were taken out of the server. */
  const checkCommands = async (isUsed = false) => {
    if (await commands.check(isUsed)) await startHere.update();
    if (commands.isPersonal) chats.accountLink = accountLink(appId);
  };
  const logCheck = (error: unknown) => console.error("Could not change the commands:", error instanceof Error ? error.message : error);
  void checkCommands().catch(logCheck);
  setInterval(() => {
    if (!commands.isPersonal) void checkCommands().catch(logCheck);
  }, ACCOUNT_CHECK_MS).unref();

  online.on(Events.MessageCreate, async (message) => {
    if (message.channelId === projects.heading?.channelId) startHere.tidyLater();
    // Another laptop's message can change the order, and one of a person has to go later.
    if (message.channelId === overview.channelId && message.author.id !== online.user.id) {
      overview.updateSoon();
      if (message.author.bot && message.attachments.size > 0) {
        const files = message.attachments.map(({ name, url, size }) => ({ name, url, size }));
        await relay
          .receive({ id: message.id, authorId: message.author.id, files })
          .catch((error) => console.error("Could not read a request of another laptop:", error instanceof Error ? error.message : error));
        return;
      }
    }
    // Discord's note about each new thread would fill a folder's channel.
    const isNote = message.type === MessageType.ThreadCreated && message.author.id === online.user.id;
    if (isNote && projects.list().some(({ channelId }) => channelId === message.channelId)) {
      await message.delete().catch((error) => console.error("Could not remove a note:", error?.message ?? error));
      return;
    }
    if (!isAllowed(message, config.serverId, access) || !message.inGuild()) return;
    try {
      if (await chats.handleMessage(message)) return;
      if (message.content.trim().toLowerCase() === "ping") await message.reply("Pong! I'm online.");
    } catch (error) {
      console.error("Could not reply:", error instanceof Error ? error.message : error);
    }
  });

  // Not Events.MessageUpdate, which leaves out messages that the bot did not keep.
  online.ws.on(GatewayDispatchEvents.MessageUpdate, ({ channel_id }: { channel_id: string }) => overview.changedIn(channel_id));

  const handleProject = createProjectHandler(projects, access, inviteLink(online.application.id), chats, () =>
    void chats.refresh().catch(() => {}),
  );
  // add-folder.cmd changes this file while the bot runs.
  let adding: Promise<void> = Promise.resolve();
  watchFile(join(dataFolder, "projects.json"), { interval: 2000 }, () => {
    adding = adding
      .then(async () => {
        await projects.reload();
        if (projects.list().every((project) => placeOf(projects, project))) return;
        await prepareLaptop(projects, channels, config.laptopName);
        await chats.refresh();
      })
      .catch((error) => console.error("Could not add a folder:", error instanceof Error ? error.message : error));
  });
  online.on(Events.InteractionCreate, async (interaction) => {
    const allowed = isAllowed({ author: interaction.user, guildId: interaction.guildId }, config.serverId, access);
    if (interaction.isAutocomplete()) {
      await (allowed && interaction.inCachedGuild() ? suggest(interaction, chats) : interaction.respond([])).catch((error) =>
        console.error("Could not show choices:", error instanceof Error ? error.message : error),
      );
      return;
    }
    const isOwnCommand = interaction.authorizingIntegrationOwners[ApplicationIntegrationType.UserInstall] === interaction.user.id;
    if (allowed && isOwnCommand && !commands.isPersonal) void checkCommands(true).catch(logCheck);
    const isMenu = interaction.isStringSelectMenu();
    if (!isMenu && !interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isModalSubmit()) return;
    try {
      if (!allowed || !interaction.inCachedGuild()) {
        await interaction.reply({
          content: "You have no access to this laptop. Its owner can give it with `/access give`.",
          flags: MessageFlags.Ephemeral,
        });
      } else if (interaction.isButton() && interaction.customId === SETTINGS_BUTTON) {
        await openSettings(interaction, chats);
      } else if (interaction.isButton() && interaction.customId === MAP_BUTTON) {
        await interaction.deferUpdate();
        const { heading } = projects;
        if (heading) await projects.saveHeading({ ...heading, mapClosed: !heading.mapClosed });
        await startHere.update();
      } else if (interaction.isStringSelectMenu()) {
        const isQuestion = interaction.customId.startsWith(QUESTION_PREFIX);
        await (isQuestion ? answerQuestion(interaction) : changeFromPanel(interaction, chats));
      } else if (interaction.isModalSubmit()) {
        await chats.handleForm(interaction);
      } else if (interaction.isButton()) {
        await chats.handleButton(interaction);
      } else if (interaction.commandName === projectCommand.name) {
        await handleProject(interaction);
      } else {
        await runChatCommand(interaction, chats);
      }
    } catch (error) {
      console.error("Could not answer a command:", error instanceof Error ? error.message : error);
    }
  });
  chats.presets.onChange = () => {
    void startHere.update();
    overview.updateSoon();
  };
  // The names of the models come from VS Code.
  host.on("connected", () => void startHere.update());
  // Messages written while the bot was off are tidied too.
  void startHere.update().then(() => startHere.tidy());
  void overview.start();
  let shownStatus = "";
  const showStatus = () => {
    const status = statusOf(chats.folders(true), chats.connected);
    if (status === shownStatus) return;
    shownStatus = status;
    online.user.setActivity({ type: ActivityType.Custom, name: "Status", state: status });
  };
  // Discord forgets the status when a new connection starts.
  online.on(Events.ShardReady, () => {
    shownStatus = "";
    showStatus();
  });
  chats.onChange = () => {
    showStatus();
    startHere.updateSoon();
    overview.updateSoon();
  };
  showStatus();

  return online;
}

const BAD_TOKEN =
  "Discord refused DISCORD_TOKEN. Reset the token on the Bot page of the Developer Portal and update .env.";

function explainLoginError(error: unknown): unknown {
  return error instanceof DiscordjsError && error.code === DiscordjsErrorCodes.TokenInvalid
    ? new SetupError(BAD_TOKEN)
    : error;
}

export function explainDisconnect(code: number): Error {
  switch (code) {
    case GatewayCloseCodes.AuthenticationFailed:
      return new SetupError(BAD_TOKEN);
    case GatewayCloseCodes.DisallowedIntents:
      return new SetupError("Turn on Message Content Intent on the Bot page of the Developer Portal.");
    default:
      return new Error(`Discord closed the connection for good (code ${code}).`);
  }
}

export function inviteLink(applicationId: string): string {
  const permissions = PermissionsBitField.resolve([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.CreatePublicThreads,
    PermissionFlagsBits.SendMessagesInThreads,
    PermissionFlagsBits.ManageRoles,
  ]);
  const query = new URLSearchParams({
    client_id: applicationId,
    scope: [OAuth2Scopes.Bot, OAuth2Scopes.ApplicationsCommands].join(" "),
    permissions: permissions.toString(),
  });
  return `${OAuth2Routes.authorizationURL}?${query}`;
}
