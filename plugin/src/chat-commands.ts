import { randomUUID } from "node:crypto";
import {
  ActionRowBuilder,
  type APIStringSelectComponent,
  AttachmentBuilder,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  ComponentType,
  escapeMarkdown,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  type StringSelectMenuInteraction,
  TextDisplayBuilder,
} from "discord.js";
import { changesIn } from "./changes.ts";
import { downloadFiles } from "./files.ts";
import { DEFAULT_PROMPTS, QUEUED, SENT } from "./history.ts";
import { type Relay, type RelayedAnswer, type RelayedCommand, RELAYED } from "./relay.ts";
import type { SeenLaptop } from "./overview.ts";
import { mapOf, statusOf } from "./map.ts";
import { applyPreset, describePreset, isActive, type Preset } from "./presets.ts";
import { type Project, UserError } from "./projects.ts";
import {
  ALL_SETTINGS,
  ALLOW_ALL,
  asksFirst,
  type Catalog,
  change,
  type Choice,
  choicesFor,
  describe,
  type Setting,
  SETTINGS,
  type Settings,
  type Values,
  valuesOf,
  withRequests,
} from "./settings.ts";
import type { ChatSync, Start, Target } from "./sync.ts";

const MAX_CHOICES = 25;
const MAX_CHOICE_LENGTH = 100;
/** A menu in the panel with all settings, and one that is shown alone. */
const PANEL_PREFIX = "set:";
const SINGLE_PREFIX = "one:";
/** Leaves room for the words around it in one Discord message. */
const MAX_QUEUED = 1800;
const PRESET = "preset";
const DIFF_FILE = "changes.diff";
/** A menu that asks for what a command needs. */
export const QUESTION_PREFIX = "ask:";
/** These work from any channel, also from those of another laptop. */
const ANYWHERE = new Set(["new", "changes", "restore"]);
const NO_PRESET = "none";
const OWN_LAPTOP = "mine";
/** The options that are passed on to another laptop. */
const RELAYED_OPTIONS = ["message", "name", ...ALL_SETTINGS];
/** Discord lets a bot change its private answer for 15 minutes. */
const QUESTION_MS = 14 * 60_000;
const OWNER_ONLY = new Set([
  "access give",
  "access remove",
  "access list",
  "notifications",
  "max_prompts",
  "preset save",
  "preset delete",
]);

const DESCRIPTIONS: Record<Setting, string> = {
  model: "Choose the model of this chat",
  thinking: "Choose how much the model thinks",
  context: "Choose how much the model can keep in mind",
  agent: "Choose the agent of this chat",
  mode: "Choose how the agent works, for example Plan",
  permissions: "Choose when the agent asks before doing something",
};

/** Each setting has its own command too. */
const SETTING_COMMANDS: Record<Setting, string> = {
  model: "model",
  thinking: "thinking_effort",
  context: "context_size",
  agent: "agent",
  mode: "mode",
  permissions: "permissions",
};

const settingsCommand = new SlashCommandBuilder()
  .setName("settings")
  .setDescription("Change the model, thinking effort, context, agent, mode and permissions");
for (const setting of ALL_SETTINGS) {
  settingsCommand.addStringOption((option) =>
    option.setName(setting).setDescription(DESCRIPTIONS[setting]).setAutocomplete(true),
  );
}

