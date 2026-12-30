import { PermissionFlagsBits } from "discord.js";

/** Everything someone needs to write in a chat, also in a new thread. */
export const WRITING = [
  "SendMessages",
  "SendMessagesInThreads",
  "CreatePublicThreads",
  "CreatePrivateThreads",
] as const satisfies readonly (keyof typeof PermissionFlagsBits)[];

/** The same for a folder that nobody else can see. */
export const HIDING = [...WRITING, "ViewChannel"] as const satisfies readonly (keyof typeof PermissionFlagsBits)[];

/** What a channel says about one person, or about everyone. */
export interface Overwrite {
  id: string;
  isPerson: boolean;
  allow: bigint;
  deny: bigint;
}

export interface WritingChange {
  id: string;
  isPerson: boolean;
  /** Null leaves it to what everyone may do. */
  canWrite: boolean | null;
}

/**
 * What has to change in a channel so that only these people can write in it. Everyone else comes last, so that the bot
 * never locks itself out when Discord refuses something halfway. Roles that someone set by hand stay as they are,
 * unless they would still see a hidden channel.
 */
export function writingChanges(
  current: readonly Overwrite[],
  everyoneId: string,
  writerIds: readonly string[],
  names: readonly (typeof HIDING)[number][] = WRITING,
): WritingChange[] {
  const bits = names.reduce((sum, name) => sum | PermissionFlagsBits[name], 0n);
  const known = new Map(current.map((overwrite) => [overwrite.id, overwrite]));
  const isHidden = names.includes("ViewChannel");
  const others = current.filter(
    ({ id, isPerson, allow }) => (isPerson || (isHidden && id !== everyoneId)) && !writerIds.includes(id) && (allow & bits) !== 0n,
  );
  return [
    ...writerIds
      .filter((id) => ((known.get(id)?.allow ?? 0n) & bits) !== bits)
      .map((id) => ({ id, isPerson: true, canWrite: true })),
    ...others.map(({ id, isPerson }) => ({ id, isPerson, canWrite: null })),
    ...(((known.get(everyoneId)?.deny ?? 0n) & bits) === bits ? [] : [{ id: everyoneId, isPerson: false, canWrite: false }]),
  ];
}

/** What has to change so that everyone sees a hidden channel again. Everyone comes first, so that the bot always sees it. */
export function showingChanges(current: readonly Overwrite[], everyoneId: string): Overwrite[] {
  const { ViewChannel } = PermissionFlagsBits;
  return [
    ...current.filter(({ id, deny }) => id === everyoneId && (deny & ViewChannel) !== 0n),
    ...current.filter(({ isPerson, allow }) => isPerson && (allow & ViewChannel) !== 0n),
  ];
}
