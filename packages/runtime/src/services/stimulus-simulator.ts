/**
 * stimulus-simulator.ts — Pure zero-token trigger simulation over C1
 * {@link StimulusEvaluated} history (Train 4.1).
 *
 * Replays recorded {@link StimulusEvaluated} facts either verbatim (when no
 * combinators are supplied) or through a deterministic, synchronous in-memory
 * evaluation of {@link StimulusRuleConfig} combinators in exact
 * `StimulusPipeline` order without `Effect.sleep`, LLM calls, or a second DB.
 */
import { Effect } from "effect";
import type { StimulusEnvelope } from "../stimulus-envelope.js";
import type { StimulusEvaluated, StimulusOutcome } from "./run-ledger-facts.js";
import { isWithinQuietHours, type StimulusRuleConfig } from "./stimulus-pipeline.js";

// ─── Public Types ───

/** Outcome tallies produced by {@link simulateTriggerRule}. */
export interface TriggerSimulationCounts {
  readonly totalEvaluated: number;
  readonly wouldFire: number;
  readonly deduped: number;
  readonly debounced: number;
  readonly edgeSuppressed: number;
  readonly precheckSkipped: number;
  readonly quietHoursDeferred: number;
  readonly cancelled: number;
}

/** Sample record explaining an individual simulated outcome. */
export interface TriggerSimulationSample {
  readonly evaluationId: string;
  readonly ruleId: string;
  readonly entityKey: string;
  readonly timestamp: number;
  readonly outcome: StimulusOutcome;
  readonly reason: string;
  readonly recordedOutcome: StimulusOutcome;
}

/** Per-rule or per-entity breakdown entry. */
export interface TriggerSimulationBreakdownEntry extends TriggerSimulationCounts {
  readonly key: string;
}

/** Options accepted by {@link simulateTriggerRule}. */
export interface SimulateTriggerOptions {
  /** Maximum sample entries retained per bucket (`fired` and `suppressed`). Defaults to `5`. */
  readonly maxSamples?: number;
}

/** Deterministic dry-run report returned by {@link simulateTriggerRule}. */
export interface TriggerSimulationResult extends TriggerSimulationCounts {
  readonly byRule: readonly TriggerSimulationBreakdownEntry[];
  readonly byEntity: readonly TriggerSimulationBreakdownEntry[];
  readonly samples: {
    readonly fired: readonly TriggerSimulationSample[];
    readonly suppressed: readonly TriggerSimulationSample[];
  };
}

// ─── Internal Mutable Accumulators ───

interface MutableCounts {
  totalEvaluated: number;
  wouldFire: number;
  deduped: number;
  debounced: number;
  edgeSuppressed: number;
  precheckSkipped: number;
  quietHoursDeferred: number;
  cancelled: number;
}

interface PendingDebounceEntry {
  readonly event: StimulusEvaluated;
  readonly envelope: StimulusEnvelope;
  readonly effectiveStateHash: string;
  readonly timestamp: number;
}

interface EdgeStateEntry {
  readonly lastStateHash: string;
  readonly lastFiredAt: number;
}

interface ActiveFiredEntry {
  readonly event: StimulusEvaluated;
  readonly envelope: StimulusEnvelope;
}

function emptyCounts(): MutableCounts {
  return {
    totalEvaluated: 0,
    wouldFire: 0,
    deduped: 0,
    debounced: 0,
    edgeSuppressed: 0,
    precheckSkipped: 0,
    quietHoursDeferred: 0,
    cancelled: 0,
  };
}

function incrementOutcome(counts: MutableCounts, outcome: StimulusOutcome): void {
  counts.totalEvaluated += 1;
  switch (outcome) {
    case "fired":
      counts.wouldFire += 1;
      break;
    case "deduped":
      counts.deduped += 1;
      break;
    case "debounced":
      counts.debounced += 1;
      break;
    case "edge_suppressed":
      counts.edgeSuppressed += 1;
      break;
    case "precheck_skipped":
      counts.precheckSkipped += 1;
      break;
    case "quiet_hours_deferred":
      counts.quietHoursDeferred += 1;
      break;
    case "cancelled":
      counts.cancelled += 1;
      break;
  }
}