export const chatCommands = [
  new SlashCommandBuilder()
    .setName("new")
    .setDescription("Start a chat with an agent on this laptop")
    .addStringOption((option) =>
      option.setName("message").setDescription("What the agent should do. Leave it out to write in the new channel instead"),
    )
    .addStringOption((option) =>
      option.setName("project").setDescription("The folder. Not needed inside one of its chats").setAutocomplete(true),
    )
    .addStringOption((option) =>
      option.setName("person").setDescription("Whose laptop, when you have access to more than your own").setAutocomplete(true),
    )
    .addStringOption((option) =>
      option.setName("preset").setDescription("What it starts with. If you have only one, it is used by itself").setAutocomplete(true),
    )
    .addAttachmentOption((option) => option.setName("file").setDescription("An image or file for the agent")),
  settingsCommand,
  ...ALL_SETTINGS.map((setting) =>
    new SlashCommandBuilder()
      .setName(SETTING_COMMANDS[setting])
      .setDescription(DESCRIPTIONS[setting])
      .addStringOption((option) =>
        option.setName(setting).setDescription("Leave it out to pick from a menu").setAutocomplete(true),
      ),
  ),
  new SlashCommandBuilder()
    .setName("queue")
    .setDescription("Send a message that waits until the agent is done")
    .addStringOption((option) =>
      option.setName("message").setDescription("What the agent should do next").setRequired(true).setMaxLength(MAX_QUEUED),
    )
    .addAttachmentOption((option) => option.setName("file").setDescription("An image or file for the agent")),
  new SlashCommandBuilder()
    .setName("preset")
    .setDescription("Save all settings of a chat under a name, and use them again")
    .addSubcommand((command) =>
      command
        .setName("save")
        .setDescription("Save the current settings of this chat")
        .addStringOption((option) =>
          option.setName("name").setDescription("A new name, or one to replace").setRequired(true).setAutocomplete(true),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName("use")
        .setDescription("Change this chat to the settings of a preset")
        .addStringOption((option) =>
          option.setName("name").setDescription("Pick a preset").setRequired(true).setAutocomplete(true),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName("delete")
        .setDescription("Delete a preset. Chats that use it do not change")
        .addStringOption((option) =>
          option.setName("name").setDescription("Pick a preset").setRequired(true).setAutocomplete(true),
        ),
    )
    .addSubcommand((command) => command.setName("list").setDescription("Show all presets")),
  new SlashCommandBuilder()
    .setName("access")
    .setDescription("Choose who can give commands to this laptop")
    .addSubcommand((command) =>
      command
        .setName("give")
        .setDescription("Let someone in this server start agents and write to them")
        .addUserOption((option) => option.setName("person").setDescription("Who").setRequired(true))
        .addBooleanOption((option) =>
          option.setName("can-approve").setDescription("True to also let them press Allow, for people you fully trust"),
        ),
    )
    .addSubcommand((command) =>
      command
        .setName("remove")
        .setDescription("Take someone's access away")
        .addUserOption((option) => option.setName("person").setDescription("Who").setRequired(true)),
    )
    .addSubcommand((command) => command.setName("list").setDescription("Show who has access")),
  new SlashCommandBuilder()
    .setName("notifications")
    .setDescription("Choose whether Discord notifies you when an agent is done or needs you")
    .addBooleanOption((option) => option.setName("on").setDescription("True to be notified").setRequired(true)),
  new SlashCommandBuilder()
    .setName("max_prompts")
    .setDescription("Choose how many prompts each chat shows in Discord. VS Code keeps all")
    .addIntegerOption((option) =>
      option
        .setName("number")
        .setDescription(`For example ${DEFAULT_PROMPTS}. With 0, nothing is deleted`)
        .setRequired(true)
        .setMinValue(0)
        .setMaxValue(100),
    ),
  new SlashCommandBuilder().setName("status").setDescription("See what every agent on this laptop is doing"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop the agent of this chat"),
  new SlashCommandBuilder()
    .setName("changes")
    .setDescription("See which files changed in a folder since its last commit")
    .addStringOption((option) =>
      option.setName("project").setDescription("The folder. Not needed inside one of its chats").setAutocomplete(true),
    ),
  new SlashCommandBuilder()
    .setName("rename")
    .setDescription("Change the name of this chat, here and in VS Code")
    .addStringOption((option) => option.setName("name").setDescription("The new name").setRequired(true).setMaxLength(100)),
  new SlashCommandBuilder().setName("remove").setDescription("Mark this chat as done in VS Code and remove it here"),
  new SlashCommandBuilder()
    .setName("restore")
    .setDescription("Bring back a chat that was removed or marked as done")
    .addStringOption((option) =>
      option.setName("chat").setDescription("Type part of its title").setRequired(true).setAutocomplete(true),
    ),
];

export async function suggest(interaction: AutocompleteInteraction<"cached">, sync: ChatSync): Promise<void> {
  const { name, value: input } = interaction.options.getFocused(true);
  const typed = input.trim().toLowerCase();
  let choices: Choice[] = [];
  try {
    if (interaction.commandName === "preset") {
      const names = sync.presets.list().map((preset) => ({ value: preset.name, label: preset.name }));
      await respond(interaction, names, typed);
      return;
    }
    if (name === "preset") {
      // In a chat of another laptop, the new chat starts there, with the presets of that laptop.
      const elsewhere = isAboutChat(interaction) ? sync.otherChatAt(interaction.channelId) : undefined;
      const laptop = elsewhere && (await sync.relay?.laptopsFor(interaction.user.id))?.find((other) => other.name === elsewhere);
      const presets = laptop ? laptop.presets : sync.presets.list().map((preset) => preset.name);
      const names = presets.map((preset) => ({ value: preset, label: preset }));
      await respond(interaction, [...names.slice(0, MAX_CHOICES - 1), { value: NO_PRESET, label: "No preset" }], typed);
      return;
    }
    if (name === "person") {
      const others = (await sync.relay?.laptopsFor(interaction.user.id)) ?? [];
      const people = [{ value: OWN_LAPTOP, label: `${sync.laptopName} (yours)` }, ...others.map(({ botId, name }) => ({ value: botId, label: name }))];
      await respond(interaction, people, typed);
      return;
    }
    if (name === "project") {
      const projects = foldersFor(sync, interaction.user.id).map(({ name, locked }) => ({ value: name, label: locked ? `🔒 ${name}` : name }));
      await respond(interaction, projects, typed);
      return;
    }
    // The model of another laptop's chat is not known here. Without an option, the command shows menus with what fits.
    const isElsewhere = sync.otherChatAt(interaction.channelId) !== undefined;
    const target = targetOf(sync, interaction.channelId, interaction.user.id, isElsewhere || ANYWHERE.has(interaction.commandName));
    if (name === "chat") {
      const chats = sync.archivedChats(target, interaction.user.id).map(({ resource, title }) => ({ value: resource, label: title || "Untitled chat" }));
      await respond(interaction, chats, typed);
      return;
    }
    const catalog = sync.catalogOf(target);
    let settings = isElsewhere ? {} : sync.settingsOf(target);
    const model = name === "model" ? null : interaction.options.getString("model");
    if (model) settings = change("model", model, catalog, settings);
    if (isSetting(name)) choices = choicesFor(name, catalog, settings);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
  }
  await respond(interaction, choices, typed);
}

async function respond(interaction: AutocompleteInteraction, choices: Choice[], typed: string): Promise<void> {
  await interaction.respond(
    choices
      .filter(({ label, value }) => label.toLowerCase().includes(typed) || value.toLowerCase().includes(typed))
      .slice(0, MAX_CHOICES)
      .map((choice) => ({ name: choice.label.slice(0, MAX_CHOICE_LENGTH), value: idOf(choice) })),
  );
}

export async function runChatCommand(interaction: ChatInputCommandInteraction<"cached">, sync: ChatSync): Promise<void> {
  // A queued message belongs to the conversation, so everyone in the thread sees it.
  const isPublic = interaction.commandName === "queue";
  await interaction.deferReply(isPublic ? {} : { flags: MessageFlags.Ephemeral });
  try {
    const { commandName } = interaction;
    const command = [commandName, interaction.options.getSubcommand(false)].filter(Boolean).join(" ");
    if (OWNER_ONLY.has(command) && !sync.access.isOwner(interaction.user.id)) {
      throw new UserError("Only the owner of this laptop can do this.");
    }
    if (commandName === "access") {
      await interaction.editReply(await runAccess(interaction, sync));
      await sync.updateWriters();
      return;
    }
    if (commandName === "notifications") {
      const on = interaction.options.getBoolean("on", true);
      await sync.setNotifications(on);
      await interaction.editReply(
        on
          ? "Notifications are on: when an agent is done, needs permission or has a question."
          : "Notifications are off. Agents still wait for your permission and answers.",
      );
      return;
    }
    if (commandName === "max_prompts") {
      const number = interaction.options.getInteger("number", true);
      await sync.setMaxPrompts(number);
      await interaction.editReply(
        number === 0
          ? "Chats show all prompts. Nothing is deleted anymore."
          : `Each chat shows its latest ${number === 1 ? "prompt" : `${number} prompts`}. With the next prompt in a chat, older ones are deleted here with their answers. They stay in VS Code.`,
      );
      return;
    }
    const elsewhere = sync.otherChatAt(interaction.channelId);
    if (commandName === "preset") {
      await interaction.editReply(await runPreset(interaction, sync, elsewhere));
      return;
    }
    if (commandName === "status") {
      const folders = sync.folders(sync.access.isOwner(interaction.user.id));
      const { flags, components } = mapOf(interaction.guildId, folders);
      const status = new TextDisplayBuilder().setContent(statusOf(folders, sync.connected));
      await interaction.editReply({ flags, components: [status, ...components] });
      return;
    }
    if (elsewhere && isAboutChat(interaction) && RELAYED.has(commandName)) {
      if (commandName === "new") await interaction.editReply(await startBeside(interaction, sync, elsewhere));
      else await interaction.editReply(await passOn(sync, elsewhere, commandFor(interaction, RELAYED_OPTIONS)));
      return;
    }
    const target = targetOf(sync, interaction.channelId, interaction.user.id, ANYWHERE.has(commandName));
    const single = ALL_SETTINGS.find((setting) => SETTING_COMMANDS[setting] === commandName);
    if (commandName === "stop") {
      sync.stop(target);
      await interaction.editReply("The agent is stopping. Send a message to go on.");
    } else if (commandName === "changes") {
      const isHere = !interaction.options.getString("project");
      await interaction.editReply(
        await inFolder(interaction, sync, target, async (project) => {
          const { text: content, diff } = await changesIn((isHere && sync.workingFolder(target)) || project.folder, project.name);
          return { content, files: diff ? [new AttachmentBuilder(Buffer.from(diff), { name: DIFF_FILE })] : [] };
        }),
      );
    } else if (commandName === "new") {
      await interaction.editReply(await startChat(interaction, sync, target));
    } else if (commandName === "settings" || single) {
      const before = sync.settingsOf(target);
      let settings = before;
      for (const setting of single ? [single] : ALL_SETTINGS) {
        const input = interaction.options.getString(setting);
        if (input) settings = change(setting, input, sync.catalogOf(target), settings);
      }
      if (settings !== before) await apply(sync, target, interaction.user.id, settings);
      await interaction.editReply(single ? singlePanel(sync, target, single) : settingsPanel(sync, target));
    } else if (commandName === "queue") {
      if (!target.record) throw new UserError("Use this in a chat. To start one, use `/new`.");
      const text = interaction.options.getString("message", true);
      const file = interaction.options.getAttachment("file");
      const attachments = await downloadFiles(file ? [file] : []);
      const delivery = await sync.sendTo(target.record, interaction.user.id, text, attachments, "queue");
      await interaction.editReply(`${delivery === "queue" ? QUEUED : SENT}\n${text}${file ? `\n-# with ${escapeMarkdown(file.name)}` : ""}`);
    } else if (commandName === "rename") {
      const title = sync.rename(target, interaction.options.getString("name", true));
      await interaction.editReply(
        `This chat is now called **${escapeMarkdown(title)}**. Its channel can show that some minutes later, because Discord limits renames.`,
      );
    } else if (commandName === "remove") {
      const title = sync.checkRemovable(target);
      await interaction.editReply(`**${escapeMarkdown(title)}** is marked as done in VS Code and removed here. Bring it back with \`/restore\`.`);
      await sync.remove(target.record!);
    } else {
      const title = await sync.restore(target, interaction.options.getString("chat", true), interaction.user.id);
      await interaction.editReply(`**${escapeMarkdown(title)}** is coming back. It opens here in a moment.`);
    }
  } catch (error) {
    if (!(error instanceof UserError)) console.error(`/${interaction.commandName} failed:`, error);
    await interaction.editReply(
      error instanceof UserError ? error.message : "Something went wrong. The details are in the bot's log.",
    );
  }
}

type Answer = string | { content: string; components?: ActionRowBuilder<StringSelectMenuBuilder>[]; files?: AttachmentBuilder[] };

/** Menus to change settings. */
interface Panel {
  flags: MessageFlags.IsComponentsV2;
  components: (TextDisplayBuilder | ActionRowBuilder<StringSelectMenuBuilder>)[];
}

/** What to do with the answer to each open question, by the ID of its menu. */
const questions = new Map<string, (value: string) => Promise<Answer>>();

/** Shows a menu, and goes on once something is picked. */
function ask(
  content: string,
  placeholder: string,
  options: { label: string; value: string; description: string }[],
  onPick: (value: string) => Promise<Answer>,
): Answer {
  const id = randomUUID();
  questions.set(id, onPick);
  setTimeout(() => questions.delete(id), QUESTION_MS).unref();
  const menu = new StringSelectMenuBuilder().setCustomId(`${QUESTION_PREFIX}${id}`).setPlaceholder(placeholder).addOptions(options);
  return { content, components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] };
}

export async function answerQuestion(interaction: StringSelectMenuInteraction<"cached">): Promise<void> {
  await interaction.deferUpdate();
  const id = interaction.customId.replace(QUESTION_PREFIX, "");
  const onPick = questions.get(id);
  // Removed at once, so that a second click does not do it twice.
  questions.delete(id);
  const show = (answer: Answer) =>
    interaction.editReply({ components: [], ...(typeof answer === "string" ? { content: answer } : answer) });
  if (!onPick) {
    await show("This question is too old. Use the command again.");
    return;
  }
  try {
    await show("One moment…");
    await show(await onPick(interaction.values[0] ?? ""));
  } catch (error) {
    if (!(error instanceof UserError)) console.error("Could not go on after a question:", error);
    await show(error instanceof UserError ? error.message : "Something went wrong. The details are in the bot's log.");
  }
}

/** Goes on in the folder picked in the command, or the one it was used in. Without one, a menu asks for it. */
async function inFolder(
  { options, user }: ChatInputCommandInteraction<"cached">,
  sync: ChatSync,
  target: Target,
  doIn: (project: Project) => Promise<Answer>,
): Promise<Answer> {
  const projects = foldersFor(sync, user.id);
  const goOn = async (project: Project) => {
    // It can be locked while the menu waits.
    sync.checkFolder(user.id, project.folder);
    return doIn(project);
  };
  if (projects.length === 0) throw new UserError("Link a folder first with `/project add`.");
  const wanted = options.getString("project")?.trim().toLowerCase();
  const only = projects.length === 1 ? projects[0] : undefined;
  const project = wanted ? projects.find(({ name }) => name.toLowerCase() === wanted) : (target.project ?? only);
  if (project) return goOn(project);

  const folders = projects.sort((a, b) => a.name.localeCompare(b.name));
  const more = folders.length > MAX_CHOICES ? ` These are the first ${MAX_CHOICES}. For another one, type its name in \`project\`.` : "";
  return ask(
    `${wanted ? "There is no folder with this name. " : ""}**Which folder?**${more}`,
    "Pick a folder",
    folders.slice(0, MAX_CHOICES).map(({ name, folder }, index) => ({
      label: name.slice(0, MAX_CHOICE_LENGTH),
      value: String(index),
      description: folder.slice(-MAX_CHOICE_LENGTH),
    })),
    (value) => goOn(folders[Number(value)]!),
  );
}

/** A chat that was asked for with /new. */
interface NewChat {
  project: Project;
  user: { id: string; name: string };
  text: string;
  attachments: Awaited<ReturnType<typeof downloadFiles>>;
}

/** The command as another laptop gets it. */
function commandFor(interaction: ChatInputCommandInteraction<"cached">, names: readonly string[]): RelayedCommand {
  const { options, user, commandName, channelId } = interaction;
  const inputs = names.flatMap((name): [string, string][] => {
    const value = options.getString(name);
    return value ? [[name, value]] : [];
  });
  const file = ["new", "queue"].includes(commandName) ? options.getAttachment("file") : null;
  const files = file ? [{ name: file.name, size: file.size, url: file.url, contentType: file.contentType }] : [];
  return { userId: user.id, userName: user.displayName, command: commandName, channelId, inputs: Object.fromEntries(inputs), files };
}

/** Does a command about a chat on the laptop with this name, and returns what to show. */
async function passOn(sync: ChatSync, name: string, command: RelayedCommand): Promise<Answer | Panel> {
  const answer = await askLaptop(sync, name, command);
  if (answer.panel) return panelFrom(answer, sync);
  if (!answer.diff) return answer.text;
  return { content: answer.text, files: [new AttachmentBuilder(Buffer.from(answer.diff), { name: DIFF_FILE })] };
}

async function askLaptop(sync: ChatSync, name: string, command: RelayedCommand): Promise<RelayedAnswer> {
  const relay = relayOf(sync);
  return relay.send(await relay.laptopNamed(name, command.userId), command);
}

function relayOf({ relay }: ChatSync): Relay {
  if (!relay) throw new UserError("This is a chat of another laptop, and your bot is still starting. Try again in a moment.");
  return relay;
}

/** Your own preset for a chat of another laptop, which does not know it. */
function presetFor({ user, channelId }: Pick<StringSelectMenuInteraction, "user" | "channelId">, { name, settings }: Preset): RelayedCommand {
  const values = Object.entries(settings).filter(([, value]) => value !== undefined);
  return { userId: user.id, userName: user.displayName, command: PRESET, channelId, inputs: { name, ...Object.fromEntries(values) }, files: [] };
}

/** The other bot only chooses the texts and options. What a menu does is decided here, so it can never press something for you. */
function panelFrom({ panel = [], settings = {} }: RelayedAnswer, sync: ChatSync): Panel {
  let isWhole = false;
  const components = panel.flatMap((component): Panel["components"] => {
    const { type, content, components: [menu] = [] } = component as { type?: number; content?: unknown; components?: APIStringSelectComponent[] };
    if (type === ComponentType.TextDisplay && typeof content === "string") return [new TextDisplayBuilder().setContent(content)];
    const prefix = [PANEL_PREFIX, SINGLE_PREFIX].find((start) => menu?.custom_id?.startsWith(start));
    const setting = ALL_SETTINGS.find((name) => menu?.custom_id === `${prefix}${name}`);
    if (type !== ComponentType.ActionRow || menu?.type !== ComponentType.StringSelect || !setting) return [];
    isWhole ||= prefix === PANEL_PREFIX;
    const { placeholder, options, disabled } = menu;
    const safe = new StringSelectMenuBuilder({ custom_id: `${prefix}${setting}`, placeholder, options, disabled });
    return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(safe)];
  });
  if (isWhole) components.splice(1, 0, ...presetMenu(sync, sync.catalogOf({}), settings));
  return { flags: MessageFlags.IsComponentsV2, components };
}

/** Does what the bot of another laptop asks for someone with access, with the same checks as for a command here. */
export async function runRelayed(command: RelayedCommand, sync: ChatSync): Promise<RelayedAnswer> {
  const { userId, channelId, inputs } = command;
  const isPreset = command.command === PRESET;
  const values = Object.fromEntries(ALL_SETTINGS.map((setting) => [setting, inputs[setting]]));
  const answer = isPreset
    ? await usePreset(sync, targetOf(sync, channelId, userId), userId, { name: inputs["name"] ?? "", settings: values })
    : await runForGuest(command, sync);
  if (typeof answer === "string") return { text: answer };
  if ("flags" in answer) {
    const panel = answer.components.map((component) => component.toJSON());
    // Everyone uses their own presets, so these are left out with their title.
    const presets = panel.findIndex((component) => JSON.stringify(component).includes(`"${PANEL_PREFIX}${PRESET}"`));
    if (presets > 0) panel.splice(presets - 1, 2);
    const target = targetOf(sync, channelId, userId);
    return { text: "Done.", panel, settings: valuesOf(sync.catalogOf(target), sync.settingsOf(target)) };
  }
  if (answer.components?.length) return { text: "Something is missing. Use the command again, and fill in its options." };
  const diff = answer.files?.[0]?.attachment;
  return { text: answer.content, ...(diff instanceof Buffer && { diff: diff.toString() }) };
}

function runForGuest({ userId, userName, command, channelId, inputs, files }: RelayedCommand, sync: ChatSync): Promise<Answer | Panel> {
  return new Promise((resolve, reject) => {
    const interaction = {
      channelId,
      commandName: command,
      user: { id: userId, displayName: userName },
      options: {
        // It is for this laptop, so it is never passed on again.
        getString: (name: string) => (name === "person" ? OWN_LAPTOP : (inputs[name] ?? null)),
        getAttachment: () => files[0] ?? null,
        getSubcommand: () => null,
      },
      deferReply: async () => {},
      // The first answer is passed on, because the chat can be gone when the command is done.
      editReply: async (answer: Answer | Panel) => resolve(answer),
    };
    runChatCommand(interaction as unknown as ChatInputCommandInteraction<"cached">, sync).catch(reject);
  });
}

/** False when /new or /changes names another place than the chat it is used in. */
function isAboutChat({ commandName, options }: ChatInputCommandInteraction<"cached"> | AutocompleteInteraction<"cached">): boolean {
  if (commandName === "new") return !options.getString("project") && !options.getString("person");
  return commandName !== "changes" || !options.getString("project");
}

/** Starts a chat in the same folder as this chat of another laptop. */
async function startBeside(interaction: ChatInputCommandInteraction<"cached">, sync: ChatSync, name: string): Promise<Answer> {
  const relay = relayOf(sync);
  const laptop = await relay.laptopNamed(name, interaction.user.id);
  const command = commandFor(interaction, ["message", "preset"]);
  // An older bot asks which of its presets to use, and a question cannot be passed on.
  if (laptop.presets.length > 1) command.inputs["preset"] ??= NO_PRESET;
  return (await relay.send(laptop, command)).text;
}

/** Starts the chat. Only in a start-here, it first asks whose laptop it is for when there are several. */
async function startChat(interaction: ChatInputCommandInteraction<"cached">, sync: ChatSync, target: Target): Promise<Answer> {
  const person = interaction.options.getString("person")?.trim();
  const isMine = person === OWN_LAPTOP || person?.toLowerCase() === sync.laptopName.toLowerCase();
  if (isMine || (!person && !sync.isStartHere(interaction.channelId))) return startHere(interaction, sync, target);
  const others = (await sync.relay?.laptopsFor(interaction.user.id)) ?? [];
  if (!person && others.length === 0) return startHere(interaction, sync, target);
  if (person) {
    const laptop = others.find(({ botId, name }) => botId === person || name.toLowerCase() === person.toLowerCase());
    if (!laptop) throw new UserError("You have no access to a laptop with this name. Pick one from the list in `person`.");
    return startElsewhere(interaction, sync, laptop);
  }
  return ask(
    "**Whose laptop is this for?**",
    "Pick a laptop",
    [
      { label: sync.laptopName.slice(0, MAX_CHOICE_LENGTH), value: OWN_LAPTOP, description: "Yours" },
      ...others.slice(0, MAX_CHOICES - 1).map(({ name, botId, folders }) => ({
        label: name.slice(0, MAX_CHOICE_LENGTH),
        value: botId,
        description: folders.map((folder) => folder.name).join(", ").slice(0, MAX_CHOICE_LENGTH) || "No folders",
      })),
    ],
    (value) => {
      const laptop = others.find(({ botId }) => botId === value);
      return laptop ? startElsewhere(interaction, sync, laptop) : startHere(interaction, sync, target);
    },
  );
}

/** Asks for the folder and the preset of another laptop, and passes the command on to it. */
async function startElsewhere(interaction: ChatInputCommandInteraction<"cached">, sync: ChatSync, laptop: SeenLaptop): Promise<Answer> {
  const { folders, presets, name } = laptop;
  if (folders.length === 0) throw new UserError(`**${name}** has no folders yet.`);
  const command = commandFor(interaction, ["message", "preset"]);
  const wanted = interaction.options.getString("project")?.trim().toLowerCase();
  const send = async (project: string, preset?: string): Promise<Answer> =>
    (await sync.relay!.send(laptop, { ...command, inputs: { ...command.inputs, project, ...(preset && { preset }) } })).text;
  const withPreset = async (project: string): Promise<Answer> => {
    // With one preset, the other laptop uses it by itself.
    if (command.inputs["preset"] || presets.length <= 1) return send(project);
    const options = presets.slice(0, MAX_CHOICES - 1).map((preset) => ({ label: preset, value: preset, description: `A preset of ${name}`.slice(0, 100) }));
    const none = { label: "No preset", value: NO_PRESET, description: "Start with the settings for new chats of that laptop" };
    return ask(`**Which preset of ${escapeMarkdown(name)} should this chat start with?**`, "Pick a preset", [...options, none], (value) => send(project, value));
  };
  const found = folders.find((folder) => folder.name.toLowerCase() === wanted) ?? (folders.length === 1 ? folders[0] : undefined);
  if (found) return withPreset(found.name);
  return ask(
    `**Which folder of ${escapeMarkdown(name)}?**`,
    "Pick a folder",
    folders.slice(0, MAX_CHOICES).map((folder, index) => ({
      label: folder.name.slice(0, MAX_CHOICE_LENGTH),
      value: String(index),
      description: (folder.repository ?? "Folder").slice(0, MAX_CHOICE_LENGTH),
    })),
    (value) => withPreset(folders[Number(value)]!.name),
  );
}

/** Starts the chat on this laptop, after asking for the folder and the preset when they are not clear. */
async function startHere(interaction: ChatInputCommandInteraction<"cached">, sync: ChatSync, target: Target): Promise<Answer> {
  const { options, user } = interaction;
  const picked = options.getString("preset")?.trim();
  // Checked before anything is asked.
  if (picked) startWith(sync, user.id, picked);
  const file = options.getAttachment("file");
  const text = options.getString("message")?.trim() || (file ? `See ${file.name}` : "");
  const attachments = await downloadFiles(file ? [file] : []);
  return inFolder(interaction, sync, target, async (project) => {
    const chat = { project, user: { id: user.id, name: user.displayName }, text, attachments };
    const presets = sync.presets.list();
    if (picked) return begin(sync, chat, startWith(sync, user.id, picked));
    if (presets.length <= 1) return begin(sync, chat, presets[0] ? startWithOnly(sync, user.id, presets[0].name) : {});
    // Inside a folder, /new never asks anything.
    if (target.project) return `${await begin(sync, chat, {})}\n-# It has the settings for new chats. To start with a preset, use \`/new preset:\`.`;
    const catalog = sync.catalogOf({});
    return ask(
      "**Which preset should this chat start with?** It starts when you pick one.",
      "Pick a preset",
      [
        ...presets.slice(0, MAX_CHOICES - 1).map((preset) => ({
          label: preset.name,
          value: `${PRESET}:${preset.name}`,
          description: describePreset(preset, catalog).slice(0, MAX_CHOICE_LENGTH) || "Empty",
        })),
        { label: "No preset", value: NO_PRESET, description: "Start with the settings for new chats" },
      ],
      (value) => begin(sync, chat, value === NO_PRESET ? {} : startWith(sync, user.id, value.replace(`${PRESET}:`, ""))),
    );
  });
}
async function begin(sync: ChatSync, { project, user, text, attachments }: NewChat, start: Start): Promise<string> {
  const id = await sync.newChat(project, user, text, attachments, start);
  return text ? `The agent started in <#${id}>.` : `<#${id}> is ready. The agent starts with your first message there.`;
}

/** The settings of a preset for a new chat. Someone who may not press Allow gets them without skipping requests. */
function startWith(sync: ChatSync, userId: string, name: string): Start {
  const isNone = name.toLowerCase() === NO_PRESET && !sync.presets.list().some((preset) => preset.name.toLowerCase() === NO_PRESET);
  if (isNone) return {};
  const preset = sync.presets.get(name);
  const catalog = sync.catalogOf({});
  const applied = applyPreset(preset, catalog, sync.settingsOf({}));
  const settings = sync.access.canApprove(userId) ? applied.settings : withRequests(applied.settings);
  const used = describePreset({ name: preset.name, settings: valuesOf(catalog, settings) }, catalog);
  const skipped = applied.skipped.map((setting) => SETTINGS[setting]).join(", ");
  const rest = skipped ? `\n-# Not used: ${skipped}. You can choose it here with \`/settings\` once the agent has started.` : "";
  return { settings, note: `🎛️ This chat uses the preset **${escapeMarkdown(preset.name)}**: ${used}${rest}` };
}

/** Nobody picked this one, so a problem with it does not stop the chat. */
function startWithOnly(sync: ChatSync, userId: string, name: string): Start {
  try {
    return startWith(sync, userId, name);
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    return { note: `⚠️ ${error.message} This chat starts with the settings for new chats instead.` };
  }
}

async function runAccess({ options }: ChatInputCommandInteraction<"cached">, sync: ChatSync): Promise<string> {
  const { access } = sync;
  const command = options.getSubcommand();
  if (command === "list") {
    const guests = access.guests().map(({ userId, canApprove }) => `<@${userId}>${canApprove ? " (can also press Allow)" : ""}`);
    return guests.length > 0
      ? `These people can give commands to this laptop:\n${guests.join("\n")}`
      : "Only you can give commands to this laptop. Add someone with `/access give`.";
  }

  const person = options.getUser("person", true);
  if (command === "remove") {
    await access.remove(person.id);
    return `<@${person.id}> can no longer give commands to this laptop.`;
  }
  if (person.bot) throw new UserError("A bot cannot get access.");
  if (access.isOwner(person.id)) throw new UserError("This person is an owner of this laptop and can already do everything.");
  const canApprove = options.getBoolean("can-approve") ?? false;
  const bots = (await sync.relay?.laptopsOf(person.id)) ?? [];
  await access.give(person.id, canApprove, bots[0]?.botId);
  return [
    `<@${person.id}> can now give commands to this laptop. They can read everything in the linked projects through an agent.`,
    canApprove
      ? "They can also press Allow, so an agent can do anything on this laptop for them."
      : "They cannot press Allow or turn off permission requests. You do that yourself.",
    bots[0]
      ? `They can use their own bot for it, <@${bots[0].botId}> of **${bots[0].name}**: \`/new\` in \`start-here\` then asks whose laptop it is for.`
      : `They have no laptop in the general view, so they use the commands of this bot.${
          sync.accountLink ? ` They add them to their account once: ${sync.accountLink}` : ""
        } Once their own laptop is there, use this command again, so that they can use their own bot.`,
  ].join("\n");
}

/** Opens the panel from the Settings button of a chat. */
export async function openSettings(interaction: ButtonInteraction<"cached">, sync: ChatSync): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    await interaction.editReply(settingsPanel(sync, targetOf(sync, interaction.channelId, interaction.user.id)));
  } catch (error) {
    if (!(error instanceof UserError)) throw error;
    await interaction.editReply(error.message);
  }
}

