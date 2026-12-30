import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { folderLine, folderTitle, lettersFor, startHereName } from "./names.ts";
import type { StartMessage } from "./start-here.ts";
import { readList, writeList } from "./storage.ts";

export interface Project {
  name: string;
  folder: string;
  /** Its category in Discord. The channels in it are its chats. */
  categoryId?: string;
  /** Used instead when the laptop is one category: its line there. Its chats are right below it, or threads in it. */
  channelId?: string;
  /** Only the owner of the laptop sees and uses it, whatever access others have. */
  locked?: boolean;
}

/** A chat's channel, and the folder it belongs to. */
export interface ChatChannel {
  channelId: string;
  folder?: string;
}

/** Where this laptop is in the server: its channel for commands, and its category when it is one category. */
export interface Heading {
  categoryId?: string;
  channelId: string | null;
  /** Shown before the names of its folders. A laptop that is one category has its whole name above them instead. */
  letters?: string;
  /** The message in that channel with the commands and presets. */
  guideId?: string;
  /** The message in that channel with the folders and chats, and whether it was closed with its button. */
  mapId?: string;
  mapClosed?: boolean;
}

export interface ChannelMessage {
  id: string;
  createdAt: number;
  authorId: string;
  isBot: boolean;
  /** Discord's own notes, such as the one about a pin. */
  isSystem: boolean;
  isPinned: boolean;
  title: string;
  /** What the message is made of, when it has components. */
  components?: () => object[];
}

/** What the bot needs from Discord's channels. */
export interface Channels {
  exists(id: string): boolean;
  nameOf(id: string): string | undefined;
  /** The channels with this name. */
  named(name: string): string[];
  /** Every category of the server, in the order Discord shows them. */
  categories(): string[];
  /** The channels of a category, in the order Discord shows them. */
  channelsIn(categoryId: string): string[];
  createCategory(name: string): Promise<string>;
  /** Without a category, Discord shows the channel above all categories. */
  createChannel(categoryId: string | null, name: string, topic: string): Promise<string>;
  /** Returns the ID of the new message. */
  post(channelId: string, message: StartMessage): Promise<string>;
  /** Returns false when the message was deleted, also when Discord cannot change it into this kind of message. */
  edit(channelId: string, messageId: string, message: StartMessage): Promise<boolean>;
  /** The pinned messages of a channel. The latest pin is first. */
  pinsIn(channelId: string): Promise<string[]>;
  /** Pins a message, or makes it the latest pin. Returns false when the bot may not. */
  pin(channelId: string, messageId: string): Promise<boolean>;
  /** The channel with this topic. The oldest one, when there are several. */
  withTopic(topic: string): string | undefined;
  /** The start-here channels of all laptops, except those that not everyone can see. */
  startHeres(): { id: string; laptop: string; letters?: string }[];
  /** Puts a channel above all others that are in no category. */
  placeFirst(id: string): Promise<void>;
  /** The latest messages of a channel. `title` is the start of the first text in it. */
  messagesIn(channelId: string, limit: number, before?: string): Promise<ChannelMessage[]>;
  /** Deletes messages of anyone. Returns false, and deletes nothing, when the bot may not. */
  removeMessages(channelId: string, messageIds: readonly string[]): Promise<boolean>;
  /** Deletes a message. Returns false when the bot may not. */
  removeMessage(channelId: string, messageId: string): Promise<boolean>;
  /** Lets only these people and the bot write in a category or channel, and see it when it is hidden. Returns false when the bot may not change that. */
  setWriters(id: string, userIds: readonly string[], isHidden?: boolean): Promise<boolean>;
  /** Lets everyone see a category or channel again that was hidden. Returns false when the bot may not change that. */
  show(id: string): Promise<boolean>;
  rename(id: string, name: string): Promise<void>;
  move(id: string, categoryId: string | null): Promise<void>;
  /** Deletes a channel with its messages. Only for a removed chat, and for a folder that is shown in another way. */
  remove(id: string): Promise<void>;
  /** Puts all categories, or all channels of one category, in this order. */
  arrange(ids: string[]): Promise<void>;
}

/** A mistake in a command. Its message is shown to the person who sent it. */
export class UserError extends Error {}

/** Topics of a laptop's channels. They also tell the bots of other laptops to leave a channel alone. */
export const CHAT_TOPIC = "Agent chat on ";
export const COMMANDS_TOPIC = "Commands for ";

