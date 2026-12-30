import {
  type AnyThreadChannel,
  ChannelType,
  type ChatInputCommandInteraction,
  DiscordAPIError,
  escapeMarkdown,
  type Guild,
  type GuildBasedChannel,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  SlashCommandBuilder,
  SnowflakeUtil,
} from "discord.js";
import type { AccessList } from "./access.ts";
import { HIDING, showingChanges, WRITING, writingChanges } from "./lock.ts";
import { type Channels, COMMANDS_TOPIC, linkProject, type Project, type ProjectStore, UserError } from "./projects.ts";
import type { ChatSync } from "./sync.ts";

const MAX_MESSAGE_LENGTH = 2000;
/** Discord deletes this many messages at once, when none is older than two weeks. An hour less is always safe. */
const MAX_BULK = 100;
const MAX_BULK_AGE_MS = (14 * 24 - 1) * 60 * 60_000;

export const projectCommand = new SlashCommandBuilder()
  .setName("project")
  .setDescription("Projects linked to this server")
  .addSubcommand((command) =>
    command
      .setName("add")
      .setDescription("Link a folder on this laptop, to show its chats")
      .addStringOption((option) =>
        option.setName("folder").setDescription("Full path, for example C:\\dev\\my-app").setRequired(true),
      )
      .addStringOption((option) =>
        option.setName("name").setDescription("Its name in Discord. Default: the folder's name").setMaxLength(100),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("remove")
      .setDescription("Take a folder out of Discord. Its chats stay in VS Code")
      .addStringOption((option) => option.setName("project").setDescription("The folder").setRequired(true).setAutocomplete(true))
      .addBooleanOption((option) =>
        option.setName("confirm").setDescription("True to delete its channels here, with their messages").setRequired(true),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("lock")
      .setDescription("Keep a folder for yourself. Nobody else can see or use it, also not with access")
      .addStringOption((option) => option.setName("project").setDescription("The folder").setRequired(true).setAutocomplete(true)),
  )
  .addSubcommand((command) =>
    command
      .setName("unlock")
      .setDescription("Show a locked folder to the others again")
      .addStringOption((option) => option.setName("project").setDescription("The folder").setRequired(true).setAutocomplete(true)),
  )
  .addSubcommand((command) => command.setName("list").setDescription("Show the linked projects"));

/** Returns the handler for /project. Commands run one at a time, so a folder is never linked twice. */
export function createProjectHandler(
  store: ProjectStore,
  access: AccessList,
  inviteLink: string,
  chats: Pick<ChatSync, "checkFolderRemovable" | "removeFolder" | "setLocked">,
  onLinked: () => void,
) {
  let queue: Promise<unknown> = Promise.resolve();

  return async (interaction: ChatInputCommandInteraction<"cached">): Promise<void> => {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const answer = queue.then((): Promise<string | undefined> => {
      const command = interaction.options.getSubcommand();
      const isOwner = access.isOwner(interaction.user.id);
      if (command === "list") return Promise.resolve(describeProjects(store.list().filter(({ locked }) => isOwner || !locked)));
      if (!isOwner) throw new UserError("Only the owner of this laptop can link, lock and remove folders.");
      if (command === "remove") return remove(interaction, store, chats);
      if (command === "lock" || command === "unlock") return setLocked(interaction, store, access, chats, command === "lock");
      return add(interaction, store, onLinked);
    });
    queue = answer.catch(() => {});
    try {
      const text = await answer;
      if (text) await interaction.editReply(text);
    } catch (error) {
      await interaction.editReply(explain(error, inviteLink));
    }
  };
}

/** Answers before it is done, because the channel it was used in can be one that goes. */
async function remove(
  interaction: ChatInputCommandInteraction<"cached">,
  store: ProjectStore,
  chats: Pick<ChatSync, "checkFolderRemovable" | "removeFolder">,
): Promise<undefined> {
  const project = pickedProject(interaction, store);
  const name = escapeMarkdown(project.name);
  if (!interaction.options.getBoolean("confirm", true)) {
    throw new UserError(`Nothing changed. Choose True in \`confirm\` to delete the channels of **${name}** here, with their messages.`);
  }
  chats.checkFolderRemovable(project);
  await interaction.editReply(
    `**${name}** is removed from Discord. Its chats and files stay on the laptop. To bring it back, use \`/project add\` with \`${project.folder}\`.`,
  );
  await chats.removeFolder(project);
}

function pickedProject(interaction: ChatInputCommandInteraction<"cached">, store: ProjectStore): Project {
  const wanted = interaction.options.getString("project", true).trim().toLowerCase();
  const project = store.list().find(({ name }) => name.toLowerCase() === wanted);
  if (!project) throw new UserError("Pick a folder from the list in `project`.");
  return project;
}

async function setLocked(
  interaction: ChatInputCommandInteraction<"cached">,
  store: ProjectStore,
  access: AccessList,
  chats: Pick<ChatSync, "setLocked">,
  isLocked: boolean,
): Promise<string> {
  const project = pickedProject(interaction, store);
  const name = escapeMarkdown(project.name);
  if (Boolean(project.locked) === isLocked) return `**${name}** is ${isLocked ? "already" : "not"} locked.`;
  const isShownRight = await chats.setLocked(project, isLocked);
  if (!isLocked) return `**${name}** is unlocked. Everyone in the server can see it again, and people with access can use it.`;

  const canApprove = access.guests().filter((guest) => guest.canApprove);
  return [
    isShownRight
      ? `🔒 **${name}** is locked. Only you can see and use it, whatever access you gave. The map and the general view leave it out, and \`/status\` still shows it to you.`
      : `🔒 **${name}** is locked, so nobody else can use it. They can still see its chats, because the bot does not have the Manage Roles permission.`,
    ...(canApprove.length > 0
      ? [`⚠️ ${canApprove.map(({ userId }) => `<@${userId}>`).join(", ")} can press Allow, so an agent in another folder could still open the files of this one for them.`]
      : []),
    "-# Discord always shows everything to the owner of the server and to administrators. Undo this with `/project unlock`.",
  ].join("\n");
}

async function add(
  interaction: ChatInputCommandInteraction<"cached">,
  store: ProjectStore,
  onLinked: () => void,
): Promise<string> {
  const { project, alreadyLinked } = await linkProject(
    store,
    channelsOf(interaction.guild),
    interaction.options.getString("folder", true),
    interaction.options.getString("name"),
  );
  if (!alreadyLinked) onLinked();
  const name = escapeMarkdown(project.name);
  return alreadyLinked
    ? `This folder is already linked as **${name}**. Start a chat in it with \`/new\`.`
    : `**${name}** is linked to \`${project.folder}\`. Its chats appear below this name. Start one with \`/new\`.`;
}

function describeProjects(projects: readonly Project[]): string {
  if (projects.length === 0) return "No projects yet. Link one with `/project add`.";

  let text = "";
  for (const [index, project] of projects.entries()) {
    const line = `${project.locked ? "🔒 " : ""}**${escapeMarkdown(project.name)}** \`${project.folder}\`\n`;
    const more = `and ${projects.length - index} more`;
    if (text.length + line.length + more.length > MAX_MESSAGE_LENGTH) return text + more;
    text += line;
  }
  return text;
}

export function channelsOf(guild: Guild): Channels {
  const { channels } = guild;
  const inOrder = (test: (channel: GuildBasedChannel) => boolean) =>
    [...channels.cache.values()]
      .filter((channel) => !channel.isThread())
      .filter(test)
      .sort((a, b) => a.rawPosition - b.rawPosition || a.id.localeCompare(b.id))
      .map((channel) => channel.id);
  const textChannel = (id: string) => {
    const channel = channels.cache.get(id);
    if (!channel?.isTextBased()) throw new Error("The channel was deleted.");
    return channel;
  };
  const accessOf = (channel: Exclude<GuildBasedChannel, AnyThreadChannel>) =>
    channel.permissionOverwrites.cache.map(({ id, type, allow, deny }) => ({
      id,
      isPerson: type === OverwriteType.Member,
      allow: allow.bitfield,
      deny: deny.bitfield,
    }));
  return {
    exists: (id) => channels.cache.has(id),
    nameOf: (id) => channels.cache.get(id)?.name,
    named: (name) => channels.cache.filter((channel) => channel.name === name).map(({ id }) => id),
    categories: () => inOrder((channel) => channel.type === ChannelType.GuildCategory),
    channelsIn: (categoryId) => inOrder((channel) => channel.parentId === categoryId),
    createCategory: async (name) => (await channels.create({ name, type: ChannelType.GuildCategory })).id,
    createChannel: async (parent, name, topic) =>
      (await channels.create({ name, topic, type: ChannelType.GuildText, parent })).id,
    post: async (id, message) => {
      const flags = MessageFlags.SuppressNotifications | ("flags" in message ? message.flags : 0);
      return (await textChannel(id).send({ ...message, flags })).id;
    },
    edit: async (id, messageId, message) => {
      let isSameKind = true;
      const change = async () => {
        const old = await textChannel(id).messages.fetch(messageId);
        isSameKind = old.flags.has(MessageFlags.IsComponentsV2) === "flags" in message;
        await (isSameKind ? old.edit(message) : old.delete());
      };
      return (await succeeds(change(), RESTJSONErrorCodes.UnknownMessage)) && isSameKind;
    },
    pinsIn: async (id) => (await textChannel(id).messages.fetchPins()).items.map(({ message }) => message.id),
    pin: (id, messageId) => {
      const pin = async () => {
        const message = await textChannel(id).messages.fetch({ message: messageId, force: true });
        // Otherwise it keeps the place it had.
        if (message.pinned) await message.unpin();
        await message.pin();
      };
      return succeeds(pin(), RESTJSONErrorCodes.MissingPermissions);
    },
    messagesIn: async (id, limit, before) => {
      const messages = await textChannel(id).messages.fetch({ limit, before, cache: false });
      return messages.map((message) => ({
        id: message.id,
        createdAt: message.createdTimestamp,
        authorId: message.author.id,
        // A note of Discord about something the bot did is not a message of the bot.
        isBot: message.author.bot && !message.system,
        isSystem: message.system,
        isPinned: message.pinned,
        title: (message.content || firstText(message.components.map((component) => component.toJSON()))).slice(0, 100),
        components: () => message.components.map((component) => component.toJSON()),
      }));
    },
    withTopic: (topic) =>
      channels.cache
        .filter((channel) => channel.type === ChannelType.GuildText && channel.topic === topic)
        .map(({ id }) => id)
        .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))[0],
    startHeres: () =>
      [...channels.cache.values()].flatMap((channel) => {
        if (channel.type !== ChannelType.GuildText || !channel.topic?.startsWith(COMMANDS_TOPIC)) return [];
        const [isStart, letters] = /^(?:(\S+)-)?start-here$/.exec(channel.name) ?? [];
        const isPublic = channel.permissionsFor(guild.roles.everyone).has(PermissionFlagsBits.ViewChannel);
        if (isStart === undefined || !isPublic) return [];
        return [{ id: channel.id, laptop: channel.topic.slice(COMMANDS_TOPIC.length), letters: letters?.toUpperCase() }];
      }),
    placeFirst: async (id) => void (await channels.setPosition(id, 0)),
    removeMessages: async (id, messageIds) => {
      const channel = textChannel(id);
      const { me } = guild.members;
      if (!me || !channel.permissionsFor(me).has(PermissionFlagsBits.ManageMessages)) return false;
      const isRecent = (messageId: string) => Date.now() - SnowflakeUtil.timestampFrom(messageId) < MAX_BULK_AGE_MS;
      const recent = messageIds.filter(isRecent);
      while (recent.length > 1) await channel.bulkDelete(recent.splice(0, MAX_BULK));
      for (const messageId of [...recent, ...messageIds.filter((other) => !isRecent(other))]) {
        await succeeds(channel.messages.delete(messageId), RESTJSONErrorCodes.UnknownMessage);
      }
      return true;
    },
    removeMessage: async (id, messageId) => {
      // Someone may have deleted it already.
      const work = succeeds(textChannel(id).messages.delete(messageId), RESTJSONErrorCodes.UnknownMessage).then(() => {});
      return succeeds(work, RESTJSONErrorCodes.MissingPermissions);
    },
    setWriters: async (id, userIds, isHidden = false) => {
      const channel = channels.cache.get(id);
      const { me } = guild.members;
      if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) return false;
      if (!channel || channel.isThread()) return true;
      // Discord refuses changes to a permission that the bot does not have itself.
      const names = (isHidden ? HIDING : WRITING).filter((name) => me.permissions.has(name));
      const change = async () => {
        for (const { id, isPerson, canWrite } of writingChanges(accessOf(channel), guild.id, [me.id, ...userIds], names)) {
          const type = isPerson ? OverwriteType.Member : OverwriteType.Role;
          await channel.permissionOverwrites.edit(id, Object.fromEntries(names.map((name) => [name, canWrite])), { type });
        }
      };
      return succeeds(change(), RESTJSONErrorCodes.MissingPermissions);
    },
    show: async (id) => {
      const channel = channels.cache.get(id);
      if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) return false;
      if (!channel || channel.isThread()) return true;
      const change = async () => {
        for (const { id, isPerson } of showingChanges(accessOf(channel), guild.id)) {
          const type = isPerson ? OverwriteType.Member : OverwriteType.Role;
          await channel.permissionOverwrites.edit(id, { ViewChannel: null }, { type });
        }
      };
      return succeeds(change(), RESTJSONErrorCodes.MissingPermissions);
    },
    rename: async (id, name) => void (await channels.edit(id, { name })),
    // Keeps who can see the chat.
    move: async (id, parent) => void (await channels.edit(id, { parent, lockPermissions: false })),
    remove: async (id) => channels.delete(id),
    arrange: async (ids) => void (await channels.setPositions(ids.map((channel, position) => ({ channel, position })))),
  };
}

/** The first text in a message that is made of components. */
function firstText(components: readonly object[]): string {
  for (const component of components) {
    if ("content" in component && typeof component.content === "string") return component.content;
    const inside = "components" in component && Array.isArray(component.components) ? firstText(component.components) : "";
    if (inside) return inside;
  }
  return "";
}

/** Returns false when Discord refuses with this code. */
async function succeeds(work: Promise<unknown>, refusal: RESTJSONErrorCodes): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === refusal) return false;
    throw error;
  }
}

function explain(error: unknown, inviteLink: string): string {
  if (error instanceof UserError) return error.message;
  if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.MissingPermissions) {
    return `The bot needs the Manage Channels permission. Add it with this link, then try again:\n${inviteLink}`;
  }
  console.error("A /project command failed:", error);
  return "Something went wrong. The details are in the bot's terminal.";
}
