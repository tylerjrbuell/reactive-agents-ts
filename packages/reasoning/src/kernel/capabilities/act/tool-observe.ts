/**
 * tool-observe.ts — Canonical "execute one tool, observe the result" primitive.
 *
 * THE single way a single tool call is executed-and-observed in the reasoning
 * package. Wraps the existing `executeNativeToolCall` core plus every
 * cross-cutting observation capability (compress, fact-extract, build obs step,
 * emit ToolCall* events, emit Compose tags), each config-gated so callers opt
 * into exactly what they need:
 *   - kernel act single path: pipeline (compose) + errorRecovery + LLM-facts,
 *     pre-healed upstream, hooks emit ToolCall* events (NOT this primitive).
 *   - plan-execute tool_call: pipeline (compose) + heal-internally + preprocess
 *     (sanitize) + emitToolCallEvents; no LLM-facts, no verifier/memory.
 *
 * Verifier + semantic-memory are intentionally NOT here yet — see Phase E of
 * the canonical-tool-execution plan (they unify a pre-existing kernel
 * single/batch asymmetry as a separate, visible behavior change).
 */
import { Effect, Option, Ref } from "effect";
import { ObservableLogger, type LogEvent } from "@reactive-agents/observability";
import { matchesAllowedTool, runHealingPipeline, withPreApprovedToolCall, type ToolCallSpec } from "@reactive-agents/tools";
import type { ResultCompressionConfig } from "@reactive-agents/tools";
import {
  emitToCompose,
  emitErrorSwallowed,
  errorTag,
  type HarnessPipeline,
  type KernelStateLike,
  type RunControllerLike,
  type TaskContract,
  type ToolEffectSpec,
  type ToolEffectOutcome,
  toolEffectIdentityKey,
  canonicalToolArgsJson,
} from "@reactive-agents/core";
import { getRunSlot, recoveredToolEffectsSlot, runControllerSlot } from "@reactive-agents/core/internal/run-scope";
import { LLMService } from "@reactive-agents/llm-provider";
import { executeNativeToolCall, extractObservationFacts, truncateForStatusLine } from "./tool-execution.js";
import { preflightGatedCall, resolveBlockApproval, type BlockApprovalOutcome } from "./approval-gate.js";
import { dynamicAllowedFromLoadedMcp } from "./allowed-tools-match.js";
import { resolveBatchBlockApprovals } from "./batch-approval.js";
import { makeStep } from "../sense/step-utils.js";
import { META_TOOLS } from "../../state/kernel-constants.js";
import { type RunLedger } from "../../ledger/run-ledger.js";
import { recordApprovalJudged, recordToolDispatch } from "../../ledger/emit.js";
import { appendAnnounced, ledgerSinkTarget } from "../../ledger/ledger-sink.js";
import { makeObservationResult, TOOL_POLICY_OUTCOME } from "../../utils/observation-helpers.js";
import { toolCallCompletedEvent, toolCallStartedEvent } from "../../utils/tool-call-events.js";
import { publishReasoningStep } from "../../utils/service-utils.js";
import type { StrategyServices } from "../../utils/service-utils.js";
import { RunEnvelope } from "../../envelope/run-envelope.js";
import { emitBudgetRefusal, type ToolCallBudget } from "../decide/tool-call-budget.js";
import {
  contextFromObservation,
  type VerificationContext,
  type VerificationResult,
} from "../verify/verifier.js";
import type { ContextProfile } from "../../../context/context-profile.js";
import type { ReasoningStep } from "../../../types/index.js";
import type { RunPosture } from "@reactive-agents/core";
import { PLAN_POSTURE_TOOLS, planPostureBlockMessage } from "../../policy/run-posture.js";
import { planTurnTools, type PlanReconInput } from "../../policy/plan-recon.js";
import type {
  KernelState,
  ToolServiceInstance,
} from "../../state/kernel-state.js";
import type { ToolSchema } from "../attend/tool-formatting.js";
import { conversationChars } from "../attend/recall-read.js";
import { standingRunControl } from "../../utils/run-control-race.js";
import { maxIterationsOf } from "../../state/max-iterations.js";

/**
 * Marks a call refused before execution (tool policy, call budget, approval,
 * no tool service): it never ran, so open work never owes it (open-work.ts).
 */
const NEVER_RAN = { notExecuted: true } as const;

export interface ToolObserveContext {
  readonly iteration: number;
  readonly phase: "act";
  readonly strategy: string;
  /** kernel: asKernelStateLike(state); plan-execute: synthetic minimal view. */
  readonly state: KernelStateLike;
  readonly callId: string;
  /** Set by callers that pre-heal upstream (kernel). When a `heal` config is
   *  supplied instead, the primitive computes this itself. */
  readonly healed?: boolean;
  /** The model's ACTUAL toolbox this turn (filtered prompt schemas). Recovery
   *  hints may only name tools present here — the registry also lists
   *  built-ins the schema withheld. Absent ⇒ hints name no tool. */
  readonly schemas?: readonly ToolSchema[];
  /**
   * Framework-minted durable-effect id for THIS dispatch, in
   * `fx-<taskId>-<iteration>-<index>` form (minted by the caller — the kernel
   * act phase uses `mintToolEffectId`). Threaded only by the kernel act paths.
   * Present ⇒ the run's controller (`runControllerSlot`) `onToolEffectStart` /
   * `onToolEffectEnd` observers (both AWAITED promises) fire around execution
   * when a durable controller exists (GH #262). Absent ⇒ no effect record is
   * written — zero cost (plan-execute/blueprint callers are not yet threaded;
   * ordinary runs have no durable controller at all).
   */
  readonly effectId?: string;
  /**
   * The kernel act path already ran `evaluateToolPolicy` for this call, with
   * the run's plan-recon budget in hand. The primitive then skips its own
   * plan-posture re-check, which has no step record and so would re-block a
   * budgeted recon call. Non-kernel callers leave it absent (posture blocks all).
   */
  readonly kernelGated?: boolean;
}