/** Changes the settings if this person may. Skipping permission requests is the same as pressing Allow. */
async function apply(sync: ChatSync, target: Target, userId: string, settings: Settings): Promise<void> {
  if (!target.record && !sync.access.isOwner(userId)) {
    throw new UserError("Only the owner of this laptop can change what new chats start with.");
  }
  const { mode, permissions } = sync.settingsOf(target);
  const isChanged = settings.mode !== mode || settings.permissions !== permissions;
  if (isChanged && !asksFirst(settings) && !sync.access.canApprove(userId)) {
    throw new UserError("Only someone who can press Allow can choose Assisted permissions, Allow all or Autopilot.");
  }
  await sync.applySettings(target, settings);
}

/** `elsewhere` is the other laptop when this is one of its chats. The presets are always those of this laptop. */
async function runPreset(interaction: ChatInputCommandInteraction<"cached">, sync: ChatSync, elsewhere?: string): Promise<Answer | Panel> {
  const command = interaction.options.getSubcommand();
  const catalog = sync.catalogOf({});
  if (command === "list") {
    const lines = sync.presets.list().map((preset) => `**${escapeMarkdown(preset.name)}**: ${describePreset(preset, catalog)}`);
    return lines.join("\n").slice(0, 2000) || "No presets yet. Save the settings of a chat with `/preset save`.";
  }

  const name = interaction.options.getString("name", true);
  if (command === "delete") return `**${escapeMarkdown(await sync.presets.delete(name))}** is deleted.`;

  const target = elsewhere ? {} : targetOf(sync, interaction.channelId, interaction.user.id);
  if (command === "use") {
    const preset = sync.presets.get(name);
    return elsewhere ? passOn(sync, elsewhere, presetFor(interaction, preset)) : usePreset(sync, target, interaction.user.id, preset);
  }

  let values = valuesOf(sync.catalogOf(target), sync.settingsOf(target));
  if (elsewhere) {
    const answer = await askLaptop(sync, elsewhere, { ...commandFor(interaction, []), command: "settings" });
    if (!answer.settings) throw new UserError(answer.text);
    values = answer.settings;
  }
  const isReplaced = await sync.presets.save(name, values);
  const preset = sync.presets.get(name);
  const text = `**${escapeMarkdown(preset.name)}** is ${isReplaced ? "replaced" : "saved"}: ${describePreset(preset, sync.catalogOf(target))}`;
  return `${text}\nUse it in any chat with \`/preset use\` or \`/settings\`.`;
}

