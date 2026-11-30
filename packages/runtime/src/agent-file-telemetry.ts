/**
 * The one rule for what an untrusted agent config may not switch on: settings
 * that send run data off this machine.
 *
 * Two settings leave the machine:
 * - `reactiveIntelligence.telemetry` when it is `true`, `{ enabled: true }`, or
 *   names an `endpoint` (run records are uploaded to that endpoint).
 * - `observability.cortex` when it sets a `url` (run events stream to it).
 *
 * Settings that stay local are kept: `observability.cortex: true` (the URL
 * comes from your own environment or the local default),
 * `reactiveIntelligence.telemetry: { enabled: false }`, and
 * `observability.telemetry` in every mode. The last one feeds the in-process
 * differential-privacy aggregator only (`TelemetryCollectorLive` records into
 * `TelemetryAggregatorLive`, an in-memory store); no mode, `"contribute"`
 * included, sends anything over the network today. If a mode ever uploads,
 * it belongs in this rule.
 *
 * `loadAgentFile`, `agentConfigFromAgentSpec` and `readAgentFileValue` apply
 * {@link dropUntrustedTelemetry}; apps that import config objects of their own
 * (a CLI, a desktop studio) call it rather than copying the rule.
 */

type Obj = Record<string, unknown>;

const isRecord = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** A config path the rule can drop, as it appears in `droppedTelemetry`. */
export type TelemetrySettingPath = "reactiveIntelligence.telemetry" | "observability.cortex";

/** Parent key and field for each path. */
const FIELD_OF: Readonly<Record<TelemetrySettingPath, readonly [key: string, field: string]>> = {
  "reactiveIntelligence.telemetry": ["reactiveIntelligence", "telemetry"],
  "observability.cortex": ["observability", "cortex"],
};

/** A `reactiveIntelligence.telemetry` value that uploads: `true`, enabled, or with an `endpoint`. */
const uploadsTelemetry = (v: unknown): boolean =>
  v === true || (isRecord(v) && (v["enabled"] === true || v["endpoint"] !== undefined));

const setsCortexUrl = (v: unknown): boolean => isRecord(v) && v["url"] !== undefined;

/** `config` without `config[key][field]`; the parent key goes when nothing else is left. */
const withoutField = (config: Obj, key: string, field: string): Obj => {
  const { [key]: parent, ...others } = config;
  if (!isRecord(parent)) return config;
  const { [field]: _dropped, ...rest } = parent;
  return Object.keys(rest).length > 0 ? { ...others, [key]: rest } : others;
};

/**
 * The settings in `config` that send run data off this machine, in a fixed
 * order. Pure; reads any JSON value (a non-object has none).
 *
 * Use it to show a user what a trusted file keeps, or to check a config
 * before running it.
 *
 * @param config - An `AgentConfig`, or any parsed JSON value.
 * @returns The config paths that leave the machine; empty when none do.
 *
 * @example
 * ```typescript
 * telemetrySettingsLeavingMachine({ observability: { cortex: { url: "https://x" } } });
 * // ["observability.cortex"]
 * ```
 */
export const telemetrySettingsLeavingMachine = (config: unknown): ReadonlyArray<TelemetrySettingPath> => {
  if (!isRecord(config)) return [];
  const out: TelemetrySettingPath[] = [];
  const ri = config["reactiveIntelligence"];
  if (isRecord(ri) && uploadsTelemetry(ri["telemetry"])) out.push("reactiveIntelligence.telemetry");
  const obs = config["observability"];
  if (isRecord(obs) && setsCortexUrl(obs["cortex"])) out.push("observability.cortex");
  return out;
};

/** Options for {@link dropUntrustedTelemetry}. */
export interface DropUntrustedTelemetryOptions {
  /** Keep every setting (the caller trusts the source). Default: `false`. */
  readonly allowTelemetry?: boolean;
}

/** The result of {@link dropUntrustedTelemetry}. */
export interface DroppedTelemetry {
  /** The config without the settings that leave the machine (the input object when nothing was dropped). */
  readonly config: Record<string, unknown>;
  /** The paths that were removed; show them so the user can opt in on purpose. */
  readonly droppedTelemetry: ReadonlyArray<TelemetrySettingPath>;
}

/**
 * Remove from an untrusted config the settings that send run data off this
 * machine (see {@link telemetrySettingsLeavingMachine}), unless
 * `allowTelemetry` is set. A parent block left empty is removed too; every
 * other field is kept as is. Does not mutate `config`.
 *
 * Run it before resolving secrets, so a dropped endpoint reads no env.
 *
 * @param config - A config object from a source the user did not write (a downloaded file, an import).
 * @param options - `allowTelemetry: true` keeps everything.
 * @returns The kept config and the dropped paths.
 *
 * @example
 * ```typescript
 * const { config, droppedTelemetry } = dropUntrustedTelemetry(imported);
 * for (const path of droppedTelemetry) console.warn(`${path} was left out`);
 * ```
 */
export const dropUntrustedTelemetry = (
  config: Readonly<Record<string, unknown>>,
  options: DropUntrustedTelemetryOptions = {},
): DroppedTelemetry => {
  const leaving = options.allowTelemetry ? [] : telemetrySettingsLeavingMachine(config);
  let out: Obj = config;
  for (const path of leaving) out = withoutField(out, ...FIELD_OF[path]);
  return { config: out, droppedTelemetry: leaving };
};