export interface ToolObserveHealConfig {
  readonly schemas: readonly ToolSchema[];
  readonly fileToolNames: ReadonlySet<string>;
  readonly cwd: string;
}

export interface ToolObserveConfig {
  readonly compression?: ResultCompressionConfig;
  readonly profile?: ContextProfile;
  /** Present ⇒ compressed result auto-stored under its key; absent ⇒ no store. */
  readonly scratchpad?: Map<string, string>;
  /** plan-execute's sanitizeToolOutput, applied pre-normalize/compress. */
  readonly preprocess?: (raw: string) => string;
  /** Strip [STORED:]/recall() dead pointers from compressed display content. */
  readonly stripDeadStorageHints?: (content: string, toolName: string) => string;
  /** Run the LLM fact-extraction pass (kernel shouldExtract); off for plan-execute. */
  readonly extractFactsLLM?: boolean;
  /** Compose pipeline. Absent ⇒ tag emission is a no-op (obs step still built). */
  readonly pipeline?: HarnessPipeline;
  /** Adapter error-recovery (kernel binds adapter+missingTools; plan-execute omits). */
  readonly errorRecovery?: (toolName: string, errorContent: string) => string | undefined;
  /** Present ⇒ primitive heals internally + computes ctx.healed (plan-execute). */
  readonly heal?: ToolObserveHealConfig;
  /** Emit ToolCallStarted/Completed (plan-execute has no hooks; kernel keeps false). */
  readonly emitToolCallEvents?: boolean;
  readonly eventBus?: StrategyServices["eventBus"];
  readonly taskId?: string;
  readonly kernelPass?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  /** Caller's own emitLog (kernel + plan-execute share the same shape). When
   *  omitted the primitive resolves ObservableLogger itself. */
  readonly emitLog?: (event: LogEvent) => Effect.Effect<void, never>;
  /**
   * When present WITH `verifierContext`, the primitive attaches a structured
   * `VerificationResult` to the obsStep metadata. `verify()` is sync + pure
   * (no LLM). The kernel's batch tool-execution path always passes this; the
   * single-call path never does (that symmetry was previously an opt-in
   * mechanism, `RA_TOOL_OBSERVE_SYMMETRY`, removed 2026-09-15 — DELETE
   * verdict, see wiki/Decisions/2026-09-15-experimental-flag-verdicts.md).
   * Absent ⇒ no verification.
   */
  readonly verifier?: { readonly verify: (ctx: VerificationContext) => VerificationResult };
  /** Inputs the verifier consults — built from kernel state by the caller. */
  readonly verifierContext?: {
    readonly task: string;
    readonly priorSteps: readonly ReasoningStep[];
    readonly requiredTools?: readonly string[];
    readonly toolsUsed: ReadonlySet<string>;
  };
  /**
   * Tool-policy enforcement (P0-4, a SAFETY gate). When either field is present
   * the primitive BLOCKS a violating tool BEFORE dispatch — returning a normal
   * `ToolObserveResult` with `success:false` and the blocked observation
   * (mirrors act.ts:378-392), never widening the `never` error channel. This is
   * THE single choke point every hand-rolled strategy (plan-execute / blueprint
   * / any inline caller) inherits, so a forbidden or hallucinated tool arriving
   * via a planned step can no longer execute. META_TOOLS always bypass.
   * BOTH absent ⇒ the primitive soft-reads the RunEnvelope and derives a
   * deny-list from its declared `taskContract` instead (Cascade Task 7 — see
   * `forbiddenToolsFromContract`); an explicit field here always wins over
   * that derivation. No envelope + no contract ⇒ no policy check, byte-
   * identical to pre-Task-7 (the kernel act path enforces upstream via
   * `evaluateToolPolicy` and passes no policy here).
   */
  readonly allowedTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
  /**
   * RunLedger sink (C8). When present, the primitive appends the canonical
   * `tool-invocation` + `tool-result` ledger entries for THIS executed call —
   * byte-identical to what the kernel's `transitionState` step-projection mints
   * (the tool-result is derived from the built obsStep via `stepToEntries`) — so
   * plan-execute / blueprint get queryable tool-usage + deliverable receipts.
   * The kernel path passes NO sink (it already projects steps→ledger at the
   * transition chokepoint), so there is no double-mint. Absent ⇒ no ledger mint
   * (byte-identical).
   */
  readonly ledgerSink?: Ref.Ref<RunLedger>;
  /**
   * Direct-dispatch call budget (`maxCallsPerTool`), from the strategy run
   * (`StrategyRun.toolCallBudget`). A call over its cap is refused before
   * dispatch: a failed observation plus a `guard-fired{guard:"tool-gate"}`.
   * The kernel act path passes none (its think-phase gate enforces the caps).
   */
  readonly callBudget?: ToolCallBudget;
  /** Pre-resolved block-mode approval outcomes keyed by callId (atomic batch approval, GH #327). */
  readonly preResolvedApprovals?: ReadonlyMap<string, BlockApprovalOutcome>;
}

export interface ToolObserveResult {
  readonly obsStep: ReasoningStep;
  readonly content: string;
  /** Pre-compression, post-preprocess/normalize content. plan-execute synthesis
   *  renders the complete data here, not the compressed `content` preview. */
  readonly fullResult?: string;
  readonly success: boolean;
  readonly storedKey?: string;
  readonly delegatedToolsUsed?: readonly string[];
  readonly extractedFact?: string;
  readonly durationMs: number;
  readonly healed: boolean;
  /** Post-heal args (D-2026-07-28-D): the resolved absolute-path arguments the
   *  tool actually ran with, same as what `ToolCallCompleted`/the trace record.
   *  Callers that mint their own ledger entry with pre-heal args (plan-execute's
   *  `step-executor.ts`) should use this instead so the ledger matches the
   *  trace on every path-taking tool call. */
  readonly healedArgs: Record<string, unknown>;
}

