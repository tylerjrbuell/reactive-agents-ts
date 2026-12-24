/**
 * model-escalation-seam.ts — the one seam that moves a run to a stronger model.
 *
 * Opt-in (`KernelInput.modelEscalation`, decision in `policy/model-escalation.ts`).
 * With no config every function here returns at its first line: no state change,
 * no ledger entry, byte-identical requests.
 *
 * Why swap the EFFECTIVE INPUT and not use `CurrentModelRouting`: the think step
 * pins `model: input.modelId` on its request, so a routing pool never applies,
 * and `input.modelId` also drives capability, calibration and budget decisions
 * (the stronger model must not inherit the local model's limits). So the seam
 * swaps `modelId` on `t.currentInput` / `t.currentContext.input`, drops the
 * local model's `calibration` and `contextProfile`, and re-derives the context
 * profile for the new model.
 *
 * Two call sites:
 *   - {@link escalationPassConfig} at pass start (driver, `iterate-pass.ts`):
 *     checks distress, and keeps the swap in force. Idempotent and ledger-derived,
 *     so a strategy switch (which rebuilds the context from the original),
 *     a new pass seeded with the ledger, or a resume still run on the new model.
 *   - {@link escalateBeforeExit} at the three same-pass exits (low-delta guard,
 *     loop detection, dispatcher early-stop), BEFORE they are honored. It returns
 *     true when it escalated; the caller ends the pass with `"continue"` and the
 *     next pass starts on the new model.
 *
 * After a switch the distress counters restart: an epoch marker step
 * (`loop-resume-epoch.ts`) windows the loop detector, guidance counter and
 * empty-args streak; `consecutiveStalled` and `consecutiveLowDeltaCount` reset;
 * the entropy trigger reads only scores recorded after the switch.
 *
 * Not swapped (v1, same-provider only): the tool-calling driver (capability is
 * provider-bound), and gateway calls that pin no model (terminal synthesis,
 * plan-execute synthesis, critique) keep the configured model.
 */
import { Effect } from "effect";
import type { ContextProfile } from "../../context/context-profile.js";
import { resolveProfileWithWindow } from "../../context/profile-resolver.js";
import { applyCalibrationProfileOverrides } from "./runner-profile-overrides.js";
import { transitionState, type KernelContext, type KernelInput, type KernelState } from "../state/kernel-state.js";
import { priorEmptyArgsTurns } from "../capabilities/decide/tool-call-refusals.js";
import { MODEL_ESCALATION_ACTOR } from "../capabilities/reflect/loop-resume-epoch.js";
import { authorityOf } from "../capabilities/decide/authority.js";
import { makeStep } from "../capabilities/sense/step-utils.js";
import { emitGuardFired } from "../utils/diagnostics.js";
import { recordModelEscalation } from "../ledger/emit.js";
import { restartDistressStreaks } from "../assessment/guard-adapters.js";
import { TIER_GUARD_THRESHOLDS } from "./runner-helpers/tier-guards.js";
import {
  decideModelEscalation,
  escalationTarget,
  modelEscalationsOf,
  type DistressSnapshot,
  type ModelEscalationDecision,
} from "../policy/model-escalation.js";
import type { IterationConfig } from "./iterate-pass.js";
import type { TurnScope } from "./turn-operations.js";

/** The same-pass exit a model escalation may preempt. */
export type PendingExit = NonNullable<DistressSnapshot["terminalPending"]>;

const entropyScoresOf = (state: KernelState) => state.meta.entropy?.entropyHistory ?? [];

/** The distress readings now. Entropy reads only scores recorded since the last escalation. */
function distressSnapshot(t: TurnScope, terminalPending?: PendingExit): DistressSnapshot {
  const since = modelEscalationsOf(t.state.ledger).at(-1)?.entropyScores ?? 0;
  const entropy = entropyScoresOf(t.state).slice(since).at(-1)?.composite;
  return {
    ...(entropy !== undefined ? { entropy } : {}),
    stalledIterations: t.consecutiveStalled,
    emptyArgsTurns: priorEmptyArgsTurns(t.state.steps),
    lowDeltaCount: t.state.consecutiveLowDeltaCount ?? 0,
    ...(terminalPending !== undefined ? { terminalPending } : {}),
  };
}

/** The context profile for `model`: bound to the model's own window and tier, not the run's local one. */
function escalatedProfile(input: KernelInput, model: string, taskId: string): Effect.Effect<ContextProfile, never> {
  return applyCalibrationProfileOverrides(resolveProfileWithWindow(model, input.providerName), model, taskId, input);
}

/** `input` re-pointed at `model`, without the previous model's calibration or context profile. */
function inputForModel(input: KernelInput, model: string): KernelInput {
  const { calibration: _calibration, contextProfile: _contextProfile, ...rest } = input;
  return { ...rest, modelId: model };
}

/**
 * Record the escalation and restart the distress counters. Writes the ledger
 * entry and the epoch marker; the context swap itself is {@link ensureEscalated}.
 * `fromEarlyStop` also withdraws the early stop the escalation preempted.
 */