const MAX_NAME_LENGTH = 100;
/** The most channels Discord allows in a category. */
const MAX_CHANNELS = 50;

export class ProjectStore {
  /** How this laptop is shown: as one category with everything in it, or with a category for each folder. */
  oneCategory = false;
  /** True when each chat is a thread in its folder's line. The laptop is then one category. */
  chatsAsThreads = false;
  /** The letters chosen in .env, instead of the ones from the laptop's name. */
  chosenLetters: string | undefined;
  readonly #file: string;
  #projects: Project[];
  #heading: Heading | undefined;
  #saving: Promise<void> = Promise.resolve();

  private constructor(file: string, projects: Project[], heading?: Heading) {
    this.#file = file;
    this.#projects = projects;
    this.#heading = heading;
  }

  static async open(file: string): Promise<ProjectStore> {
    const [heading] = await readList<Heading>(join(dirname(file), "heading.json"), "heading");
    return new ProjectStore(file, await readList<Project>(file, "projects"), heading);
  }

  get heading(): Heading | undefined {
    return this.#heading;
  }

  async saveHeading(heading: Heading): Promise<void> {
    // Known at once, so that two changes at the same time do not undo each other.
    this.#heading = heading;
    const file = join(dirname(this.#file), "heading.json");
    this.#saving = this.#saving.catch(() => {}).then(() => writeList(file, "heading", [heading]));
    await this.#saving;
  }

  /** Reads the folders again after add-folder.cmd changed the file. */
  async reload(): Promise<void> {
    this.#projects = await readList<Project>(this.#file, "projects");
  }

  list(): readonly Project[] {
    return this.#projects;
  }

  find(folder: string): Project | undefined {
    return this.#projects.find((project) => project.folder === folder);
  }

  async save(project: Project): Promise<void> {
    const projects = [...this.#projects.filter((p) => p.folder !== project.folder), project];
    await writeList(this.#file, "projects", projects);
    this.#projects = projects;
  }

  async remove(folder: string): Promise<void> {
    const projects = this.#projects.filter((project) => project.folder !== folder);
    await writeList(this.#file, "projects", projects);
    this.#projects = projects;
  }
}

/** Links a folder and shows it. Running it again for the same folder creates only what is missing. */
export async function linkProject(
  store: ProjectStore,
  channels: Channels,
  folderInput: string,
  nameInput?: string | null,
): Promise<{ project: Project; alreadyLinked: boolean }> {
  const folder = await resolveFolder(folderInput);
  const known = store.find(folder);
  if (known && isShown(store, channels, known)) return { project: known, alreadyLinked: true };

  const name = known?.name ?? (nameInput?.trim() || basename(folder) || folder).slice(0, MAX_NAME_LENGTH);
  const project = await showFolder(store, channels, { ...known, name, folder });
  await arrangeLaptop(store, channels);
  return { project, alreadyLinked: false };
}

/** Takes a folder out of Discord, after its chats are gone. Its category stays when something else is still in it. */
export async function unlinkProject(store: ProjectStore, channels: Channels, project: Project): Promise<void> {
  await store.remove(project.folder);
  const place = placeOf(store, project);
  if (place && channels.exists(place) && channels.channelsIn(place).length === 0) await channels.remove(place);
}

/** Saves a folder without Discord. The bot shows it later. Returns false when it was already saved. */
export async function saveFolder(store: ProjectStore, input: string): Promise<boolean> {
  const folder = await resolveFolder(input);
  if (store.find(folder)) return false;
  await store.save({ name: (basename(folder) || folder).slice(0, MAX_NAME_LENGTH), folder });
  return true;
}

/** Makes what this laptop is missing in Discord. A folder deleted there stays gone until it is linked again. */
export async function prepareLaptop(store: ProjectStore, channels: Channels, laptopName: string): Promise<void> {
  const title = `💻 ${laptopName}`.slice(0, MAX_NAME_LENGTH);
  await prepareLetters(store, channels, laptopName);
  await prepareStart(store, channels, laptopName, title);
  for (const project of store.list()) await prepareFolder(store, channels, project);
  if (!store.oneCategory) await removeLaptopCategory(store, channels);
  await arrangeLaptop(store, channels);
  // Last, because Discord may refuse to rename for some minutes.
  const categoryId = store.heading?.categoryId;
  if (categoryId && channels.nameOf(categoryId) !== title) await channels.rename(categoryId, title);
  await showLetters(store, channels);
}

/** Keeps the letters it has, unless they were changed or another laptop in the server has them too. */
async function prepareLetters(store: ProjectStore, channels: Channels, laptopName: string): Promise<void> {
  const { letters: before, ...heading } = store.heading ?? { channelId: null };
  let letters: string | undefined;
  if (!store.oneCategory) {
    const options = lettersFor(laptopName, store.chosenLetters);
    const isFree = (option: string) => channels.named(startHereName(option)).every((id) => id === heading.channelId);
    letters = before && options.includes(before) && isFree(before) ? before : (options.find(isFree) ?? options[0]);
  }
  if (letters !== before) await store.saveHeading({ ...heading, ...(letters && { letters }) });
}

/** Puts the letters in names from before. A name that someone changed in Discord stays. */
async function showLetters(store: ProjectStore, channels: Channels): Promise<void> {
  const { channelId, letters } = store.heading!;
  const wanted = new Map<string, string>();
  if (channelId && /^(\S+-)?start-here$/.test(channels.nameOf(channelId) ?? "")) wanted.set(channelId, startHereName(letters));
  for (const { name, categoryId } of store.list()) {
    const current = (categoryId && channels.nameOf(categoryId)) || "";
    const [, before] = /^📁 (\S+) · /u.exec(current) ?? [];
    if (current && [folderTitle(name), folderTitle(name, before)].includes(current)) wanted.set(categoryId!, folderTitle(name, letters));
  }
  for (const [id, name] of wanted) {
    if (channels.nameOf(id) === name) continue;
    await channels
      .rename(id, name)
      .catch((error) => console.error(`Could not rename ${name}:`, error instanceof Error ? error.message : error));
  }
}

/** Puts start-here above the folders, or in the category of a laptop that is one category. */
async function prepareStart(store: ProjectStore, channels: Channels, laptopName: string, title: string): Promise<void> {
  let heading: Heading = store.heading ?? { channelId: null };
  if (store.oneCategory && !(heading.categoryId && channels.exists(heading.categoryId))) {
    heading = { ...heading, categoryId: await channels.createCategory(title) };
    await store.saveHeading(heading);
  }
  const { categoryId, channelId } = heading;
  const parent = (store.oneCategory && categoryId) || null;
  if (!channelId || !channels.exists(channelId)) {
    const topic = `${COMMANDS_TOPIC}${laptopName}`;
    await store.saveHeading({ ...heading, channelId: await channels.createChannel(parent, startHereName(heading.letters), topic) });
    return;
  }
  const isInCategory = Boolean(categoryId) && channels.channelsIn(categoryId!).includes(channelId);
  if (isInCategory !== store.oneCategory) await channels.move(channelId, parent);
}

/** Only when it is empty. Chats that are still in it move to their folder first, and the next start removes it. */
async function removeLaptopCategory(store: ProjectStore, channels: Channels): Promise<void> {
  const { categoryId, ...heading } = store.heading ?? { channelId: null };
  if (!categoryId || channels.channelsIn(categoryId).length > 0) return;
  if (channels.exists(categoryId)) await channels.remove(categoryId);
  await store.saveHeading(heading);
}

/** Shows a new folder, and changes one that was shown in the other way. */
async function prepareFolder(store: ProjectStore, channels: Channels, project: Project): Promise<void> {
  const { categoryId, channelId } = project;
  const before = store.oneCategory ? categoryId : channelId;
  // Without its place from before, someone deleted the folder in Discord.
  if (!placeOf(store, project) && (!before || channels.exists(before))) {
    project = await showFolder(store, channels, project);
  }
  if (!before || !placeOf(store, project)) return;
  if (store.oneCategory && channels.exists(before)) {
    // What does not fit stays in the folder's category, which is then tried again at the next start.
    const laptop = laptopCategory(store, channels);
    for (const id of channels.channelsIn(before)) {
      if (!hasRoom(channels, laptop)) return;
      await channels.move(id, laptop);
    }
  }
  if (channels.exists(before)) await channels.remove(before);
  const { categoryId: _category, channelId: _channel, ...rest } = project;
  await store.save({ ...rest, ...(store.oneCategory ? { channelId: project.channelId } : { categoryId: project.categoryId }) });
}

async function showFolder(store: ProjectStore, channels: Channels, project: Project): Promise<Project> {
  const { name } = project;
  if (store.oneCategory) {
    const categoryId = laptopCategory(store, channels);
    checkRoom(channels, categoryId);
    const channelId = await channels.createChannel(categoryId, folderLine(name), `${COMMANDS_TOPIC}${name}`);
    project = { ...project, channelId };
  } else {
    project = { ...project, categoryId: await channels.createCategory(folderTitle(name, store.heading?.letters)) };
  }
  await store.save(project);
  return project;
}

/** Where a folder is in Discord: its line, or its category. Undefined when it is new. */
export function placeOf({ oneCategory }: ProjectStore, { categoryId, channelId }: Project): string | undefined {
  return oneCategory ? channelId : categoryId;
}

/** False when the folder is new, or was deleted in Discord. */
export function isShown(store: ProjectStore, channels: Channels, project: Project): boolean {
  const id = placeOf(store, project);
  return id !== undefined && channels.exists(id);
}

/** Keeps the folders of this laptop together, in alphabetical order. Other categories keep theirs. */
export async function arrangeLaptop(store: ProjectStore, channels: Channels): Promise<void> {
  const folders = byName(store).map(({ categoryId }) => categoryId);
  const current = channels.categories();
  const own = [store.heading?.categoryId, ...folders].filter((id): id is string => id !== undefined && current.includes(id));
  const others = current.filter((id) => !own.includes(id));
  const start = current.findIndex((id) => own.includes(id));
  if (start === -1) return;
  const wanted = [...others.slice(0, start), ...own, ...others.slice(start)];
  if (wanted.join() !== current.join()) await channels.arrange(wanted);
}

/** Puts each chat right below its folder's line, when the laptop is one category. */
export async function arrangeChats(store: ProjectStore, channels: Channels, chats: readonly ChatChannel[]): Promise<void> {
  const { heading, oneCategory } = store;
  if (!oneCategory || !heading?.categoryId || !channels.exists(heading.categoryId)) return;
  const current = channels.channelsIn(heading.categoryId);
  const folderOf = new Map(chats.map(({ channelId, folder }) => [channelId, folder]));
  const lines = byName(store).flatMap(({ folder, channelId }) => [
    channelId,
    ...current.filter((id) => folderOf.get(id) === folder),
  ]);
  const known = [heading.channelId, ...lines].filter((id): id is string => Boolean(id) && current.includes(id!));
  const wanted = [...known, ...current.filter((id) => !known.includes(id))];
  if (wanted.join() !== current.join()) await channels.arrange(wanted);
}

function byName(store: ProjectStore): Project[] {
  return [...store.list()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The category that holds the chats of a folder. */
export function categoryOf(store: ProjectStore, channels: Channels, project: Project): string {
  if (!isShown(store, channels, project)) {
    throw new UserError(`**${project.name}** was deleted in Discord. Run \`/project add\` for its folder again.`);
  }
  return store.oneCategory ? laptopCategory(store, channels) : project.categoryId!;
}

/** The same, when it has room for one more chat. */
export function categoryForChat(store: ProjectStore, channels: Channels, project: Project): string {
  const categoryId = categoryOf(store, channels, project);
  checkRoom(channels, categoryId);
  return categoryId;
}

function laptopCategory({ heading }: ProjectStore, channels: Channels): string {
  if (heading?.categoryId && channels.exists(heading.categoryId)) return heading.categoryId;
  throw new UserError("This laptop's category was deleted in Discord. Restart the bot to make a new one.");
}

export function hasRoom(channels: Channels, categoryId: string): boolean {
  return channels.channelsIn(categoryId).length < MAX_CHANNELS;
}

function checkRoom(channels: Channels, categoryId: string): void {
  if (hasRoom(channels, categoryId)) return;
  const name = channels.nameOf(categoryId);
  throw new UserError(`**${name}** has ${MAX_CHANNELS} channels, the most Discord allows. Remove a chat first with \`/remove\`.`);
}

async function resolveFolder(input: string): Promise<string> {
  // "Copy as path" in Windows Explorer puts quotes around the path.
  const path = input.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!isAbsolute(path)) {
    throw new UserError(`Give the full path of the folder, for example \`C:\\dev\\my-app\`. You sent \`${path}\`.`);
  }

  let isFolder: boolean;
  try {
    isFolder = (await stat(path)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new UserError(
      code === "ENOENT" || code === "ENOTDIR"
        ? `This folder does not exist on the PC: \`${path}\``
        : `The PC could not open this folder: \`${path}\``,
    );
  }
  if (!isFolder) throw new UserError(`This is a file, not a folder: \`${path}\``);

  // Gives one spelling per folder, so C:\Dev\App and c:\dev\app\ are the same project.
  return realpath(path);
}