const defaultEmitLog = (event: LogEvent): Effect.Effect<void, never> =>
  Effect.serviceOption(ObservableLogger).pipe(
    Effect.flatMap((opt) =>
      opt._tag === "Some"
        ? opt.value
            .emit(event)
            .pipe(
              Effect.catchAll((err) =>
                emitErrorSwallowed({
                  site: "reasoning/src/kernel/capabilities/act/tool-observe.ts:emitLog",
                  tag: errorTag(err),
                }),
              ),
            )
        : Effect.void,
    ),
  );

// ─── Durable tool-effect observers (GH #262) ─────────────────────────────────

const formatObserverError = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * AWAIT one promise-returning tool-effect observer (pre-dispatch
 * `onToolEffectStart` / post-outcome `onToolEffectEnd`) without ever killing
 * the dispatch path (R11 observe-failures-are-warns precedent): the durable
 * record is the controller's responsibility, so a rejecting/throwing observer
 * is warn-surfaced and swallowed — it must never fail a tool call that
 * actually ran, nor skip the counterpart record.
 */
const awaitToolEffectObserver = (
  promise: Promise<unknown>,
  site: string,
): Effect.Effect<void, never> =>
  Effect.tryPromise({
    try: () => promise,
    catch: (err) =>
      new Error(`[durable-tool-effect] ${site} failed: ${formatObserverError(err)}`),
  }).pipe(
    Effect.catchAll((err) => Effect.logWarning(err.message)),
  );

// ─── Tool-policy gate (P0-4) — ONE decision shared by act.ts + the primitive ──

/** Allow/deny policy the tool-observe gate enforces. Both fields optional. */
export interface ToolPolicy {
  readonly allowedTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
  /** Run posture: `"plan"` blocks every tool (`PLAN_POSTURE_TOOLS` is empty) and, unlike the META bypass, applies to META tools too. */
  readonly posture?: RunPosture;
  /** Plan recon (opt-in): read-only tools plan posture still lets run this turn (`policy/plan-recon.ts`). Absent ⇒ none. */
  readonly reconAllowed?: ReadonlySet<string>;
}

/**
 * Policy fields a `KernelInput` carries (act.ts spreads this at both gate sites).
 * `state` + `steps` (+ `pending`: calls dispatched earlier in the same batch) let
 * plan recon enforce its budget at the gate; without the recon flag they are unread.
 */
export function toolPolicyFromInput(
  input: PlanReconInput,
  state?: Pick<KernelState, "iteration" | "meta">,
  steps: readonly ReasoningStep[] = [],
  pending: readonly { readonly name: string }[] = [],
): Pick<ToolPolicy, "allowedTools" | "posture" | "reconAllowed"> {
  const recon = input.posture === "plan" && input.harness?.planRecon === true && state !== undefined
    ? planTurnTools(input, { iteration: state.iteration, maxIterations: maxIterationsOf(state.meta), steps, pending: pending.map((c) => c.name) }).recon
    : undefined;
  const effectiveAllowed = dynamicAllowedFromLoadedMcp(input.allowedTools, steps);
  return {
    ...(effectiveAllowed !== undefined ? { allowedTools: effectiveAllowed } : {}),
    ...(input.posture === "plan" ? { posture: input.posture } : {}),
    ...(recon !== undefined ? { reconAllowed: recon } : {}),
  };
}

/** A policy verdict: blocked (with the observation message) or permitted. */
export type ToolPolicyDecision =
  | { readonly blocked: true; readonly message: string }
  | { readonly blocked: false };

/**
 * Pure tool-policy decision (P0-4). The SINGLE gate the kernel act path and the
 * canonical primitive both delegate to — so there are not two independent
 * allow/deny implementations to drift (boundary-first). Rules:
 *   - META_TOOLS always pass (mirrors act.ts:367 unconditional bypass).
 *   - `forbiddenTools` (the contract deny-list) beats everything.
 *   - a non-empty `allowedTools` is a hard whitelist.
 * The `allowedTools` block message is BYTE-IDENTICAL to the legacy act.ts:375
 * text so the kernel path's observable behavior is unchanged.
 */
/**
 * Derive the deny-list a declared `TaskContract` implies (Cascade Task 7). Pure
 * — the SAME derivation `code-action.ts` (and `plan-execute.ts`/`blueprint.ts`)
 * compute inline from `envelope.policy.taskContract`, extracted here so it is
 * ONE function instead of N copies. `executeToolAndObserve` calls this itself
 * as an envelope-derived FALLBACK (see below) so a caller that forgets to
 * derive-and-thread the deny-list still inherits the contract's forbidden
 * tools, closing the gap on non-kernel tool paths (plan-execute `tool_call`
 * leaves, the blueprint worker, and any future caller).
 */
export function forbiddenToolsFromContract(contract?: TaskContract): readonly string[] {
  return contract?.tools?.filter((t) => t.kind === "forbidden").map((t) => t.name) ?? [];
}

export function evaluateToolPolicy(toolName: string, policy: ToolPolicy): ToolPolicyDecision {
  if (policy.posture === "plan" && !PLAN_POSTURE_TOOLS.has(toolName) && policy.reconAllowed?.has(toolName) !== true) {
    return { blocked: true, message: planPostureBlockMessage(toolName, policy.reconAllowed !== undefined) };
  }
  if (META_TOOLS.has(toolName)) return { blocked: false };
  const forbidden = policy.forbiddenTools ?? [];
  if (forbidden.includes(toolName)) {
    return {
      blocked: true,
      message: `[Tool "${toolName}" is forbidden by contract — blocked.]`,
    };
  }
  const allowed = policy.allowedTools;
  if (allowed !== undefined && !matchesAllowedTool(toolName, allowed)) {
    return {
      blocked: true,
      message: `[Tool "${toolName}" is not in allowedTools — blocked. Allowed: ${allowed.join(", ") || "(none)"}]`,
    };
  }
  return { blocked: false };
}

