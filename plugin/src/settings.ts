import type { ConfigPropertySchema, ModelSelection, SessionModelInfo } from "@microsoft/agent-host-protocol";
import { UserError } from "./projects.ts";

export const SETTINGS = {
  model: "Model",
  thinking: "Thinking effort",
  context: "Context size",
  agent: "Agent",
  mode: "Mode",
  permissions: "Permissions",
} as const;

export type Setting = keyof typeof SETTINGS;
/** The model comes first, because the other choices depend on it. */
export const ALL_SETTINGS = Object.keys(SETTINGS) as Setting[];
/** The value of the choice that is active for each setting, when it is known. */
export type Values = Partial<Record<Setting, string>>;

export interface Settings {
  model?: ModelSelection;
  /** URI of a custom agent. Without it, the normal agent is used. */
  agent?: string;
  mode?: string;
  permissions?: string;
}

export interface Choice {
  value: string;
  label: string;
}

/** Everything that can be chosen, as VS Code reports it. */
export interface Catalog {
  models: readonly SessionModelInfo[];
  agents: readonly Choice[];
  modes: readonly Choice[];
  permissions: readonly Choice[];
}

export const ALLOW_ALL = "autoApprove";
const MANUAL = "default";
const AUTOPILOT = "autopilot";

/** True when the agent asks before each thing that needs permission. */
export function asksFirst({ mode, permissions }: Settings): boolean {
  return permissions === MANUAL && mode !== AUTOPILOT;
}

/** The same settings, without those that skip permission requests. */
export function withRequests(settings: Settings): Settings {
  return { ...settings, permissions: MANUAL, mode: settings.mode === AUTOPILOT ? undefined : settings.mode };
}

const NORMAL_AGENT: Choice = { value: "default", label: "Agent" };
/** Names a model can use for its thinking effort. VS Code renames the first to the second when it saves them. */
const EFFORT_KEYS = [
  ["thinkingLevel", "reasoningEffort"],
  ["tier", "autoTier"],
] as const;
const CONTEXT_KEY = "contextSize";

export function choicesFor(setting: Setting, catalog: Catalog, current: Settings): Choice[] {
  switch (setting) {
    case "model":
      return catalog.models
        .filter((model) => String(model.policyState) !== "disabled")
        .map((model) => ({ value: model.id, label: model.name }));
    case "thinking":
      return toChoices(effortOf(modelOf(catalog, current))?.schema);
    case "context":
      return toChoices(modelOf(catalog, current)?.configSchema?.properties[CONTEXT_KEY]);
    case "agent":
      return [NORMAL_AGENT, ...catalog.agents];
    case "mode":
      return [...catalog.modes];
    case "permissions":
      return [...catalog.permissions];
  }
}

/** Returns the settings after a change. `input` is a value or a label, in any case. */
export function change(setting: Setting, input: string, catalog: Catalog, current: Settings): Settings {
  const choices = choicesFor(setting, catalog, current);
  const wanted = input.trim().toLowerCase();
  const choice =
    choices.find(({ value }) => value.toLowerCase() === wanted) ??
    choices.find(({ label }) => label.toLowerCase() === wanted);
  if (!choice) throw new UserError(explainMissing(setting, choices, current));

  switch (setting) {
    case "agent":
      return { ...current, agent: choice.value === NORMAL_AGENT.value ? undefined : choice.value };
    case "mode":
      return { ...current, mode: choice.value };
    case "permissions":
      return { ...current, permissions: choice.value };
    default: {
      const { effort, context } = readModel(catalog, current);
      const id = setting === "model" ? choice.value : current.model!.id;
      const model = catalog.models.find((m) => m.id === id)!;
      return {
        ...current,
        model: buildModel(
          model,
          setting === "thinking" ? choice.value : effort,
          setting === "context" ? choice.value : context,
        ),
      };
    }
  }
}

export function valuesOf(catalog: Catalog, current: Settings): Values {
  const { effort, context } = readModel(catalog, current);
  return {
    model: current.model?.id,
    thinking: effort,
    context,
    agent: current.agent ?? NORMAL_AGENT.value,
    mode: current.mode,
    permissions: current.permissions,
  };
}

export function describe(setting: Setting, catalog: Catalog, current: Settings): string {
  const value = valuesOf(catalog, current)[setting];
  const choices = choicesFor(setting, catalog, current);
  if (value === undefined) return choices.length > 0 ? "VS Code's default" : "not available for this model";
  return choices.find((choice) => choice.value === value)?.label ?? value;
}

function explainMissing(setting: Setting, choices: Choice[], current: Settings): string {
  if (choices.length > 0) return `Pick one from the list: ${choices.map(({ label }) => label).join(", ")}`.slice(0, 1900);
  if (!current.model && (setting === "thinking" || setting === "context")) return "Choose a model first.";
  return `${SETTINGS[setting]} cannot be changed for this model.`;
}

function modelOf(catalog: Catalog, { model }: Settings): SessionModelInfo | undefined {
  return model && catalog.models.find(({ id }) => id === model.id);
}

function effortOf(model: SessionModelInfo | undefined) {
  for (const [key, savedKey] of EFFORT_KEYS) {
    const schema = model?.configSchema?.properties[key];
    if (schema) return { key, savedKey, schema };
  }
  return undefined;
}

function readModel(catalog: Catalog, current: Settings): { effort?: string; context?: string } {
  const model = modelOf(catalog, current);
  const config = current.model?.config ?? {};
  const effort = effortOf(model);
  const text = (value: unknown) => (value === undefined || value === null ? undefined : String(value));
  return {
    effort: effort && text(config[effort.savedKey] ?? config[effort.key] ?? effort.schema.default),
    context: text(config[CONTEXT_KEY] ?? model?.configSchema?.properties[CONTEXT_KEY]?.default),
  };
}

/** Keeps the effort and context size when the model supports them, and uses its defaults when it does not. */
function buildModel(model: SessionModelInfo, effort?: string, context?: string): ModelSelection {
  const config: NonNullable<ModelSelection["config"]> = {};
  const add = (key: string, schema: ConfigPropertySchema | undefined, wanted: string | undefined) => {
    const values = (schema?.enum ?? []) as (string | number)[];
    const value = values.find((v) => String(v) === wanted) ?? (schema?.default as string | number | undefined);
    if (value !== undefined) config[key] = value;
  };
  const effortProperty = effortOf(model);
  if (effortProperty) add(effortProperty.key, effortProperty.schema, effort);
  add(CONTEXT_KEY, model.configSchema?.properties[CONTEXT_KEY], context);
  return Object.keys(config).length > 0 ? { id: model.id, config } : { id: model.id };
}

export function toChoices(schema: ConfigPropertySchema | undefined): Choice[] {
  return ((schema?.enum ?? []) as unknown[]).map((value, index) => ({
    value: String(value),
    label: schema?.enumLabels?.[index] ?? String(value),
  }));
}
