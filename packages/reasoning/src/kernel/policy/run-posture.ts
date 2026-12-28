/**
 * policy/run-posture.ts — the kernel half of the run POSTURE (plan-only mode).
 *
 * Plan: wiki/Planning/Implementation-Plans/2026-10-29-run-posture-plan-mode.md (P3).
 *
 * A posture is typed state the HARNESS owns (`RunEnvelope.rails.posture`), not
 * prompt wording. Under `"plan"` every harness-authored instruction derives from
 * it, so exactly one coherent story reaches the model:
 *   - tool surface  : the planning meta tools only ({@link PLAN_POSTURE_TOOLS}:
 *                     `todo` records the durable checklist, `brief`, `final-answer`).
 *                     Any other call the model names is blocked at the tool-policy
 *                     choke point (`evaluateToolPolicy`) and recorded as a failed
 *                     observation, never executed. Provider thinking is untouched;
 *   - guidance      : the `Guidance:` block opens with {@link PLAN_POSTURE_GUIDANCE};
 *                     execute-oriented nudges (act-reminder, checklist reminder,
 *                     required-tools pressure, env notices) are suppressed at render,
 *                     while corrective recovery (`errorRecovery`, `loopDetected`)
 *                     survives so refused calls or stuck turns still get guidance;
 *   - completion    : required tools are cleared at the merge boundary so no
 *                     required-tool gate can fail or force a deliberately
 *                     stopped run — it completes when the model replies with its plan.
 *                     The terminal `plan-checklist` step (loop/plan-checklist-step.ts)
 *                     then guarantees the checklist: derived from the reply when the
 *                     model recorded none, else a `plan-no-steps` signal;
 *   - observability : a `posture-applied` signal rides the existing
 *                     `GuardFiredEmitted` trace event (no TraceEvent schema change).
 *   - nudges        : execute-oriented act guidance is not even produced under
 *                     plan (conversation-assembly), so it never sits in
 *                     `pendingGuidance` contradicting the posture line.
 * Absent / `"execute"` posture changes NOTHING (request-identity is pinned).
 */
import { Effect } from "effect";
import type { RunPosture } from "@reactive-agents/core";
import type { ReasoningStep } from "../../types/index.js";
import type { ToolSchema } from "../capabilities/attend/tool-formatting.js";
import type { ResolvedToolSurface } from "../capabilities/reason/tool-surface.js";
import { emitGuardFired, emitSignalRendered } from "../utils/diagnostics.js";
import { injectSignal } from "../capabilities/reflect/signal-injection.js";
import { markRendered } from "../state/signal-ledger.js";
import { transitionState, type KernelInput, type KernelState } from "../state/kernel-state.js";
import { guidanceBlockParts, type PendingGuidance } from "../state/guidance-channel.js";
import type { TextPart } from "@reactive-agents/core";

/** One recorded planning finding carried to an execute run (`RunEnvelopeRails.planFindings`). */
export interface PlanFindingSeed {
  readonly id: string;
  readonly tool: string;
  readonly summary: string;
}

// Interface merging keeps kernel-state.ts (LOC-pinned) untouched.
declare module "../state/kernel-state.js" {
  interface KernelInput {
    /** Run posture (from `RunEnvelope.rails.posture`). Only `"plan"` is ever carried; absent ⇒ execute. */
    readonly posture?: RunPosture;
    /** Findings recorded while planning (from `RunEnvelope.rails.planFindings`); rendered once in an execute run. */
    readonly planFindings?: readonly PlanFindingSeed[];
  }
}

/** Trace `guard` name of the posture signal (reuses `GuardFiredEmitted`). */
export const POSTURE_APPLIED_GUARD = "posture-applied";

/**
 * The tools a plan-posture run may call: the planning meta tools. `todo` makes
 * the plan a durable checklist (owner direction 2026-11-16, spec
 * 2026-11-16-plan-execute-posture-robustness.md); `brief` and `final-answer`
 * are read-only / exit. Every capability tool is blocked at the tool-policy gate.
 */
export const PLAN_POSTURE_TOOLS: ReadonlySet<string> = new Set(["todo", "brief", "final-answer"]);

/** The single `Guidance:` line rendered under plan posture. */
export const PLAN_POSTURE_GUIDANCE =
  "Plan mode: reason it through, then record the steps with todo (one actionable step each, naming the tool to use when known), then present the plan. You cannot run tools other than todo until the user switches to execute.";

/** Stable prefix of the block message; also how blocked calls are read back off the steps. */
export const PLAN_POSTURE_BLOCK_PREFIX = "[Tool \"";

const BLOCK_MARKER = "is not available in plan posture";

/** True when the carrier is in plan posture. */
export const isPlanPosture = (carrier: { readonly posture?: RunPosture } | undefined): boolean =>
  carrier?.posture === "plan";

/** When the model should ask the user (rendered under plan posture when interaction is wired). */
export const PLAN_ASK_GUIDANCE =
  "Ask the user with request_user_input only when the answer would change the plan; batch your questions into one call; never ask what the conversation can answer.";