async function usePreset(sync: ChatSync, target: Target, userId: string, preset: Preset) {
  const { settings, skipped } = applyPreset(preset, sync.catalogOf(target), sync.settingsOf(target));
  await apply(sync, target, userId, settings);
  if (skipped.length === 0) return settingsPanel(sync, target);
  return settingsPanel(sync, target, `Not used here: ${skipped.map((setting) => SETTINGS[setting]).join(", ")}.`);
}

/** Changes the setting picked in a menu of the panel, and shows the panel again. */
export async function changeFromPanel(interaction: StringSelectMenuInteraction<"cached">, sync: ChatSync): Promise<void> {
  await interaction.deferUpdate();
  const isSingle = interaction.customId.startsWith(SINGLE_PREFIX);
  const setting = interaction.customId.replace(isSingle ? SINGLE_PREFIX : PANEL_PREFIX, "");
  const input = interaction.values[0] ?? "";
  try {
    const elsewhere = sync.otherChatAt(interaction.channelId);
    if (elsewhere) {
      await changeElsewhere(interaction, sync, elsewhere, setting, isSingle);
      return;
    }
    const target = targetOf(sync, interaction.channelId, interaction.user.id);
    if (setting === PRESET) {
      await interaction.editReply(await usePreset(sync, target, interaction.user.id, sync.presets.get(input)));
      return;
    }
    if (!isSetting(setting)) return;
    try {
      const settings = change(setting, input, sync.catalogOf(target), sync.settingsOf(target));
      await apply(sync, target, interaction.user.id, settings);
    } finally {
      await interaction.editReply(isSingle ? singlePanel(sync, target, setting) : settingsPanel(sync, target));
    }
  } catch (error) {
    if (!(error instanceof UserError)) console.error("Could not change a setting:", error);
    await interaction.followUp({
      content: error instanceof UserError ? error.message : "Something went wrong. The details are in the bot's log.",
      flags: MessageFlags.Ephemeral,
    });
  }
}

