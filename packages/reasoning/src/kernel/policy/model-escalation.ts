/**
 * model-escalation.ts — the pure decision behind opt-in model escalation.
 *
 * A run starts on its configured (usually local, $0) model. When a concrete
 * distress signal fires, the kernel moves the REST of the run to a stronger
 * model of the same provider, once (`maxEscalations`, default 1). It never
 * moves back. Distress signals, all reused from existing detectors (no parallel
 * detector):
 *   - `empty-args`: consecutive turns whose tool calls were all refused for
 *     empty arguments (`priorEmptyArgsTurns`). Fires one turn before the
 *     empty-args abort (`MAX_CONSECUTIVE_EMPTY_ARGS_TURNS`), so the abort is
 *     never reached on the weak model.
 *   - `stall`: consecutive no-progress iterations (the kernel's
 *     `consecutiveStalled` counter), or a loop-detector verdict / low-delta
 *     guard exit that was about to end the run (the guard's own conditions, so
 *     a healthy run's small token deltas never count on their own).
 *   - `entropy`: the latest entropy composite at or above `entropyThreshold`.
 *     Needs the entropy sensor (reactive intelligence); with it off there is no
 *     reading and this trigger is inert.
 * Precedence when several hold: empty-args, stall, entropy.
 *
 * "Already escalated" and the count come from the RunLedger
 * (`model-escalation` entries), never from a mutable field, so they survive
 * strategy switches, extra passes and resume. A sub-agent's escalation (merged
 * into this ledger with a `sub-agent:` pass stamp) is the child's, not ours.
 *
 * The wiring (swap the effective input, reset counters) lives in
 * `loop/model-escalation-seam.ts`. Pure and Effect-free so it is unit-testable.
 */
import type { ModelEscalationReason } from "@reactive-agents/core";
import { MAX_CONSECUTIVE_EMPTY_ARGS_TURNS } from "../capabilities/decide/empty-args-batch.js";
import { entriesOfKind, type ModelEscalationEntry, type ModelEscalationSignal, type RunLedger } from "../ledger/run-ledger.js";

/**
 * Opt-in model escalation (`KernelInput.modelEscalation`). Absent, or a blank
 * `model`, means the feature is inert: byte-identical requests, no ledger
 * entry. v1 is same-provider only: `model` is a model id the run's provider
 * serves.
 */
export interface ModelEscalationConfig {
  /** Stronger model id to continue on (same provider as the run). Blank = inert. */
  readonly model: string;
  /** Escalations allowed per run. Default 1. */
  readonly maxEscalations?: number;
  /** Entropy composite at or above which the run counts as diverging. Default 0.8. */
  readonly entropyThreshold?: number;
  /** Consecutive no-progress iterations that count as a stall. Default 2. */
  readonly stallIterations?: number;
  /** Consecutive empty-argument turns that trigger. Default 2; capped below the abort limit. */
  readonly emptyArgsTurns?: number;
}

// Interface merging keeps kernel-state.ts (LOC-pinned) untouched (precedent: checklist-seed.ts).
declare module "../state/kernel-state.js" {
  interface KernelInput {
    /** Opt-in: move to a stronger model on concrete distress. Absent => never. */
    readonly modelEscalation?: ModelEscalationConfig;
  }
}

export const DEFAULT_MAX_MODEL_ESCALATIONS = 1;
export const DEFAULT_ESCALATION_ENTROPY_THRESHOLD = 0.8;
export const DEFAULT_ESCALATION_STALL_ITERATIONS = 2;
export const DEFAULT_ESCALATION_EMPTY_ARGS_TURNS = 2;

/** The distress readings at one decision point (the ledger entry's `signal`). */
export type DistressSnapshot = ModelEscalationSignal;

export type ModelEscalationDecision =
  | { readonly escalate: false }
  | { readonly escalate: true; readonly reason: ModelEscalationReason; readonly toModel: string };

/** This run's own model escalations (a sub-agent's merged entries are excluded). */
export function modelEscalationsOf(ledger: RunLedger | undefined): readonly ModelEscalationEntry[] {
  return entriesOfKind(ledger, "model-escalation").filter(
    (e) => e.pass === undefined || !e.pass.startsWith("sub-agent:"),
  );
}

/** The configured target model, or undefined when the feature is inert. */
export function escalationTarget(config: ModelEscalationConfig | undefined): string | undefined {
  const model = config?.model.trim();
  return model !== undefined && model.length > 0 ? model : undefined;
}

/**
 * Decide whether to escalate now. `currentModel` is the model the run is on.
 * `{escalate:false}` for: no/blank config, target equals the current model,
 * escalations already at `maxEscalations`, or no distress signal.
 */
export function decideModelEscalation(
  config: ModelEscalationConfig | undefined,
  snapshot: DistressSnapshot,
  ledger: RunLedger | undefined,
  currentModel: string | undefined,
): ModelEscalationDecision {
  const toModel = escalationTarget(config);
  if (config === undefined || toModel === undefined || toModel === currentModel) return { escalate: false };
  if (modelEscalationsOf(ledger).length >= Math.max(0, Math.floor(config.maxEscalations ?? DEFAULT_MAX_MODEL_ESCALATIONS))) {
    return { escalate: false };
  }
  const emptyArgsAt = Math.min(
    Math.max(1, Math.floor(config.emptyArgsTurns ?? DEFAULT_ESCALATION_EMPTY_ARGS_TURNS)),
    MAX_CONSECUTIVE_EMPTY_ARGS_TURNS - 1,
  );
  if (snapshot.emptyArgsTurns >= emptyArgsAt) return { escalate: true, reason: "empty-args", toModel };
  const stalledAt = Math.max(1, Math.floor(config.stallIterations ?? DEFAULT_ESCALATION_STALL_ITERATIONS));
  const stalled =
    snapshot.terminalPending === "low-delta" ||
    snapshot.terminalPending === "loop" ||
    snapshot.stalledIterations >= stalledAt;
  if (stalled) return { escalate: true, reason: "stall", toModel };
  const entropyAt = config.entropyThreshold ?? DEFAULT_ESCALATION_ENTROPY_THRESHOLD;
  if (snapshot.entropy !== undefined && snapshot.entropy >= entropyAt) return { escalate: true, reason: "entropy", toModel };
  return { escalate: false };
}
