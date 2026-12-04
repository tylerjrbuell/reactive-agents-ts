/**
 * Replayable configuration snapshot for the Cortex run record.
 *
 * `AgentStarted.config.builder` holds summary values only (counts, tier
 * strings). A run reported by another process (for example `rax serve`) could
 * therefore not be continued in Cortex chat with the agent's real setup. This
 * module adds `config.snapshot`: the builder as the framework's own
 * `AgentConfig` JSON (`serializeBuilder`, the same serializer as
 * `builder.toConfig()` and agent files), so Cortex rebuilds the agent with the
 * agent-file loader instead of a second format.
 *
 * Scope and safety:
 * - Cortex only. The snapshot is attached by the Cortex reporter to the
 *   message it sends to Cortex. The event bus, trace files and other exporters
 *   never carry it.
 * - Secret free. `serializeBuilder` already writes `[redacted:NAME]` for MCP
 *   env, header, argument and endpoint secrets. A second `redactSecrets` pass
 *   (same slot rules, same marker) covers any other secret-keyed string, so
 *   the keys stay and the shape stays replayable.
 * - Bounded. At most {@link RUN_CONFIG_SNAPSHOT_CAP} characters of JSON; the
 *   largest top-level fields are dropped first and `snapshotTruncated: true`
 *   marks the clip.
 */
import type { AgentConfig } from "../../agent-config.js";
import { redactSecrets, redactedMarker } from "../secrets.js";
import { serializeBuilder, type BuilderStateForSerialization } from "../to-config.js";

/** Snapshot budget in JSON characters (64 KB, the cap convention of `AgentStarted.task`). */
export const RUN_CONFIG_SNAPSHOT_CAP = 64 * 1024;

/** The fields added to `AgentStarted.config` (`config.snapshot`, `config.snapshotTruncated`). */
export interface RunConfigSnapshotFields {
  readonly snapshot: Partial<AgentConfig>;
  readonly snapshotTruncated?: true;
}

/** Serialize `state` to a secret free, size capped `AgentConfig` snapshot. */
export const buildRunConfigSnapshot = (state: BuilderStateForSerialization): RunConfigSnapshotFields => {
  const redacted = redactSecrets(serializeBuilder(state), [], redactedMarker) as Record<string, unknown>;
  const size = (v: unknown): number => JSON.stringify(v)?.length ?? 0;
  if (size(redacted) <= RUN_CONFIG_SNAPSHOT_CAP) return { snapshot: redacted as Partial<AgentConfig> };
  const kept = { ...redacted };
  const bySize = Object.keys(kept).sort((a, b) => size(kept[b]) - size(kept[a]));
  for (const key of bySize) {
    if (size(kept) <= RUN_CONFIG_SNAPSHOT_CAP) break;
    delete kept[key];
  }
  return { snapshot: kept as Partial<AgentConfig>, snapshotTruncated: true };
};

/**
 * The event with the snapshot added to `config` when it is this agent's own
 * `AgentStarted` (a sub-agent has another `agentId` and never inherits it);
 * any other event is returned unchanged.
 */
export const withRunConfigSnapshot = <E extends { readonly _tag: string }>(
  event: E,
  agentId: string,
  fields: RunConfigSnapshotFields,
): E => {
  const started = event as E & { agentId?: unknown; config?: Readonly<Record<string, unknown>> };
  if (started._tag !== "AgentStarted" || started.agentId !== agentId) return event;
  return { ...event, config: { ...(started.config ?? {}), ...fields } };
};