/** True when the model may ask the user under this plan run (user interaction is wired). */
export const planAskOn = (input: Pick<KernelInput, "posture" | "metaTools">): boolean =>
  isPlanPosture(input) && input.metaTools?.userInteraction === true;

/** Observation text for a call blocked by plan posture. */
export function planPostureBlockMessage(toolName: string): string {
  const offer = [...PLAN_POSTURE_TOOLS].join(", ");
  return `${PLAN_POSTURE_BLOCK_PREFIX}${toolName}" ${BLOCK_MARKER} — plan mode offers only ${offer}; blocked, not executed. Record the steps with todo and reply with the plan.]`;
}

/** True when an observation's text is a plan-posture block message. */
export const isPostureBlockedObservation = (content: string): boolean => content.includes(BLOCK_MARKER);

/**
 * Narrow a resolved surface to the posture-allowed tools: `visible`/`callable`
 * (what the model is shown and offered) shrink; `universe` (what a model-named
 * call resolves against) stays whole so a withheld call reaches the act-time
 * gate and is blocked + recorded there.
 */
export function restrictSurfaceToPosture(surface: ResolvedToolSurface): ResolvedToolSurface {
  const allowed = (ts: { readonly name: string }): boolean => PLAN_POSTURE_TOOLS.has(ts.name);
  const reasons = new Map(surface.reasons);
  for (const ts of surface.universe) {
    if (!PLAN_POSTURE_TOOLS.has(ts.name)) reasons.set(ts.name, "hidden: withheld by plan posture");
  }
  return { ...surface, visible: surface.visible.filter(allowed), callable: surface.callable.filter(allowed), reasons };
}

/**
 * The plan surface: the posture-restricted surface plus `request_user_input`
 * when user interaction is wired. Otherwise this IS {@link restrictSurfaceToPosture}.
 */
export function planPostureSurface(
  resolved: ResolvedToolSurface,
  input: Pick<KernelInput, "posture" | "metaTools">,
  askSchema: ToolSchema,
): ResolvedToolSurface {
  const base = restrictSurfaceToPosture(resolved);
  if (!planAskOn(input)) return base;
  const withAsk = (list: readonly ToolSchema[]): readonly ToolSchema[] => [
    ...list.filter((t) => t.name !== askSchema.name),
    askSchema,
  ];
  const reasons = new Map(base.reasons);
  reasons.set(askSchema.name, "visible: plan posture may ask the user");
  const universe = resolved.universe.some((u) => u.name === askSchema.name)
    ? resolved.universe
    : [...resolved.universe, askSchema];
  return { universe, visible: withAsk(base.visible), callable: withAsk(base.callable), reasons };
}

/**
 * The execute-side context line for findings recorded while planning; undefined
 * when none. Rides the environment-notice channel (think.ts), rendered once.
 */
export function planFindingsLine(input: Pick<KernelInput, "posture" | "planFindings">): string | undefined {
  const findings = input.planFindings ?? [];
  if (isPlanPosture(input) || findings.length === 0) return undefined;
  return `Findings from planning: ${findings.map((f) => `${f.tool}: ${f.summary}`).join("; ")}.`;
}

/**
 * The universe the tool-INDEX mechanism (opt-in) may disclose/promote from.
 * Under plan it is the visible set, so the index can never re-expose a
 * posture-withheld tool (promotion would otherwise make it FC-callable).
 */
export const toolIndexUniverse = (
  surface: Pick<ResolvedToolSurface, "universe" | "visible">,
  carrier: { readonly posture?: RunPosture },
): ResolvedToolSurface["universe"] => (isPlanPosture(carrier) ? surface.visible : surface.universe);

/** Names of calls plan posture blocked so far, read off the observation steps (deterministic). */
export function blockedPostureCalls(steps: readonly ReasoningStep[]): readonly string[] {
  const names: string[] = [];
  for (const s of steps) {
    if (s.type !== "observation" || !s.content.includes(BLOCK_MARKER)) continue;
    const toolName = s.metadata?.observationResult?.toolName;
    if (typeof toolName === "string") names.push(toolName);
  }
  return names;
}

/**
 * Posture-derived overrides folded into the KernelInput at the merge boundary.
 * `requiredTools` is cleared (posture beats the classifier): no required-tool
 * gate, pressure nudge or terminal check may fail/force a plan-only run.
 */
export function postureInputOverrides(posture: RunPosture | undefined): {
  readonly posture?: RunPosture;
  readonly requiredTools?: readonly string[];
  readonly requiredToolQuantities?: Readonly<Record<string, number>>;
} {
  return posture === "plan" ? { posture: "plan", requiredTools: [], requiredToolQuantities: {} } : {};
}

/** Guidance fields preserved under plan posture (corrective recovery only; execute nudges and env notices stay suppressed). */
export const PLAN_POSTURE_PRESERVED_GUIDANCE_FIELDS: ReadonlySet<keyof PendingGuidance> = new Set([
  "errorRecovery",
  "loopDetected",
]);

/** Corrective recovery lines that survive plan-posture guidance suppression. */
export interface PlanPostureRecoveryGuidance {
  readonly errorRecovery?: string;
  readonly loopDetectedMessage?: string;
}