/** The same in a chat of another laptop. */
async function changeElsewhere(
  interaction: StringSelectMenuInteraction<"cached">,
  sync: ChatSync,
  laptop: string,
  setting: string,
  isSingle: boolean,
): Promise<void> {
  const { user, channelId, values, message } = interaction;
  const [input = ""] = values;
  try {
    let command: RelayedCommand;
    if (setting === PRESET) command = presetFor(interaction, sync.presets.get(input));
    else if (isSetting(setting)) {
      const name = isSingle ? SETTING_COMMANDS[setting] : "settings";
      command = { userId: user.id, userName: user.displayName, command: name, channelId, inputs: { [setting]: input }, files: [] };
    } else return;
    const answer = await askLaptop(sync, laptop, command);
    if (!answer.panel) throw new UserError(answer.text);
    await interaction.editReply(panelFrom(answer, sync));
  } catch (error) {
    // Nothing changed, so the menus show again what they did.
    await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: message.components });
    throw error;
  }
}

/** One menu per setting. Menus that have nothing to choose for this model are turned off. */
export function settingsPanel(sync: ChatSync, target: Target, note = "") {
  const settings = sync.settingsOf(target);
  const catalog = sync.catalogOf(target);
  const title = target.record
    ? "**Settings of this chat**"
    : `**Settings for new chats on this laptop**\nThe agent can only be chosen inside a chat.${
        settings.permissions === ALLOW_ALL ? "\n⚠️ **Allow all is on.** New chats run commands and change files without asking." : ""
      }`;
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [
      new TextDisplayBuilder().setContent(note ? `${title}\n${note}` : title),
      ...presetMenu(sync, catalog, valuesOf(catalog, settings)),
      ...ALL_SETTINGS.flatMap((setting) => {
        const isLong = setting === "model" && choicesFor(setting, catalog, settings).length > MAX_CHOICES;
        return [
          new TextDisplayBuilder().setContent(`${SETTINGS[setting]}${isLong ? " (every model: `/model model:`)" : ""}`),
          settingMenu(PANEL_PREFIX, setting, catalog, settings),
        ];
      }),
    ],
  };
}

