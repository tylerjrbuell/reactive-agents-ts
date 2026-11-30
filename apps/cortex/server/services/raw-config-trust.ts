/**
 * Which `rawConfig` keys (the Lab's generic "All framework options" overrides) Cortex trusts.
 *
 * `rawConfig` is deep-merged under the curated config at build time
 * (`cortexParamsToAgentConfig`), so a key it carries reaches the framework as is. Two keys
 * would let data that did not come from the user's own saved settings start processes or
 * open endpoints:
 *
 * - `mcpServers`: an stdio entry is a command the agent spawns. MCP servers come only from
 *   Cortex's saved, enabled rows (`mcpServerIds` resolved by `getEnabledMcpConfigsByIds`), so
 *   this key is dropped on every build ({@link stripUntrustedBuildKeys}).
 * - on import only ({@link stripImportedRawConfig}): `gateway` (ingress ports, crons, access
 *   rules), any `a2a` block, and `agentTools` entries with a `remoteUrl` (remote A2A agents).
 *   An imported file may carry them; they are dropped and listed so the user can set them in
 *   the Lab's own controls, which they then own.
 * - on import only ({@link stripImportedTelemetry}): a file's telemetry upload and Cortex URL,
 *   reported as `droppedTelemetry` like the framework's own import.
 */

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** `rawConfig` keys never passed to a build: MCP servers come from saved, enabled rows only. */
export const RAW_CONFIG_BUILD_DENY = ["mcpServers"] as const;

/** `rawConfig` without {@link RAW_CONFIG_BUILD_DENY}. Returns the same object when nothing is dropped. */
export function stripUntrustedBuildKeys(raw: Obj): Obj {
  if (!RAW_CONFIG_BUILD_DENY.some((k) => k in raw)) return raw;
  const out: Obj = { ...raw };
  for (const k of RAW_CONFIG_BUILD_DENY) delete out[k];
  return out;
}

/** A sanitised imported `rawConfig` and the dotted names of what was dropped. */
export interface StrippedRawConfig {
  readonly raw: Obj;
  readonly dropped: readonly string[];
}

/**
 * Drop from an imported `rawConfig` everything that could spawn a process or open an endpoint:
 * `mcpServers`, `gateway`, `a2a`, and `agentTools` entries with a `remoteUrl`.
 */
export function stripImportedRawConfig(raw: Obj): StrippedRawConfig {
  const out: Obj = { ...raw };
  const dropped: string[] = [];
  for (const k of ["mcpServers", "gateway", "a2a"]) {
    if (k in out) {
      delete out[k];
      dropped.push(`rawConfig.${k}`);
    }
  }
  if (Array.isArray(out.agentTools)) {
    const kept = out.agentTools.filter((t: unknown) => !(isObj(t) && t.remoteUrl !== undefined));
    if (kept.length !== out.agentTools.length) {
      dropped.push("rawConfig.agentTools (remote agents)");
      if (kept.length > 0) out.agentTools = kept;
      else delete out.agentTools;
    }
  }
  return { raw: out, dropped };
}

/** `obj` without `obj[key][field]`; the parent key goes when nothing else is left. */
function withoutField(obj: Obj, key: string, field: string): Obj {
  const { [key]: parent, ...others } = obj;
  if (!isObj(parent)) return obj;
  const { [field]: _dropped, ...rest } = parent;
  return Object.keys(rest).length > 0 ? { ...others, [key]: rest } : others;
}

/**
 * Drop from an imported `rawConfig` the settings that send run data off the machine, using the
 * framework's rule and names (`agentConfigFromAgentSpec` without `allowTelemetry`, runtime
 * `agent-spec.ts`): `reactiveIntelligence.telemetry` when it is `true`, enabled or names an
 * `endpoint`, and `observability.cortex` when it sets a `url`. Cortex never opts in: a downloaded
 * file must not redirect run events or turn on reporting to an endpoint it chose.
 *
 * Agent Spec documents arrive already stripped by the framework; this covers the plain
 * AgentConfig and Lab formats, which the runtime exposes no object-level reader for (only
 * `loadAgentFile(path)`), so the rule is mirrored here.
 */
export function stripImportedTelemetry(raw: Obj): StrippedRawConfig {
  let out: Obj = raw;
  const dropped: string[] = [];
  const ri = out.reactiveIntelligence;
  const t = isObj(ri) ? ri.telemetry : undefined;
  if (t === true || (isObj(t) && (t.enabled === true || t.endpoint !== undefined))) {
    out = withoutField(out, "reactiveIntelligence", "telemetry");
    dropped.push("reactiveIntelligence.telemetry");
  }
  const obs = out.observability;
  if (isObj(obs) && isObj(obs.cortex) && obs.cortex.url !== undefined) {
    out = withoutField(out, "observability", "cortex");
    dropped.push("observability.cortex");
  }
  return { raw: out, dropped };
}

/** Sanitised imported Lab fields: what was dropped as untrusted, and the telemetry left out. */
export interface SanitizedImportedFields {
  readonly fields: Obj;
  /** Dotted `rawConfig` names dropped by {@link stripImportedRawConfig}. */
  readonly dropped: readonly string[];
  /** Config paths dropped by {@link stripImportedTelemetry} (the framework's `droppedTelemetry` names). */
  readonly droppedTelemetry: readonly string[];
}

/**
 * Lab fields from an imported file with their `rawConfig` sanitised ({@link stripImportedRawConfig},
 * then {@link stripImportedTelemetry}). Fields without a `rawConfig` object are returned unchanged.
 */
export function sanitizeImportedFields(fields: Obj): SanitizedImportedFields {
  if (!isObj(fields.rawConfig)) return { fields, dropped: [], droppedTelemetry: [] };
  const untrusted = stripImportedRawConfig(fields.rawConfig);
  const telemetry = stripImportedTelemetry(untrusted.raw);
  if (untrusted.dropped.length === 0 && telemetry.dropped.length === 0) return { fields, dropped: [], droppedTelemetry: [] };
  return { fields: { ...fields, rawConfig: telemetry.raw }, dropped: untrusted.dropped, droppedTelemetry: telemetry.dropped };
}
