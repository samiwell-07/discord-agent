import {
  ApplicationIntegrationType,
  InteractionContextType,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord.js";
import type { Command } from "./guide.ts";

type Body = RESTPostAPIChatInputApplicationCommandsJSONBody;

/** What the list needs from Discord. */
export interface CommandsApi {
  /** Replaces the commands of a server, or without one, those that people add to their account. */
  set(commands: readonly Body[], serverId?: string): Promise<readonly Command[]>;
  /** About how many people added the commands to their account. */
  people(): Promise<number>;
}

/** Opens Discord's page that adds a bot's commands to someone's account. */
export function accountLink(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&integration_type=1&scope=applications.commands`;
}

/**
 * The commands of this laptop. Discord shows those of a server to everyone in it, once for each laptop's bot. Those in
 * someone's account are only shown to that person, so the server loses its own once somebody has them.
 */
export class CommandList {
  readonly #api: CommandsApi;
  readonly #serverId: string;
  readonly #personal: readonly Command[];
  #shown: readonly Command[] = [];
  #isPersonal = false;

  private constructor(api: CommandsApi, serverId: string, personal: readonly Command[]) {
    this.#api = api;
    this.#serverId = serverId;
    this.#personal = personal;
  }

  static async open(api: CommandsApi, commands: readonly Body[], serverId: string): Promise<CommandList> {
    const forAccounts = commands.map((command) => ({
      ...command,
      integration_types: [ApplicationIntegrationType.UserInstall],
      contexts: [InteractionContextType.Guild],
    }));
    const personal = await api.set(forAccounts).catch((error) => {
      console.error("Could not offer the commands for accounts:", error instanceof Error ? error.message : error);
      return [];
    });
    const list = new CommandList(api, serverId, personal);
    if (!(await list.check())) list.#shown = await api.set(commands, serverId);
    return list;
  }

  /** The commands that people see now, for links to them. */
  get shown(): readonly Command[] {
    return this.#shown;
  }

  get isPersonal(): boolean {
    return this.#isPersonal;
  }

  /** Returns true when the commands were just taken out of the server. `isUsed` says that someone used one of their own. */
  async check(isUsed = false): Promise<boolean> {
    if (this.#isPersonal || this.#personal.length === 0) return false;
    if (!isUsed && (await this.#api.people().catch(() => 0)) === 0) return false;
    await this.#api.set([], this.#serverId);
    this.#isPersonal = true;
    this.#shown = this.#personal;
    return true;
  }
}