function transitionFiredToCancelled(counts: MutableCounts): void {
  counts.wouldFire -= 1;
  counts.cancelled += 1;
}

function getOrCreateBreakdown(
  map: Map<string, MutableCounts>,
  key: string,
): MutableCounts {
  let entry = map.get(key);
  if (entry === undefined) {
    entry = emptyCounts();
    map.set(key, entry);
  }
  return entry;
}

function toSortedBreakdown(
  map: Map<string, MutableCounts>,
): readonly TriggerSimulationBreakdownEntry[] {
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, counts]) => ({ key, ...counts }));
}

function hasActiveCombinators(ruleConfig?: StimulusRuleConfig): ruleConfig is StimulusRuleConfig {
  if (ruleConfig === undefined) {
    return false;
  }
  return (
    ruleConfig.dedupe !== undefined ||
    ruleConfig.debounce !== undefined ||
    ruleConfig.edgeTrigger !== undefined ||
    ruleConfig.precheck !== undefined ||
    ruleConfig.quietHours !== undefined ||
    ruleConfig.cancelOn !== undefined
  );
}

function compareEvents(a: StimulusEvaluated, b: StimulusEvaluated): number {
  return a.timestamp - b.timestamp || a.evaluationId.localeCompare(b.evaluationId);
}

function toSyntheticEnvelope(event: StimulusEvaluated): StimulusEnvelope {
  const metadata = event.metadata ?? {};
  const wakeupId =
    typeof metadata.wakeupId === "string" && metadata.wakeupId.trim().length > 0
      ? metadata.wakeupId
      : event.evaluationId;
  const source =
    typeof metadata.source === "string" && metadata.source.trim().length > 0
      ? metadata.source
      : "simulation";
  const trusted = typeof metadata.trusted === "boolean" ? metadata.trusted : true;
  const raw = JSON.stringify(metadata);

  return {
    vouched: {
      ruleId: event.ruleId,
      source,
      entityKey: event.entityKey,
      wakeupId,
      timestamp: event.timestamp,
      trusted,
      ...(event.workItemId !== undefined ? { workItemId: event.workItemId } : {}),
      ...(event.runId !== undefined ? { runId: event.runId } : {}),
      stateHash: event.stateHash,
    },
    untrusted: {
      contentType: "json",
      raw,
      truncated: false,
      originalLength: raw.length,
      data: metadata,
    },
    stateHash: event.stateHash,
  };
}

// ─── Public API ───

/**
 * Deterministically simulate a {@link StimulusRuleConfig} over recorded
 * {@link StimulusEvaluated} history without LLM calls, timers, or I/O.
 *
 * When `ruleConfig` is omitted or has no active combinators, each event's
 * recorded `outcome` is replayed verbatim. When one or more combinators are
 * defined, the sorted stream is evaluated in exact `StimulusPipeline` order:
 * `dedupe` -> `debounce` -> `edgeTrigger` -> `precheck` -> `quietHours` ->
 * `cancelOn` -> `fired`.
 */