/**
 * The `Guidance:` block rendered under plan posture (the channel's block format,
 * as parts): the one posture line, optional plan-turn and tool catalog lines,
 * plus any corrective recovery lines (`loopDetected`, `errorRecovery`).
 */
export const planPostureGuidanceParts = (
  catalogLine?: string,
  turn?: { readonly base?: string; readonly lines: readonly string[] },
  recovery?: PlanPostureRecoveryGuidance,
): readonly TextPart[] => {
  const recoveryLines = [
    ...(recovery?.loopDetectedMessage?.trim() ? [recovery.loopDetectedMessage] : []),
    ...(recovery?.errorRecovery?.trim() ? [recovery.errorRecovery] : []),
  ];
  return guidanceBlockParts([
    turn?.base ?? PLAN_POSTURE_GUIDANCE,
    ...(turn?.lines ?? []),
    ...(catalogLine === undefined ? [] : [catalogLine]),
    ...recoveryLines,
  ]);
};

/** Ledger `origin` of the once-per-run posture signal. */
export const POSTURE_SIGNAL_ORIGIN = "policy/run-posture:posture-applied";

/**
 * Open the posture signal in the signal ledger ONCE per run (first plan think)
 * and emit its `harness-signal-injected`, so the guidance line the posture
 * renders is a tracked signal like every other (injected → rendered → effect).
 * Returns the stable ledger id; `undefined` outside plan posture.
 */
export function registerPostureSignal(
  state: KernelState,
  posture: RunPosture | undefined,
): Effect.Effect<{ readonly state: KernelState; readonly signalId: string } | undefined> {
  if (posture !== "plan") return Effect.succeed(undefined);
  const existing = (state.signalLedger ?? []).find((e) => e.origin === POSTURE_SIGNAL_ORIGIN);
  if (existing) return Effect.succeed({ state, signalId: existing.signalId });
  return injectSignal(state, {
    signalKind: "other",
    origin: POSTURE_SIGNAL_ORIGIN,
    content: PLAN_POSTURE_GUIDANCE,
    target: { policy: "other" },
    metadata: { posture: "plan", allowedTools: [...PLAN_POSTURE_TOOLS] },
  }).pipe(Effect.map((r) => ({ state: r.state, signalId: r.signalId })));
}

/**
 * Stamp the posture signal rendered the first time its guidance line actually
 * reaches the prompt (`renderedText` non-empty after any `prompt.guidance`
 * hook). Idempotent: later thinks are identity.
 */
export function stampPostureRendered(
  state: KernelState,
  signalId: string | undefined,
  renderedText: string | null | undefined,
  /** `callId` of the request that carries the line (context attribution §8). */
  llmCallId?: string,
): Effect.Effect<KernelState> {
  const entry = signalId === undefined ? undefined : (state.signalLedger ?? []).find((e) => e.signalId === signalId);
  if (!entry || entry.state !== "open" || !renderedText || renderedText.trim().length === 0) return Effect.succeed(state);
  return emitSignalRendered({
    taskId: state.taskId,
    iteration: state.iteration,
    signalId: entry.signalId,
    renderedInIter: state.iteration,
    renderedSection: "guidance",
    ...(llmCallId !== undefined ? { llmCallId } : {}),
  }).pipe(
    Effect.as(
      transitionState(state, {
        signalLedger: markRendered(state.signalLedger ?? [], entry.signalId, state.iteration, state.steps.length),
      }),
    ),
  );
}

/**
 * What the terminal plan-checklist step found, carried on the final
 * `posture-applied` event: `planNoSteps` is the explicit "no steps" signal;
 * `planSteps` counts the checklist items and `planSource` says who wrote them.
 */
export type PlanChecklistOutcome =
  | { readonly planSteps: number; readonly planSource: "recorded" | "harness-derived" }
  | { readonly planSteps: 0; readonly planNoSteps: true };

/** Emit the `posture-applied` signal for one think pass (no-op outside plan posture). */
export function emitPostureApplied(args: {
  readonly posture: RunPosture | undefined;
  /** Stable ledger id of the posture signal (see {@link registerPostureSignal}). */
  readonly signalId?: string;
  readonly taskId: string;
  readonly iteration: number;
  readonly steps: readonly ReasoningStep[];
  /** Terminal plan-checklist outcome (`loop/plan-checklist-step.ts`); absent on in-loop passes. */
  readonly plan?: PlanChecklistOutcome;
}): Effect.Effect<void> {
  if (args.posture !== "plan") return Effect.void;
  const blocked = blockedPostureCalls(args.steps);
  return emitGuardFired({
    taskId: args.taskId,
    iteration: args.iteration,
    guard: POSTURE_APPLIED_GUARD,
    outcome: blocked.length > 0 ? "block" : "pass",
    reason: "plan posture: tool surface restricted, execute-oriented guidance suppressed",
    metadata: {
      posture: "plan",
      allowedTools: [...PLAN_POSTURE_TOOLS],
      blockedCalls: [...blocked],
      ...(args.plan !== undefined ? args.plan : {}),
      ...(args.signalId !== undefined ? { signalId: args.signalId } : {}),
    },
  });
}
