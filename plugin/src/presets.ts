import { UserError } from "./projects.ts";
import { ALL_SETTINGS, type Catalog, change, choicesFor, type Setting, type Settings, type Values } from "./settings.ts";
import { readList, writeList } from "./storage.ts";

/** Discord shows at most 25 options in a menu. */
const MAX_PRESETS = 25;
const MAX_NAME = 50;

/** The settings of a chat under a name. They are saved as choices, and checked again each time they are used. */
export interface Preset {
  name: string;
  settings: Values;
}

export class PresetStore {
  /** Called after a preset was saved or deleted. */
  onChange: () => void = () => {};
  readonly #file: string;
  #presets: Preset[];

  private constructor(file: string, presets: Preset[]) {
    this.#file = file;
    this.#presets = presets;
  }

  static async open(file: string): Promise<PresetStore> {
    return new PresetStore(file, await readList<Preset>(file, "presets"));
  }

  list(): readonly Preset[] {
    return this.#presets;
  }

  get(name: string): Preset {
    const preset = this.#presets.find((p) => isSameName(p.name, name));
    if (!preset) throw new UserError("There is no preset with this name. See them all with `/preset list`.");
    return preset;
  }

  /** Returns true when a preset with this name was replaced. */
  async save(input: string, settings: Values): Promise<boolean> {
    const name = input.trim();
    if (!name || name.length > MAX_NAME) throw new UserError(`Give the preset a name of up to ${MAX_NAME} characters.`);
    const others = this.#presets.filter((preset) => !isSameName(preset.name, name));
    const isReplaced = others.length < this.#presets.length;
    if (others.length >= MAX_PRESETS) {
      throw new UserError(`You can have ${MAX_PRESETS} presets. Delete one first with \`/preset delete\`.`);
    }
    await this.#write([...others, { name, settings }].sort((a, b) => a.name.localeCompare(b.name)));
    return isReplaced;
  }

  async delete(name: string): Promise<string> {
    const preset = this.get(name);
    await this.#write(this.#presets.filter((p) => p !== preset));
    return preset.name;
  }

  async #write(presets: Preset[]): Promise<void> {
    await writeList(this.#file, "presets", presets);
    this.#presets = presets;
    this.onChange();
  }
}

/** The settings after using a preset, and the parts of it that cannot be used here. */
export function applyPreset(
  preset: Preset,
  catalog: Catalog,
  current: Settings,
): { settings: Settings; skipped: Setting[] } {
  let settings = current;
  const skipped: Setting[] = [];
  for (const setting of ALL_SETTINGS) {
    const value = preset.settings[setting];
    if (value === undefined) continue;
    try {
      settings = change(setting, value, catalog, settings);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      // The effort and context size belong to the model, so nothing is changed without it.
      if (setting === "model") {
        throw new UserError(`The model of **${preset.name}** is no longer available. Choose another one and save the preset again.`);
      }
      skipped.push(setting);
    }
  }
  return { settings, skipped };
}

export function isActive({ settings }: Preset, values: Values): boolean {
  return ALL_SETTINGS.every((setting) => settings[setting] === undefined || settings[setting] === values[setting]);
}

export function describePreset({ settings }: Preset, catalog: Catalog): string {
  const model = settings.model === undefined ? {} : { model: { id: settings.model } };
  return ALL_SETTINGS.flatMap((setting) => {
    const value = settings[setting];
    if (value === undefined) return [];
    const label = choicesFor(setting, catalog, model).find((choice) => choice.value === value)?.label;
    // Agents are only known inside a chat. Elsewhere, the name of the agent's file is used.
    return [label ?? value.split("/").at(-1)!.replace(/(\.agent)?\.md$/, "")];
  }).join(" · ");
}

function isSameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.trim().toLowerCase();
}
