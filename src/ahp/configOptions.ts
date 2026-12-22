// ACP session config options → AHP. The model option becomes the agent's
// model list, effort-like options become each model's config (VS Code shows
// them inside the model picker), and the rest become session config chips.
import type {
  SessionConfigOption,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk/unstable";
import type {
  ConfigSchema,
  SessionConfigPropertySchema,
  SessionConfigSchema,
  SessionModelInfo,
} from "@microsoft/agent-host-protocol";
import { isMatching, P } from "ts-pattern";
import type { AgentConfig } from "../acp/agents/config.ts";
import { KINDS } from "../acp/agents/kinds.ts";
import { asJetbrainsAirMeta } from "../shared/untyped.ts";

export type ConfigValue = string | boolean;
type AgentKind = AgentConfig["kind"];

/** Where a session-level option shows up in VS Code's chat input, and how
 *  its values translate (ACP value → AHP value; unlisted ones pass as-is). */
interface Placement {
  key: string;
  toAhp: Record<string, string>;
}

// VS Code's Agent Mode picker (`mode`) only appears for values within this
// set that include "interactive".
const AGENT_MODES = new Set(["interactive", "plan", "autopilot"]);
// Anything else gets a generic chip. The prefix keeps it clear of keys VS
// Code reserves for its dedicated pickers.
const KEY_PREFIX = "acp.";

const placement = (option: SessionConfigOption, kind: AgentKind): Placement => {
  if (option.category === "mode") {
    return { key: KINDS[kind].permissionsKey, toAhp: {} };
  }
  if (option.category === "collaboration_mode") {
    const toAhp: Record<string, string> = { default: "interactive" };
    const values = choices(option).map(v => toAhp[v.value] ?? v.value);
    if (
      values.includes("interactive") &&
      values.every(v => AGENT_MODES.has(v))
    ) {
      return { key: "mode", toAhp };
    }
  }
  return { key: KEY_PREFIX + option.id, toAhp: {} };
};

const toAhpId = (where: Placement, value: string): string =>
  where.toAhp[value] ?? value;

const toAhp = (where: Placement, value: ConfigValue): ConfigValue =>
  typeof value === "string" ? toAhpId(where, value) : value;

const fromAhp = (where: Placement, value: unknown): unknown =>
  typeof value === "string"
    ? (Object.entries(where.toAhp).find(([, v]) => v === value)?.[0] ?? value)
    : value;

// The model is picked through AHP's own model list, not session config.
const isModel = (option: SessionConfigOption): boolean =>
  option.category === "model";

// Effort goes in the model's config, which VS Code shows in the model
// picker's details, but only under keys it knows; native hosts use this one.
// Other model tuning (e.g. Claude's fast mode, category `model_config`) has
// no such key and stays a session chip.
const EFFORT_KEY = "thinkingLevel";
const isModelConfig = (option: SessionConfigOption): boolean =>
  option.category === "thought_level";

const isSessionConfig = (option: SessionConfigOption): boolean =>
  !isModel(option) && !isModelConfig(option);

export const choices = (
  option: SessionConfigOption,
): SessionConfigSelectOption[] => {
  if (option.type !== "select") {
    return [];
  }
  return option.options.flatMap(item =>
    "group" in item ? item.options : [item],
  );
};

const property = (
  option: SessionConfigOption,
  where: Placement = { key: option.id, toAhp: {} },
): SessionConfigPropertySchema => {
  const common = {
    title: option.name,
    description: option.description ?? undefined,
    default: toAhp(where, option.currentValue),
    sessionMutable: true,
  };
  if (option.type === "boolean") {
    return { ...common, type: "boolean" };
  }
  const values = choices(option);
  return {
    ...common,
    type: "string",
    enum: values.map(v => toAhpId(where, v.value)),
    enumLabels: values.map(v => v.name),
    enumDescriptions: values.some(v => v.description)
      ? values.map(v => v.description ?? "")
      : undefined,
  };
};

export const configSchema = (
  options: SessionConfigOption[],
  kind: AgentKind,
): SessionConfigSchema => ({
  type: "object",
  properties: options
    .filter(isSessionConfig)
    .reduce<SessionConfigSchema["properties"]>((properties, o) => {
      const where = placement(o, kind);
      return { ...properties, [where.key]: property(o, where) };
    }, {}),
});

export const configValues = (
  options: SessionConfigOption[],
  kind: AgentKind,
): Record<string, ConfigValue> =>
  options
    .filter(isSessionConfig)
    .reduce<Record<string, ConfigValue>>((values, o) => {
      const where = placement(o, kind);
      return { ...values, [where.key]: toAhp(where, o.currentValue) };
    }, {});

/** The ACP option and value an AHP session config entry stands for, if it
 *  names one with a value that option accepts. */
export const resolveConfig = (
  options: SessionConfigOption[],
  kind: AgentKind,
  key: string,
  value: unknown,
): { option: SessionConfigOption; value: ConfigValue } | undefined =>
  options.filter(isSessionConfig).flatMap(option => {
    const where = placement(option, kind);
    const acpValue = fromAhp(where, value);
    return where.key === key && accepts(option, acpValue)
      ? [{ option, value: acpValue }]
      : [];
  })[0];

interface ReasoningEfforts {
  values: string[];
  recommended?: string;
}

/** The effort levels a bridge lists for one model entry of the `model`
 *  option, at `_meta.jetbrains.air.reasoningEfforts` (sent to AIR clients). */
const reasoningEfforts = (
  entry: SessionConfigSelectOption,
): ReasoningEfforts | undefined => {
  const efforts = asJetbrainsAirMeta(entry._meta).reasoningEfforts;
  return isMatching(
    { values: P.array(P.string), recommended: P.optional(P.string) },
    efforts,
  )
    ? efforts
    : undefined;
};

/** The effort picker for a model with these levels. The session's option
 *  only lists the current model's levels; rows that aren't levels at all
 *  (Claude's "Default") are kept for every model. */
const effortFor = (
  effort: SessionConfigOption,
  { values, recommended }: ReasoningEfforts,
  levels: Set<string>,
): SessionConfigPropertySchema => {
  const known = choices(effort);
  const rows = [
    ...known.filter(v => !levels.has(v.value)),
    ...values.map(
      value => known.find(v => v.value === value) ?? { value, name: value },
    ),
  ];
  const current =
    rows.find(v => v.value === effort.currentValue)?.value ??
    recommended ??
    rows[0]?.value ??
    "";
  return property({
    ...effort,
    type: "select",
    currentValue: current,
    options: rows,
  });
};

/** The agent's models, or undefined when it doesn't offer a choice. */
export const modelsOf = (
  options: SessionConfigOption[],
  provider: string,
): SessionModelInfo[] | undefined => {
  const model = options.find(isModel);
  const values = model ? choices(model) : [];
  const effort = options.find(isModelConfig);
  const schema = (property: SessionConfigPropertySchema): ConfigSchema => ({
    type: "object",
    properties: { [EFFORT_KEY]: property },
  });
  const perModel = values.map(reasoningEfforts);
  if (!effort || perModel.every(efforts => !efforts)) {
    // ponytail: without per-model levels (older bridges), every model gets
    // the session's levels even where one doesn't support them; the agent
    // rejects or ignores those values.
    const configSchema = effort ? schema(property(effort)) : undefined;
    return values.length
      ? values.map(v => ({ id: v.value, provider, name: v.name, configSchema }))
      : undefined;
  }
  const levels = new Set(perModel.flatMap(efforts => efforts?.values ?? []));
  return values.map((v, i) => {
    const efforts = perModel[i];
    return {
      id: v.value,
      provider,
      name: v.name,
      configSchema: efforts && schema(effortFor(effort, efforts, levels)),
    };
  });
};

/** The ACP option and value a `ModelSelection.config` entry stands for. */
export const resolveModelConfig = (
  options: SessionConfigOption[],
  key: string,
  value: unknown,
): { option: SessionConfigOption; value: ConfigValue } | undefined => {
  const effort = options.find(isModelConfig);
  return key === EFFORT_KEY && effort && accepts(effort, value)
    ? { option: effort, value }
    : undefined;
};

export const modelOption = (
  options: SessionConfigOption[],
): SessionConfigOption | undefined => options.find(isModel);

/** Whether `value` is one the option accepts. */
export const accepts = (
  option: SessionConfigOption,
  value: unknown,
): value is ConfigValue =>
  option.type === "boolean"
    ? typeof value === "boolean"
    : choices(option).some(v => v.value === value);