/** The menu of one setting, for its own command. */
function singlePanel(sync: ChatSync, target: Target, setting: Setting) {
  const settings = sync.settingsOf(target);
  const catalog = sync.catalogOf(target);
  const count = choicesFor(setting, catalog, settings).length;
  const needsModel = !settings.model && (setting === "thinking" || setting === "context");
  const nothing = needsModel
    ? "Choose a model first with `/model`."
    : setting === "agent" && !target.record
      ? "The agent can only be chosen inside a chat."
      : "There is nothing else to choose here.";
  const notes = [
    `**${SETTINGS[setting]} ${target.record ? "of this chat" : "for new chats on this laptop"}**`,
    ...(count <= 1 ? [nothing] : []),
    ...(count > MAX_CHOICES ? [`These are the first ${MAX_CHOICES}. For another one, type its name in \`${setting}\`.`] : []),
    ...(!target.record && setting === "permissions" && settings.permissions === ALLOW_ALL
      ? ["⚠️ New chats run commands and change files without asking."]
      : []),
  ];
  return {
    flags: MessageFlags.IsComponentsV2 as const,
    components: [new TextDisplayBuilder().setContent(notes.join("\n")), settingMenu(SINGLE_PREFIX, setting, catalog, settings)],
  };
}

function settingMenu(prefix: string, setting: Setting, catalog: Catalog, settings: Settings) {
  const choices = choicesFor(setting, catalog, settings);
  const current = describe(setting, catalog, settings);
  const menu = new StringSelectMenuBuilder().setCustomId(`${prefix}${setting}`).setPlaceholder(current);
  if (choices.length > 1) menu.addOptions(toOptions(choices, current));
  else menu.setDisabled(true).addOptions({ label: current.slice(0, MAX_CHOICE_LENGTH), value: "none" });
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}

