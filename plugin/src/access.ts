import { readList, writeList } from "./storage.ts";

export interface Guest {
  userId: string;
  /** Pressing Allow, and choosing settings that skip permission requests. */
  canApprove: boolean;
  /** The bot of their own laptop, which can pass on their commands. The owner saw it when giving access. */
  botId?: string;
}

/** Who can give commands to this laptop. The owners are set in .env and the guests with /access. */
export class AccessList {
  readonly ownerIds: ReadonlySet<string>;
  readonly #file: string;
  #guests: Guest[];

  private constructor(ownerIds: ReadonlySet<string>, file: string, guests: Guest[]) {
    this.ownerIds = ownerIds;
    this.#file = file;
    this.#guests = guests;
  }

  static async open(ownerIds: ReadonlySet<string>, file: string): Promise<AccessList> {
    return new AccessList(ownerIds, file, await readList<Guest>(file, "guests"));
  }

  guests(): readonly Guest[] {
    return this.#guests;
  }

  isOwner(userId: string): boolean {
    return this.ownerIds.has(userId);
  }

  canUse(userId: string): boolean {
    return this.isOwner(userId) || this.#guests.some((guest) => guest.userId === userId);
  }

  canApprove(userId: string): boolean {
    return this.isOwner(userId) || this.#guests.some((guest) => guest.userId === userId && guest.canApprove === true);
  }

  /** True when the owner accepted this bot for this person. */
  accepts(botId: string, userId: string): boolean {
    return this.#guests.some((guest) => guest.userId === userId && guest.botId === botId);
  }

  async give(userId: string, canApprove: boolean, botId?: string): Promise<void> {
    await this.#write([...this.#guests.filter((guest) => guest.userId !== userId), { userId, canApprove, ...(botId && { botId }) }]);
  }

  async remove(userId: string): Promise<void> {
    await this.#write(this.#guests.filter((guest) => guest.userId !== userId));
  }

  async #write(guests: Guest[]): Promise<void> {
    await writeList(this.#file, "guests", guests);
    this.#guests = guests;
  }
}