function applyEscalation(
  t: TurnScope,
  decision: Extract<ModelEscalationDecision, { escalate: true }>,
  signal: DistressSnapshot,
  fromEarlyStop: boolean,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const fromModel = t.currentInput.modelId ?? "unknown";
    const state = t.state;
    let next = transitionState(state, {
      ledger: recordModelEscalation(
        state.ledger,
        { fromModel, toModel: decision.toModel, reason: decision.reason, signal, entropyScores: entropyScoresOf(state).length },
        state.iteration,
      ),
    });
    next = transitionState(next, {
      steps: [
        ...next.steps,
        makeStep("harness_signal", `Model escalation: ${fromModel} -> ${decision.toModel} (${decision.reason})`, {
          intervention: {
            actor: MODEL_ESCALATION_ACTOR,
            authorityClass: authorityOf(MODEL_ESCALATION_ACTOR),
            evidence: `${decision.reason}: stalled=${signal.stalledIterations} emptyArgs=${signal.emptyArgsTurns} lowDelta=${signal.lowDeltaCount}${signal.entropy !== undefined ? ` entropy=${signal.entropy.toFixed(2)}` : ""}`,
            whatChanged: `model-escalation: continued on ${decision.toModel}`,
            iter: state.iteration,
          },
        }),
      ],
      meta: {
        ...next.meta,
        ...(next.meta.entropy !== undefined ? { entropy: { ...next.meta.entropy, modelId: decision.toModel } } : {}),
        ...(fromEarlyStop
          ? {
              terminatedBy: undefined,
              dispatcherEarlyStop: undefined,
              controllerDecisions: (next.meta.controllerDecisions ?? []).filter((d) => d.decision !== "early-stop"),
            }
          : {}),
      },
    });
    t.state = next;
    restartDistressStreaks(t);
    yield* emitGuardFired({
      taskId: state.taskId,
      iteration: state.iteration,
      guard: "model_escalation",
      outcome: "redirect",
      reason: decision.reason,
      metadata: { fromModel, toModel: decision.toModel, ...signal },
    });
  });
}

/**
 * Keep the run on the last escalated model: swap `t.currentInput` and
 * `t.currentContext` when they are not on it, and return the pass config with the
 * model's profile. Returns `cfg` unchanged when the run never escalated. A
 * strategy switch rebuilds the context from the run's original, whose profile is
 * `cfg.profile`: that identity is how a stale (local) context is recognised.
 */
function ensureEscalated(t: TurnScope, cfg: IterationConfig): Effect.Effect<IterationConfig, never> {
  return Effect.gen(function* () {
    const last = modelEscalationsOf(t.state.ledger).at(-1);
    if (last === undefined) return cfg;
    if (t.currentContext.input.modelId !== last.toModel || t.currentContext.profile === cfg.profile) {
      const input = inputForModel(t.currentInput, last.toModel);
      const profile = yield* escalatedProfile(input, last.toModel, t.currentOptions.taskId ?? t.state.taskId);
      t.currentInput = input;
      const context: KernelContext = {
        ...t.currentContext,
        input,
        profile,
        compression: input.resultCompression ?? {
          budget: profile.toolResultMaxChars ?? 800,
          previewItems: profile.toolResultPreviewItems ?? 5,
          autoStore: true,
          codeTransform: true,
        },
      };
      t.currentContext = context;
      t.currentOptions = { ...t.currentOptions, ...(t.currentOptions.modelId !== undefined ? { modelId: last.toModel } : {}) };
    }
    const profile = t.currentContext.profile;
    return { ...cfg, profile, tierGuards: TIER_GUARD_THRESHOLDS[profile.tier] ?? TIER_GUARD_THRESHOLDS["mid"]! };
  });
}

/**
 * Pass start: escalate on distress (only while the run is about to think), then
 * keep the swap in force. The pass runs with the returned config.
 */
export function escalationPassConfig(t: TurnScope, cfg: IterationConfig): Effect.Effect<IterationConfig, never> {
  return Effect.gen(function* () {
    const config = t.currentInput.modelEscalation;
    if (escalationTarget(config) === undefined) return cfg;
    if (t.state.status === "thinking") {
      const signal = distressSnapshot(t);
      const decision = decideModelEscalation(config, signal, t.state.ledger, t.currentInput.modelId);
      if (decision.escalate) yield* applyEscalation(t, decision, signal, false);
    }
    return yield* ensureEscalated(t, cfg);
  });
}

/**
 * Before a same-pass exit is honored: escalate instead when distress holds.
 * `"early-stop"` is not distress by itself (it may be convergence); it escalates
 * only when a stall or entropy reading also holds. Returns true when it
 * escalated; the caller then ends the pass (`"continue"`).
 */
export function escalateBeforeExit(t: TurnScope, pending: PendingExit): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const config = t.currentInput.modelEscalation;
    if (escalationTarget(config) === undefined) return false;
    const signal = distressSnapshot(t, pending);
    const decision = decideModelEscalation(config, signal, t.state.ledger, t.currentInput.modelId);
    if (!decision.escalate) return false;
    yield* applyEscalation(t, decision, signal, pending === "early-stop");
    return true;
  });
}