export function simulateTriggerRule(
  events: readonly StimulusEvaluated[],
  ruleConfig?: StimulusRuleConfig,
  options?: SimulateTriggerOptions,
): TriggerSimulationResult {
  const maxSamples = Math.max(0, options?.maxSamples ?? 5);
  const sorted = [...events].sort(compareEvents);

  const totals = emptyCounts();
  const byRuleMap = new Map<string, MutableCounts>();
  const byEntityMap = new Map<string, MutableCounts>();
  const firedSamples: TriggerSimulationSample[] = [];
  const suppressedSamples: TriggerSimulationSample[] = [];

  const recordOutcome = (
    event: StimulusEvaluated,
    outcome: StimulusOutcome,
    reason: string,
  ): void => {
    incrementOutcome(totals, outcome);
    incrementOutcome(getOrCreateBreakdown(byRuleMap, event.ruleId), outcome);
    incrementOutcome(getOrCreateBreakdown(byEntityMap, event.entityKey), outcome);

    const sample: TriggerSimulationSample = {
      evaluationId: event.evaluationId,
      ruleId: event.ruleId,
      entityKey: event.entityKey,
      timestamp: event.timestamp,
      outcome,
      reason,
      recordedOutcome: event.outcome,
    };

    if (outcome === "fired") {
      if (firedSamples.length < maxSamples) {
        firedSamples.push(sample);
      }
    } else if (suppressedSamples.length < maxSamples) {
      suppressedSamples.push(sample);
    }
  };

  if (!hasActiveCombinators(ruleConfig)) {
    for (const event of sorted) {
      recordOutcome(event, event.outcome, event.reason);
    }
    return {
      ...totals,
      byRule: toSortedBreakdown(byRuleMap),
      byEntity: toSortedBreakdown(byEntityMap),
      samples: {
        fired: firedSamples,
        suppressed: suppressedSamples,
      },
    };
  }

  const dedupeExpiry = new Map<string, number>();
  const pendingDebounces = new Map<string, PendingDebounceEntry>();
  const edgeState = new Map<string, EdgeStateEntry>();
  const activeFired = new Map<string, ActiveFiredEntry>();

  const cancelEarlierFired = (
    active: ActiveFiredEntry,
    supersededByWakeupId: string,
  ): void => {
    transitionFiredToCancelled(totals);
    transitionFiredToCancelled(getOrCreateBreakdown(byRuleMap, active.event.ruleId));
    transitionFiredToCancelled(getOrCreateBreakdown(byEntityMap, active.event.entityKey));

    const existingSampleIdx = firedSamples.findIndex(
      (s) => s.evaluationId === active.event.evaluationId,
    );
    if (existingSampleIdx !== -1) {
      firedSamples.splice(existingSampleIdx, 1);
    }

    if (suppressedSamples.length < maxSamples) {
      suppressedSamples.push({
        evaluationId: active.event.evaluationId,
        ruleId: active.event.ruleId,
        entityKey: active.event.entityKey,
        timestamp: active.event.timestamp,
        outcome: "cancelled",
        reason: `Superseded in-flight by stimulus wakeupId=${supersededByWakeupId}`,
        recordedOutcome: active.event.outcome,
      });
    }
  };

  const evaluateGates3To7 = (
    event: StimulusEvaluated,
    envelope: StimulusEnvelope,
    effectiveStateHash: string,
    evalAt: number,
  ): void => {
    // 3. Edge trigger + cooldown
    const edgeKey = `${event.ruleId}:${event.entityKey}`;
    if (ruleConfig.edgeTrigger !== undefined) {
      const prev = edgeState.get(edgeKey);
      if (prev !== undefined) {
        if (prev.lastStateHash === effectiveStateHash) {
          recordOutcome(
            event,
            "edge_suppressed",
            "State hash unchanged since last firing",
          );
          return;
        }
        const cooldownMs = ruleConfig.edgeTrigger.cooldownMs ?? 0;
        if (cooldownMs > 0 && evalAt - prev.lastFiredAt < cooldownMs) {
          recordOutcome(
            event,
            "edge_suppressed",
            `Suppressed during ${cooldownMs}ms edge trigger cooldown`,
          );
          return;
        }
      }
    }

    // 4. Deterministic precheck
    if (ruleConfig.precheck !== undefined) {
      const rawCheck = ruleConfig.precheck(envelope);
      const resolvedCheck = Effect.isEffect(rawCheck)
        ? Effect.runSync(rawCheck)
        : rawCheck;
      const passed =
        typeof resolvedCheck === "boolean" ? resolvedCheck : resolvedCheck.pass;
      const checkReason =
        typeof resolvedCheck === "boolean"
          ? "Deterministic precheck returned false"
          : (resolvedCheck.reason ?? "Deterministic precheck returned false");
      if (!passed) {
        recordOutcome(event, "precheck_skipped", checkReason);
        return;
      }
    }

    // 5. Quiet hours (reusing StimulusPipeline's pure helper)
    if (
      ruleConfig.quietHours !== undefined &&
      isWithinQuietHours(evalAt, ruleConfig.quietHours)
    ) {
      const policy = ruleConfig.quietHours.policy ?? "defer";
      const reason =
        policy === "drop"
          ? "Stimulus dropped during quiet hours"
          : `Stimulus deferred during quiet hours (policy=${policy})`;
      recordOutcome(event, "quiet_hours_deferred", reason);
      return;
    }

    // Commit edge state once all non-firing gates have passed
    if (ruleConfig.edgeTrigger !== undefined) {
      edgeState.set(edgeKey, {
        lastStateHash: effectiveStateHash,
        lastFiredAt: evalAt,
      });
    }

    // 6. CancelOn
    const cancelKey =
      ruleConfig.cancelOn !== undefined
        ? (ruleConfig.cancelOn.key?.(envelope) ?? `${event.ruleId}:${event.entityKey}`)
        : undefined;

    if (ruleConfig.cancelOn !== undefined && cancelKey !== undefined) {
      const active = activeFired.get(cancelKey);
      if (active !== undefined) {
        const shouldCancel =
          ruleConfig.cancelOn.match !== undefined
            ? ruleConfig.cancelOn.match(envelope, active.envelope)
            : true;
        if (shouldCancel) {
          activeFired.delete(cancelKey);
          cancelEarlierFired(active, envelope.vouched.wakeupId);
        }
      }
    }

    // 7. Fire
    recordOutcome(
      event,
      "fired",
      "Stimulus passed all zero-token pipeline gates and fired",
    );

    if (ruleConfig.cancelOn !== undefined && cancelKey !== undefined) {
      activeFired.set(cancelKey, { event, envelope });
    }
  };

  const debounceWindowMs = ruleConfig.debounce?.windowMs ?? 0;

  const flushExpiredDebounces = (upToMs: number | undefined): void => {
    if (pendingDebounces.size === 0) {
      return;
    }
    const ready: Array<[string, PendingDebounceEntry]> = [];
    for (const [key, entry] of pendingDebounces.entries()) {
      if (upToMs === undefined || upToMs >= entry.timestamp + debounceWindowMs) {
        ready.push([key, entry]);
      }
    }
    if (ready.length === 0) {
      return;
    }
    ready.sort(([, a], [, b]) => compareEvents(a.event, b.event));
    for (const [key, entry] of ready) {
      pendingDebounces.delete(key);
      evaluateGates3To7(
        entry.event,
        entry.envelope,
        entry.effectiveStateHash,
        entry.timestamp + debounceWindowMs,
      );
    }
  };

  for (const event of sorted) {
    const now = event.timestamp;
    const envelope = toSyntheticEnvelope(event);
    const effectiveStateHash =
      ruleConfig.edgeTrigger?.stateHash?.(envelope) ?? event.stateHash;

    // 1. Dedupe (TTL window)
    if (ruleConfig.dedupe !== undefined && ruleConfig.dedupe.ttlMs > 0) {
      const dedupeKey =
        ruleConfig.dedupe.key?.(envelope) ??
        `${event.ruleId}:${event.entityKey}:${effectiveStateHash}`;
      const expiresAt = dedupeExpiry.get(dedupeKey);
      if (expiresAt !== undefined && now < expiresAt) {
        recordOutcome(
          event,
          "deduped",
          `Duplicate stimulus suppressed within ${ruleConfig.dedupe.ttlMs}ms TTL`,
        );
        continue;
      }
      dedupeExpiry.set(dedupeKey, now + ruleConfig.dedupe.ttlMs);
    }

    // 2. Debounce (burst coalescing)
    if (ruleConfig.debounce !== undefined && debounceWindowMs > 0) {
      flushExpiredDebounces(now);

      const debounceKey =
        ruleConfig.debounce.key?.(envelope) ?? `${event.ruleId}:${event.entityKey}`;
      const existing = pendingDebounces.get(debounceKey);
      if (existing !== undefined) {
        recordOutcome(
          existing.event,
          "debounced",
          `Superseded by newer stimulus within ${debounceWindowMs}ms debounce window`,
        );
      }
      pendingDebounces.set(debounceKey, {
        event,
        envelope,
        effectiveStateHash,
        timestamp: now,
      });
      continue;
    }

    evaluateGates3To7(event, envelope, effectiveStateHash, now);
  }

  // Flush any remaining pending debounce entries in chronological order
  flushExpiredDebounces(undefined);

  return {
    ...totals,
    byRule: toSortedBreakdown(byRuleMap),
    byEntity: toSortedBreakdown(byEntityMap),
    samples: {
      fired: firedSamples,
      suppressed: suppressedSamples,
    },
  };
}