/** One call in a batch, plus the per-call fields `ToolObserveContext` needs. */
export interface ToolObserveBatchCall {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly rationale?: { readonly why: string; readonly confidence?: number };
  readonly callId: string;
  /** Pre-healed upstream, or left
   *  for `config.heal` to compute internally when that config is supplied. */
  readonly healed?: boolean;
  /** Per-member framework-minted durable-effect id (see
   *  `ToolObserveContext.effectId`). The kernel act batch path mints one per
   *  member from its dispatch position; absent ⇒ no effect record (zero cost). */
  readonly effectId?: string;
}

/** A single member's result, carrying back the call identity for the caller's
 *  own per-call bookkeeping (action-step duration patch, toolsUsed, etc). */
export interface ToolObserveBatchResult extends ToolObserveResult {
  readonly callId: string;
  readonly toolName: string;
}

/**
 * Batch-capable entry point (one execution boundary, 2026-08-18). Runs N calls
 * through the SAME per-call pipeline `executeToolAndObserve` runs for one call
 * (heal/tool-policy/approval/execute/errorRecovery/fact-extraction/verification,
 * each still config-gated exactly as before) — the single-call path is the
 * degenerate `calls.length === 1` case of this same primitive, not a second
 * implementation. Concurrency lets a caller keep today's "all members race in
 * parallel" behavior (kernel parallel-batch loop) or force sequential (1).
 *
 * Consolidates the kernel act.ts parallel-batch loop's hand-duplicated
 * `resolveBlockApproval` / `adapter.errorRecovery?.()` / `extractObservationFacts`
 * / `defaultVerifier.verify()` call sites — see
 * wiki/Planning/Implementation-Plans/2026-08-18-step-3-one-execution-boundary.md §3b.
 *
 * NOTE on verification ordering: when `config.verifierContext.priorSteps` is a
 * single snapshot shared by every member (the natural way to call this for a
 * concurrent batch), each member's `verify()` sees the SAME priorSteps — it does
 * NOT accumulate sibling results within the same batch turn the way the old
 * act.ts loop did (which verified sequentially in a post-processing `for`, so
 * result[1]'s verify() saw result[0]'s freshly-appended obsStep). This is a
 * known, deliberate, documented behavior delta — see the UpwardReport for this
 * branch. It does not affect cross-turn behavior: the next iteration's
 * `state.steps` still includes every member's obsStep as normal.
 */
export function executeToolAndObserveBatch(
  toolService: Option.Option<ToolServiceInstance>,
  calls: readonly ToolObserveBatchCall[],
  ctx: Omit<ToolObserveContext, "callId" | "healed" | "schemas"> & {
    readonly schemas?: readonly ToolSchema[];
  },
  config: ToolObserveConfig,
  concurrency: number,
): Effect.Effect<readonly ToolObserveBatchResult[], never, LLMService> {
  return Effect.gen(function* () {
    let effectiveConfig = config;
    if (calls.length > 1 && config.preResolvedApprovals === undefined) {
      const envelopeOpt = yield* Effect.serviceOption(RunEnvelope);
      const policy = Option.getOrUndefined(envelopeOpt)?.rails.approvalPolicy;
      if (policy?.mode === "block") {
        const preResolved = yield* resolveBatchBlockApprovals(
          calls.map((c) => ({ callId: c.callId, toolName: c.toolName, args: c.args })),
          policy,
          { iteration: ctx.iteration },
          toolService,
        );
        if (preResolved !== undefined) {
          effectiveConfig = { ...config, preResolvedApprovals: preResolved };
        }
      }
    }
    return yield* Effect.all(
      calls.map((call) =>
        executeToolAndObserve(
          toolService,
          { toolName: call.toolName, args: call.args, rationale: call.rationale },
          { ...ctx, callId: call.callId, healed: call.healed, effectId: call.effectId },
          effectiveConfig,
        ).pipe(
          Effect.map(
            (result): ToolObserveBatchResult => ({
              ...result,
              callId: call.callId,
              toolName: call.toolName,
            }),
          ),
        ),
      ),
      { concurrency: Math.max(1, concurrency) },
    );
  });
}