function presetMenu(sync: ChatSync, catalog: Catalog, values: Values) {
  const presets = sync.presets.list();
  if (presets.length === 0) return [];
  const active = presets.find((preset) => isActive(preset, values));
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${PANEL_PREFIX}${PRESET}`)
    .setPlaceholder("Pick a preset")
    .addOptions(
      presets.map((preset) => ({
        label: preset.name,
        value: preset.name,
        description: describePreset(preset, catalog).slice(0, MAX_CHOICE_LENGTH) || "Empty",
        default: preset === active,
      })),
    );
  return [
    new TextDisplayBuilder().setContent("Preset"),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
  ];
}

/** Discord shows at most 25 options, so the current one is always kept. */
function toOptions(choices: Choice[], current: string) {
  const currentChoice = choices.find(({ label }) => label === current);
  const shown = choices.slice(0, MAX_CHOICES);
  if (currentChoice && !shown.includes(currentChoice)) shown[shown.length - 1] = currentChoice;
  return shown.map((choice) => ({
    label: choice.label.slice(0, MAX_CHOICE_LENGTH),
    value: idOf(choice),
    default: choice === currentChoice,
  }));
}

/** What Discord sends back for a choice. Long values are replaced by the label, which is understood too. */
function idOf({ value, label }: Choice): string {
  return value.length <= MAX_CHOICE_LENGTH ? value : label.slice(0, MAX_CHOICE_LENGTH);
}

/** The folders that this person may use. */
function foldersFor(sync: ChatSync, userId: string): Project[] {
  return sync.projects.filter(({ folder }) => sync.mayUse(userId, folder));
}

function targetOf(sync: ChatSync, channelId: string, userId: string, isAnywhere = false): Target {
  const target = sync.target(channelId) ?? (isAnywhere ? {} : null);
  if (!target) {
    throw new UserError("This channel is of another laptop. Use this in a chat, or in your own `start-here`.");
  }
  sync.checkFolder(userId, target.record?.folder ?? target.project?.folder);
  if (!sync.connected) throw new UserError("Open VS Code on the PC, then try again.");
  return target;
}

function isSetting(name: string): name is Setting {
  return name in SETTINGS;
}