export function executeToolAndObserve(
  toolService: Option.Option<ToolServiceInstance>,
  call: {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly rationale?: { readonly why: string; readonly confidence?: number };
  },
  ctx: ToolObserveContext,
  config: ToolObserveConfig,
): Effect.Effect<ToolObserveResult, never, LLMService> {
  const emitLog = config.emitLog ?? defaultEmitLog;

  return Effect.gen(function* () {
    // ── 1. Heal (only when caller asked for internal healing) ────────────────
    let toolName = call.toolName;
    let args = call.args;
    let healed = ctx.healed ?? false;
    if (config.heal) {
      const rawTc: ToolCallSpec = { id: ctx.callId, name: call.toolName, arguments: call.args };
      // Schemas pass through whole: every parameter field (`semantic` for
      // the value-shape stage, ...) reaches the pipeline.
      const healResult = runHealingPipeline(
        rawTc,
        config.heal.schemas,
        config.heal.fileToolNames,
        config.heal.cwd,
        {},
        {},
      );
      if (healResult.succeeded) {
        const healedCall = healResult.call;
        healed = healedCall.name !== rawTc.name || healedCall.arguments !== rawTc.arguments;
        toolName = healedCall.name;
        args = (healedCall.arguments as Record<string, unknown>) ?? {};
      } else {
        // Unrepairable — surface the cause before the tool fails.
        yield* emitToCompose(config.pipeline, "nudge.healing-failure",
          `healing-pipeline could not repair call to "${call.toolName}" — no schema match in registry`,
          {
            iteration: ctx.iteration,
            phase: "act",
            state: ctx.state,
            strategy: ctx.strategy,
            trigger: "healing-failure",
            severity: "warn",
          },
        );
      }
    }

    // ── 1b. Tool-policy gate (P0-4) — THE single choke point ─────────────────
    // Enforce allowed/forbidden HERE so every caller inherits the same gate.
    // A block is NOT an error: return a normal failed ToolObserveResult carrying
    // the blocked observation (mirrors act.ts:378-392), keeping the `never`
    // error channel. Checked against the post-heal `toolName` (what would
    // actually run). The kernel act path blocks upstream via `evaluateToolPolicy`
    // and passes no policy, so a blocked tool never reaches here on that path.
    //
    // Cascade Task 7 — envelope-derived fallback: when the CALLER supplied no
    // explicit policy at all (both fields undefined), soft-read the RunEnvelope
    // and derive a deny-list from its declared `taskContract` via the same
    // `forbiddenToolsFromContract` helper code-action.ts uses. This is what
    // closes the gap for a non-kernel tool path that forgets to derive-and-
    // thread the deny-list by hand (plan-execute `tool_call` leaves, blueprint
    // worker, or any future caller) — the seam itself now enforces the
    // contract instead of relying on every caller to remember to.
    // An EXPLICIT config.allowedTools/forbiddenTools (even an empty array) is
    // the caller's own decision and WINS outright — no envelope read happens.
    // Soft read only (`Effect.serviceOption`): does NOT widen this function's
    // R channel (stays `LLMService` alone) — a run with no envelope in scope
    // degrades to today's behavior rather than failing to compile or throwing.
    // No envelope + no declared contract ⇒ byte-identical to pre-Task-7.
    // Soft-read the ambient RunEnvelope ONCE — shared by the tool-policy
    // fallback (below) and the block-mode approval gate (§1c). `serviceOption`
    // does not widen this function's R channel: no envelope in scope degrades
    // both to today's behavior rather than failing to compile.
    const envelopeOpt = yield* Effect.serviceOption(RunEnvelope);
    const envelope = Option.getOrUndefined(envelopeOpt);

    const explicitPolicyGiven =
      config.allowedTools !== undefined || config.forbiddenTools !== undefined;
    let policyAllowedTools = config.allowedTools;
    let policyForbiddenTools = config.forbiddenTools;
    if (!explicitPolicyGiven) {
      const derivedForbidden = forbiddenToolsFromContract(envelope?.policy.taskContract);
      if (derivedForbidden.length > 0) {
        policyForbiddenTools = derivedForbidden;
      }
    }
    const emitEarlyToolOutcome = (
      content: string,
      opts: { readonly success: boolean; readonly policyRefusal?: boolean },
    ): Effect.Effect<void, never> => {
      if (!config.emitToolCallEvents || !config.eventBus) return Effect.void;
      const ids = { taskId: config.taskId ?? "reasoning", toolName, callId: ctx.callId, iteration: ctx.iteration, args };
      return Effect.gen(function* () {
        yield* publishReasoningStep(config.eventBus!, toolCallStartedEvent(ids));
        yield* publishReasoningStep(config.eventBus!, toolCallCompletedEvent({
          ...ids,
          durationMs: 0,
          success: opts.success,
          ...(config.kernelPass ? { kernelPass: config.kernelPass } : {}),
          content,
          ...(opts.policyRefusal ? { outcome: TOOL_POLICY_OUTCOME, replaced: "tool-policy" as const } : {}),
        }));
      });
    };

    const policyPosture = envelope?.rails.posture === "plan" && ctx.kernelGated !== true ? envelope.rails.posture : undefined;
    if (policyAllowedTools !== undefined || policyForbiddenTools !== undefined || policyPosture !== undefined) {
      const decision = evaluateToolPolicy(toolName, {
        ...(policyPosture !== undefined ? { posture: policyPosture } : {}),
        ...(policyAllowedTools !== undefined ? { allowedTools: policyAllowedTools } : {}),
        ...(policyForbiddenTools !== undefined ? { forbiddenTools: policyForbiddenTools } : {}),
      });
      if (decision.blocked) {
        const obsStep = makeStep("observation", decision.message, {
          toolCallId: ctx.callId,
          observationResult: makeObservationResult(toolName, false, decision.message, NEVER_RAN),
        });
        // A refused call still reaches the trace as a call (plan-execute path only;
        // the kernel's hooks publish its own policy refusals in act.ts).
        yield* emitEarlyToolOutcome(decision.message, { success: false, policyRefusal: true });
        return {
          obsStep,
          content: decision.message,
          success: false,
          durationMs: 0,
          healed,
          healedArgs: args,
        } satisfies ToolObserveResult;
      }
    }

    // ── 1b'. Direct-dispatch call budget (maxCallsPerTool) ────────────────────
    // After the policy gate, so a blocked call never spends budget.
    const budgetRefusal = config.callBudget?.reserve(toolName);
    if (budgetRefusal !== undefined) {
      yield* emitBudgetRefusal({ taskId: config.taskId ?? "reasoning", iteration: ctx.iteration, toolName, reason: budgetRefusal, toolCallId: ctx.callId });
      yield* emitEarlyToolOutcome(budgetRefusal, { success: false, policyRefusal: true });
      return {
        obsStep: makeStep("observation", budgetRefusal, {
          toolCallId: ctx.callId,
          observationResult: makeObservationResult(toolName, false, budgetRefusal, NEVER_RAN),
        }),
        content: budgetRefusal,
        success: false,
        durationMs: 0,
        healed,
        healedArgs: args,
      } satisfies ToolObserveResult;
    }

    // ── 1d. Durable tool-effect recovery consult (GH #262) ────────────────────
    // Crash-resume seam: `recoveredToolEffectsSlot` is bound by the durable
    // resume path with the SUCCESS-visible tool-effect records of the crashed
    // run, keyed by tool + canonical args (provider ids are re-minted on
    // resume, so identity is WHAT was called). A matching "succeeded" record
    // means the effect ALREADY happened: inject the stored result WITHOUT
    // re-executing. "executing" records (ambiguous crash window) deliberately
    // fall through to a live dispatch — the caller-side reconciliation owns
    // that ambiguity. Null map (every normal run) ⇒ zero behavioral change.
    // Sits BEFORE the approval gate: an effect that already happened was
    // approved (or gate-free) in the crashed run — re-asking would re-prompt a
    // human, or deny-by-default refuse a call that cannot be undone anyway.
    // The tool-policy gate above still wins (a now-forbidden tool stays blocked).
    const recoveredEffects = yield* getRunSlot(recoveredToolEffectsSlot);
    const recoveredKey = toolEffectIdentityKey(toolName, canonicalToolArgsJson(args));
    const recoveredRecord = recoveredEffects?.get(recoveredKey);
    if (recoveredRecord?.status === "succeeded") {
      // Consume-once: a recorded effect answers exactly one re-derived call. A
      // later identical call (a poll, a re-read) is a NEW effect and must run.
      recoveredEffects?.delete(recoveredKey);
      const content = recoveredRecord.resultContent ?? "";
      const obsStep = makeStep("observation", content, {
        toolCallId: ctx.callId,
        observationResult: makeObservationResult(toolName, true, content),
        recoveredEffect: {
          effectId: recoveredRecord.effectId,
          toolCallId: recoveredRecord.toolCallId,
        },
      });
      yield* emitEarlyToolOutcome(content, { success: true });
      return {
        obsStep,
        content,
        ...(content !== "" ? { fullResult: content } : {}),
        success: true,
        durationMs: 0,
        healed,
        healedArgs: args,
      } satisfies ToolObserveResult;
    }

    // ── 1c. Block-mode approval gate (Durable HITL, Phase D) — THE choke point ─
    // The in-process half of `.withApprovalPolicy()`. `detach` pauses the run
    // UPSTREAM (act.ts / step-executor) and never reaches here as an un-approved
    // call; `block` decides each gated call HERE. DENY-BY-DEFAULT: a gated call
    // with no configured decider is refused (mirrors the tool-policy block
    // above — a failed observation, never a widened error channel). Every tool
    // path that flows through this primitive — kernel single, plan-execute,
    // blueprint, any future caller — inherits the gate. The kernel PARALLEL batch
    // reaches this primitive too: act.ts calls executeToolAndObserveBatch, the
    // batch entry point of the same primitive, so each batch member passes this gate.
    // 1c'. Preflight: a gated call its tool is certain to refuse (shell command
    // outside the allowlist) is never put to approval — the tool's own refusal
    // returns as a failed observation, so the model adapts at once.
    const preResolvedApproval = config.preResolvedApprovals?.get(ctx.callId);
    const preflightRefusal = preResolvedApproval !== undefined
      ? undefined
      : yield* preflightGatedCall(toolService, toolName, args, envelope?.rails.approvalPolicy, ctx.iteration);
    if (preflightRefusal !== undefined) {
      yield* emitEarlyToolOutcome(preflightRefusal, { success: false, policyRefusal: true });
      return {
        obsStep: makeStep("observation", preflightRefusal, {
          toolCallId: ctx.callId,
          observationResult: makeObservationResult(toolName, false, preflightRefusal, NEVER_RAN),
        }),
        content: preflightRefusal,
        success: false,
        durationMs: 0,
        healed,
        healedArgs: args,
      } satisfies ToolObserveResult;
    }

    const approval = preResolvedApproval ?? (yield* resolveBlockApproval(
      toolName,
      args,
      envelope?.rails.approvalPolicy,
      { iteration: ctx.iteration, toolService, agentId: config.agentId, sessionId: config.sessionId },
    ));
    if (approval.gated && !approval.approved) {
      const obsStep = makeStep("observation", approval.message, {
        toolCallId: ctx.callId,
        observationResult: makeObservationResult(toolName, false, approval.message, NEVER_RAN),
        ...(approval.judgment ? { approvalJudged: approval.judgment } : {}),
      });
      if (config.ledgerSink && approval.judgment) {
        const j = approval.judgment;
        yield* appendAnnounced(config.ledgerSink, (l) => recordApprovalJudged(l, j, ctx.iteration), ledgerSinkTarget(config.eventBus ?? Option.none(), config.taskId ?? "reasoning", config.agentId, "tool-observe.ledger-sink"));
      }
      yield* emitEarlyToolOutcome(approval.message, { success: false, policyRefusal: true });
      return { obsStep, content: approval.message, success: false, durationMs: 0, healed, healedArgs: args } satisfies ToolObserveResult;
    }

    // ── 2. ToolService unavailable → failed observation (parity with act.ts) ─
    if (Option.isNone(toolService)) {
      const content = `[Tool "${toolName}" requested but ToolService is not available]`;
      const obsStep = makeStep("observation", content, {
        toolCallId: ctx.callId,
        observationResult: makeObservationResult(toolName, false, content, NEVER_RAN),
      });
      yield* emitEarlyToolOutcome(content, { success: false });
      return {
        obsStep,
        content,
        success: false,
        durationMs: 0,
        healed,
        healedArgs: args,
      } satisfies ToolObserveResult;
    }

    // ── 3. Emit ToolCallStarted (plan-execute path only) ─────────────────────
    if (config.emitToolCallEvents && config.eventBus) {
      yield* publishReasoningStep(config.eventBus, toolCallStartedEvent({
        taskId: config.taskId ?? "reasoning",
        toolName,
        callId: ctx.callId,
        // Stamp the real iteration so plan-execute's tool-call-start is not -1.
        iteration: ctx.iteration,
        // Post-heal arguments, so a UI can show a call before it completes.
        args,
        ...(call.rationale && call.rationale.why
          ? {
              rationale: {
                why: call.rationale.why,
                ...(typeof call.rationale.confidence === "number"
                  ? { confidence: call.rationale.confidence }
                  : {}),
              },
            }
          : {}),
        ...(config.kernelPass ? { kernelPass: config.kernelPass } : {}),
      }));
    }

    // ── 3b. Durable tool-effect START record (GH #262) ───────────────────────
    // Fire-and-RESOLVE (awaits the controller promise) — the pre-effect
    // "executing" row must be committed BEFORE the world can change, or the
    // record is worth nothing. Only fires when the caller minted an effectId
    // (kernel act paths) AND a controller with the observer exists; observer
    // failures are warn-swallowed so dispatch never depends on durability.
    const durableCtl: RunControllerLike | null = yield* getRunSlot(runControllerSlot);
    let effectSpec: ToolEffectSpec | undefined;
    if (
      durableCtl !== null &&
      ctx.effectId !== undefined &&
      durableCtl.onToolEffectStart !== undefined
    ) {
      effectSpec = {
        effectId: ctx.effectId,
        toolName,
        toolCallId: ctx.callId,
        iteration: ctx.iteration,
        argsJson: canonicalToolArgsJson(args),
      };
      yield* awaitToolEffectObserver(
        durableCtl.onToolEffectStart(effectSpec),
        "onToolEffectStart",
      );
    }

    // ── 4. Execute + observe (shared core) ───────────────────────────────────
    yield* emitLog({ _tag: "tool_call", tool: toolName, iteration: ctx.iteration, timestamp: new Date() });
    const startMs = Date.now();
    const calledSchema = ctx.schemas?.find((s) => s.name === toolName);
    // Real-time run control (kernel/utils/run-control-race.ts): only a
    // terminate cuts a running tool (it interrupts the run's fiber). Pause and
    // stop wait for the tool to return: a cut tool is ambiguous and a resumed
    // run would call it again, which can repeat a write. A cut call still
    // closes its durable record: `interrupted`, with the verb when known.
    const rawExec = executeNativeToolCall(
      toolService.value,
      { id: ctx.callId, name: toolName, arguments: args },
      config.agentId ?? "reasoning-agent",
      config.sessionId ?? "reasoning-session",
      {
        ...(config.compression ? { compression: config.compression } : {}),
        ...(config.scratchpad ? { scratchpad: config.scratchpad } : {}),
        ...(config.profile ? { profile: config.profile } : {}),
        ...(config.preprocess ? { preprocess: config.preprocess } : {}),
        // The kernel's state carries its conversation; a synthetic view has none (0 used).
        contextUsedChars: conversationChars("messages" in ctx.state ? ctx.state.messages : undefined),
        // The model's ACTUAL toolbox this turn. A recovery hint may name a tool
        // only if it is here — the registry lists built-ins the schema withheld.
        // Absent schemas ⇒ empty set ⇒ hints name no tool, which is the safe
        // direction (see getRecoveryHint).
        exposedToolNames: new Set((ctx.schemas ?? []).map((s) => s.name)),
        // The called tool's exposed schema: a rejected-arguments hint shows it.
        ...(calledSchema !== undefined ? { toolSchema: calledSchema } : {}),
      },
    );
    const exec = yield* (approval.gated && approval.approved ? withPreApprovedToolCall(toolName, args)(rawExec) : rawExec).pipe(
      Effect.onInterrupt(() => {
        if (effectSpec === undefined || durableCtl?.onToolEffectEnd === undefined) return Effect.void;
        const kind = standingRunControl(durableCtl);
        return awaitToolEffectObserver(
          durableCtl.onToolEffectEnd(effectSpec, kind === undefined ? { status: "interrupted" } : { status: "interrupted", kind }),
          "onToolEffectEnd",
        );
      }),
    );
    const durationMs = Date.now() - startMs;

    // ── 4b. Durable tool-effect END record (GH #262) ─────────────────────────
    // Awaited immediately after the outcome is known: a crash can never fall
    // between "effect happened" and "outcome durable" except inside the tool
    // call itself — precisely the ambiguity the "executing" status encodes.
    // Success records the FULL pre-compression content (`fullContent`) so a
    // resumed run can inject a complete result without re-executing the tool.
    if (effectSpec !== undefined && durableCtl?.onToolEffectEnd !== undefined) {
      const outcome: ToolEffectOutcome = exec.success
        ? { status: "succeeded", resultContent: exec.fullContent ?? exec.content }
        : { status: "failed", errorText: exec.content };
      yield* awaitToolEffectObserver(
        durableCtl.onToolEffectEnd(effectSpec, outcome),
        "onToolEffectEnd",
      );
    }

    yield* emitLog({
      _tag: "tool_result",
      tool: toolName,
      duration: durationMs,
      status: exec.success ? "success" : "error",
      ...(exec.success ? {} : { error: truncateForStatusLine(exec.content) }),
      timestamp: new Date(),
    });

    // ── 5. Emit ToolCallCompleted (plan-execute path only) ───────────────────
    if (config.emitToolCallEvents && config.eventBus) {
      yield* publishReasoningStep(config.eventBus, toolCallCompletedEvent({
        taskId: config.taskId ?? "reasoning",
        toolName,
        callId: ctx.callId,
        durationMs,
        success: exec.success,
        iteration: ctx.iteration,
        ...(config.kernelPass ? { kernelPass: config.kernelPass } : {}),
        args,
        content: exec.content,
        outcome: exec,
      }));
    }

    // ── 6. Error-recovery guidance (config-bound) ────────────────────────────
    let obsContent = exec.content;
    if (!exec.success && config.errorRecovery) {
      const recovery = config.errorRecovery(toolName, exec.content);
      if (recovery) obsContent = `${exec.content}\n\n[Recovery guidance: ${recovery}]`;
    }

    // ── 7. LLM fact extraction (kernel shouldExtract path) ───────────────────
    // discover-tools exemption (2026-08-19, same root cause as
    // compressToolResult's exemption in tool-formatting.ts — see
    // wiki/Planning/Implementation-Plans/2026-08-19-lightweight-tool-index-progressive-disclosure.md
    // §6e root cause 2). Fixing the length-based preview compressor
    // uncovered a SECOND, independent compression path: with the raw dump
    // now reaching here, LLM fact-extraction paraphrased discover-tools'
    // exact name→description directory listing into a lossy "key facts"
    // summary — confirmed live to fabricate an answer (echoed the query's
    // own transaction ID back as if it were the looked-up value; the real
    // target tool's exact name never survived the paraphrase). A directory
    // listing where exact names matter for subsequent tool-calling must
    // never go through an LLM summarization pass — there is nothing to
    // "extract," every line is already the payload.
    // `recall` too: it returns stored evidence the model asked for in full.
    if (exec.success && config.extractFactsLLM && toolName !== "discover-tools" && toolName !== "recall") {
      const extracted = yield* extractObservationFacts(
        toolName,
        exec.content,
        args,
        config.compression?.budget ?? 800,
        config.taskId ? { taskId: config.taskId } : undefined,
      );
      if (extracted) obsContent = `[${toolName} result — key facts]\n${extracted}`;
    }

    // ── 8. strip dead storage hints (plan-execute display path) ──────────────
    const displayContent = config.stripDeadStorageHints
      ? config.stripDeadStorageHints(obsContent, toolName)
      : obsContent;

    // ── 9. Build the observation step — metadata guaranteed ──────────────────
    const obsResult = makeObservationResult(toolName, exec.success, displayContent, {
      ...(exec.delegatedToolsUsed ? { delegatedToolsUsed: exec.delegatedToolsUsed } : {}),
      // Wave 5.3 — child completion envelopes ride the observation (NOT the
      // display text) so the parent terminal can join them worst-of. Set only
      // on delegation-tool results; every other tool is byte-identical.
      ...(exec.childEnvelopes && exec.childEnvelopes.length > 0 ? { childEnvelopes: [...exec.childEnvelopes] } : {}),
      // The tool said nothing ran, or the tool is not on the surface (tool-execution.ts).
      ...(exec.notExecuted === true ? { notExecuted: true } : {}),
      // The tool's typed failure kind (ToolOutput.failureKind), carried to ToolCallCompleted.
      ...(exec.failureKind !== undefined ? { failureKind: exec.failureKind } : {}),
    });
    // Attach a structured VerificationResult when the caller passes a
    // verifier + context (the kernel's batch path always does; the single
    // path never does — see the `verifier` field doc above). verify() is
    // sync + pure; no LLM call. Absent ⇒ undefined.
    const verification =
      config.verifier && config.verifierContext
        ? config.verifier.verify(
            contextFromObservation({
              observation: obsResult,
              task: config.verifierContext.task,
              priorSteps: config.verifierContext.priorSteps,
              ...(config.verifierContext.requiredTools
                ? { requiredTools: config.verifierContext.requiredTools }
                : {}),
              toolsUsed: config.verifierContext.toolsUsed,
            }),
          )
        : undefined;
    const obsStep = makeStep("observation", displayContent, {
      toolCallId: ctx.callId,
      ...(exec.storedKey ? { storedKey: exec.storedKey } : {}),
      ...(exec.extractedFact ? { extractedFact: exec.extractedFact } : {}),
      // Context attribution (§8): think reads it as a `spilled` change on the next exchange.
      ...(exec.spilled ? { spilled: exec.spilled } : {}),
      // Typed tool content (Plan 9 Phase 4 stage E): the step text is the text
      // view; the parts ride here to the tool-result message (conversation-assembly).
      ...(exec.parts ? { contentParts: exec.parts } : {}),
      observationResult: obsResult,
      ...(verification ? { verification } : {}),
      // Wave C.2 — a sub-agent tool call carries the child's stamped ledger.
      // Riding it on the step metadata lets `stepToEntries` merge the child's
      // entries into the parent's ledger at the SAME projection chokepoint that
      // mints this call's tool-result pair (both the transitionState path and
      // the ledgerSink path below read the obs step), so no writer outside
      // kernel/ledger/ ever appends — check-ledger-writes.sh still holds.
      ...(exec.subAgentLedger ? { subAgentLedger: exec.subAgentLedger } : {}),
      ...(approval.gated && approval.judgment ? { approvalJudged: approval.judgment } : {}),
    });

    // ── 9b. RunLedger mint (C8) — config-gated sink ──────────────────────────
    // Append the canonical tool-invocation + tool-result pair for this executed
    // call. The tool-result is derived from `obsStep` via `stepToEntries`, so
    // preview / storedKey / extractedFact are IDENTICAL to the kernel's
    // transitionState projection. Only fires when a caller passes a sink; the
    // kernel passes none (it projects via transitionState → no double-mint).
    // The pair is ANNOUNCED as it lands (D9 P7): the sink's owners (plan-execute,
    // blueprint) have no kernel tap, so without this their tool facts reached
    // only the final result and live consumers (checklist → Cortex) saw nothing.
    if (config.ledgerSink) {
      yield* appendAnnounced(
        config.ledgerSink,
        (led) =>
          recordToolDispatch(led, {
            toolName,
            args,
            toolCallId: ctx.callId,
            iteration: ctx.iteration,
            obsStep,
          }),
        ledgerSinkTarget(
          config.eventBus ?? Option.none(),
          config.taskId ?? "reasoning",
          config.agentId,
          "tool-observe.ledger-sink",
        ),
      );
    }

    // ── 10. Compose tags ─────────────────────────────────────────────────────
    yield* emitToCompose(config.pipeline, "observation.tool-result", obsStep, {
      iteration: ctx.iteration,
      phase: "act",
      state: ctx.state,
      strategy: ctx.strategy,
      toolName,
      callId: ctx.callId,
      healed,
      durationMs,
    });
    if (!exec.success) {
      yield* emitToCompose(config.pipeline, "lifecycle.failure", {
        reason: "tool-error",
        errorMessage: exec.content,
        attemptNumber: ctx.iteration,
        failureStreak: 1,
        currentStrategy: ctx.strategy,
      }, {
        iteration: ctx.iteration,
        phase: "act",
        state: ctx.state,
        strategy: ctx.strategy,
      });
    }

    return {
      obsStep,
      content: displayContent,
      ...(exec.fullContent !== undefined ? { fullResult: exec.fullContent } : {}),
      success: exec.success,
      ...(exec.storedKey ? { storedKey: exec.storedKey } : {}),
      ...(exec.delegatedToolsUsed ? { delegatedToolsUsed: exec.delegatedToolsUsed } : {}),
      ...(exec.extractedFact ? { extractedFact: exec.extractedFact } : {}),
      durationMs,
      healed,
      healedArgs: args,
    } satisfies ToolObserveResult;
  });
}
