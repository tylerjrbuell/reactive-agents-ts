/**
 * Think phase — calls the LLM and understands what it decided to do.
 *
 * Stage decomposition (GH #219 / HS-249): the ~2,100-line `handleThinking`
 * gen regrew into the same monolith family the #217/#218 decomps closed.
 * The phase now keeps its canonical request core inline — this file is the
 * GRANDFATHERED projector consumer (scripts/check-projection.sh pins
 * `toLLMMessages(` here, check-domain-only-fc.sh pins the `wireToolSchemas`
 * build site, and check-volatile-placement.sh pins `messagesForRequest`) —
 * and orchestrates verbatim stage modules under `capabilities/reason/`.
 * Zero behavior change; moved bodies are byte-identical:
 *
 * - `resolve-think-surface.ts`     — harness config, meta-tool injection,
 *                                    pressure gate, tool surface, W-Q
 *                                    intervention inputs, harness skill
 * - (this file, inline)            — request core: `project()` assembly
 *                                    (via `buildThinkProviderRequest`, the
 *                                    display-sanitizing wrapper over
 *                                    project(fromKernelState(...)) — see
 *                                    build-think-provider-request.ts),
 *                                    projection/ledger facts, recall gate,
 *                                    driver/rationale/index instructions,
 *                                    guidance tail, wire schemas
 * - `prepare-think-gateway-call.ts`— head-truncation guard, demand num_ctx,
 *                                    gatewayStream call construction
 * - `consume-think-stream.ts`      — stream init + consumption (`llm_error`
 *                                    is the single hard-failure path here)
 * - `normalize-think-response.ts`  — de-sanitization, `thoughtResponse`,
 *                                    max_output_tokens recovery, thought
 *                                    step, W-Q intervention stamp
 * - `dispatch-think-response.ts`   — text-parse transition, fast-path exit,
 *                                    native-FC resolver, no-resolver fallback
 * - `evaluate-think-termination.ts`— termination oracle + final pass state
 *
 * Small helper modules split from the header: `build-think-provider-request.ts`,
 * `tool-index-disclosure.ts`, `final-answer-heuristics.ts`,
 * `context-pressure.ts` (all re-exported below so existing import paths —
 * colocated tests, `kernel/loop/auto-checkpoint.ts` — resolve unchanged).
 *
 * Imported from `react-kernel.ts` as the "thinking" phase.
 */
import { Effect, Ref } from "effect";
import { currentScratchpadStore } from "@reactive-agents/tools";
import { LLMService, resolveCapability as resolveModelCapability, selectAdapter } from "@reactive-agents/llm-provider";
import type { LLMMessage } from "@reactive-agents/llm-provider";
import { contentText } from "@reactive-agents/core";
import type { KernelState, KernelContext } from "../../../kernel/state/kernel-state.js";
import { resolveEffectiveNumCtx, type ContextProfile } from "../../../context/context-profile.js";
import { transitionState, asKernelStateLike } from "../../../kernel/state/kernel-state.js";
import { shouldInjectDriverInstructions } from "../decide/tool-gating.js";
import { emitToolSurfaceResolved, emitProjectionRendered, emitSignalRendered, emitSignalEffect, emitGuardFired } from "../../utils/diagnostics.js";
import { emitCuratorDecisions } from "./curator-decisions.js";
import { degradedParts, toLLMMessages } from "../../../assembly/to-llm-messages.js";
import { adapterCalibrationArg, emitCalibrationEffect } from "../../utils/calibration-trace.js";
import { emitContentPartsDegraded } from "../../utils/content-part-degraded.js";
import { currentRunContext } from "@reactive-agents/core/internal/run-scope";
import { recordCompactionMarker, recordCompactionNoShrink, recordObservationSpillover, recordResultTruncation } from "../../ledger/emit.js";
import { filterRecallByOverflow, recallGateEnabled } from "./think-guards.js";
import { LOOP_DETECTED_DEFAULT, asHarnessStatus, guidanceFieldHasText, joinRequestTail, guidanceTurnCost, renderGuidance, type PendingGuidance } from "../../state/guidance-channel.js";
import { emitToolRecoveryRendered } from "../reflect/signal-injection.js";
import { PLAN_POSTURE_PRESERVED_GUIDANCE_FIELDS, emitPostureApplied, isPlanPosture, planPostureGuidanceParts, registerPostureSignal, stampPostureRendered, toolIndexUniverse } from "../../policy/run-posture.js";
import { buildPlanProducerContext } from "../../policy/plan-producer-context.js";
import { planFindingsLine, planTurnGuidance, planTurnTools, reconEligibleSchemas } from "../../policy/plan-recon.js";
import { provenanceBySanitizedName } from "./wire-facts.js";
import { newLlmCallId, standingFrameText, takeContextChanges, thinkSystemParts } from "./context-attribution.js";
import { checklistSystemLine, stepChecklistReminder } from "../reflect/checklist-reminder.js";
import { stepEnvironmentUpdate } from "../reflect/environment-update.js";
import { markRendered } from "../../state/signal-ledger.js";
import { closeSignal } from "../../state/signal-ledger.js";
import { classifySignalEffect } from "../../loop/runner-helpers/signal-effect.js";
import { isHarnessScopedTool, OFF_NATIVE_WIRE_REASON } from "./tool-surface.js";
import { buildToolIndexText, indexStubTools } from "./tool-index-disclosure.js";
import { COMPACT_PINNED_MAX_CONTEXT_TOKENS, indexedTools, presentationOf, toSurfaceAllocation } from "./tool-schema-allocator.js";
import { buildThinkProviderRequest } from "./build-think-provider-request.js";
import { emitToolResultPairing, guidanceForProjectedThread } from "./tool-result-pairing.js";
import { resolveThinkToolSurface } from "./resolve-think-surface.js";
import { answerTurnSlips, emitToolsWithheld, extractWithheldDeliverable, guidanceForToolsWithheld, refuseWithheldToolCall, salvageWithheldDeliverable, shouldWithholdTools, withheldTurnCalledTool } from "./unresolved-tool-call.js";
import { answerTurnPending, emitAnswerTurn, guidanceForAnswerTurn } from "./answer-turn.js";
import { toWireTool as toWireToolFor, wireProfileFor } from "./wire-parameter-schema.js";
import { callThinkActOrAnswer, planProactiveActOrAnswer, settleActOrAnswer } from "./act-or-answer.js";
import { decideLeanThinking } from "./lean-thinking.js";
import { decideLeanFinalTurn, guidanceForLeanFinalTurn } from "./lean-final-turn.js";
import { decideFinalTurnThinking } from "./final-turn-thinking.js";
import { parallelToolHintLine } from "./parallel-tool-hint.js";
import { compactToolDescription, type ToolSchema } from "../attend/tool-formatting.js";
import { normalizeThinkResponse } from "./normalize-think-response.js";
import { dispatchThinkResponse, type ThinkTurnParams } from "./dispatch-think-response.js";
import { evaluateThinkTermination } from "./evaluate-think-termination.js";
import { maxIterationsOf } from "../../state/max-iterations.js";
import { resourceMeterText } from "./resource-meter-turn.js";

/**
 * Heuristic: does this thought look like a model's actual answer (vs. an
 * intermediate planning thought)? Used to auto-promote substantive thoughts
 * to final-answer when the model produces a complete response but never
 * calls the final-answer tool — common pattern on local models.
 *
 * Conservative — false negatives (treat real answer as planning) just
 * keep the loop going, costing one extra iteration. False positives (treat
 * planning as answer) are caught by the arbitrator's grounding check.
 */
// computePromptSchemas moved to tool-surface.ts (Overhaul Phase 2) — the
// resolver composes it with the pressure and gate-narrow stages. Re-exported
// here so existing consumers/tests keep their import path.
export { computePromptSchemas } from "./tool-surface.js";

/** Per-tier context pressure thresholds — local models get narrowed earlier. */
export { CONTEXT_PRESSURE_THRESHOLDS, shouldNarrowToFinalAnswerOnly } from "./context-pressure.js";

// Tool-index text helper — tool-index-disclosure.ts; re-exported for existing import paths.
export { buildToolIndexText } from "./tool-index-disclosure.js";

// Planning-pattern prose heuristics — moved verbatim to
// final-answer-heuristics.ts; re-exported for existing import paths.
export { looksLikeCompleteProse, looksLikeFinalAnswer } from "./final-answer-heuristics.js";

// Canonical provider-request assembly seam — moved verbatim to
// build-think-provider-request.ts; re-exported for existing import paths.
export { buildThinkProviderRequest } from "./build-think-provider-request.js";

/**
 * Think phase — the original `handleThinking` body, now the request core
 * plus a five-stage pipeline (see the module header for the stage map).
 * The phase signature contract is unchanged: (state, context) =>
 * Effect<KernelState, never, LLMService>. Every early exit
 * (`_tag: "failed"` stream failure, `_tag: "handled"` normalization
 * recovery, `handled: true` dispatch) returns the same KernelState the
 * pre-decomposition code returned at the same point; fall-through is the
 * oracle stage's decision. No behavior change — bodies moved verbatim.
 */
export function handleThinking(
  state: KernelState,
  context: KernelContext,
): Effect.Effect<KernelState, never, LLMService> {
  return Effect.gen(function* () {
    // Stage 1 — tool-surface & guidance resolution (harness config, meta-tool
    // injection, pressure gate, W-Q intervention inputs, harness skill).
    const surface = yield* resolveThinkToolSurface({ state, context });
    // The surface stage may pin the stable tool list on state.meta.
    state = surface.state;
    const { input, profile } = context;
    const { toolSurface, promptSchemas, pipeline, effectiveSystemPrompt, missingRequiredForPressure, pressureCritical, surfaceDeniedTool, surfaceGateNarrowed, deniedToolNames, h, lazyServers, hasDeferredTools } = surface;
    // Prologue local (orig line 339) — consumed by the pipeline transforms
    // below; identical value to the surface stage's own binding.
    const strategy = state.strategy;

    // ── Context assembly: canonical project() is the sole path ────────────────
    // Sprint-1 A2 (2026-06-02): canonical assembly is the only assembler.
    // project() walks the append-only EventLog + ResultStore to emit a
    // pure ProviderRequest. Think.ts supplies promptSchemas (classification-
    // pruned) and the effective system prompt body (harness-skill-wrapped
    // when active). profileOverrides were already merged into `profile` by
    // kernel-runner; here we only need the adapter.
    const { adapter } = selectAdapter({ supportsToolCalling: true }, profile.tier, input.modelId, adapterCalibrationArg(input));

    // Read pending guidance signals, clear from state before LLM call.
    const pending = state.pendingGuidance;
    // Signal consumption edge (2026-10-25): classify any signal that was
    // rendered in a prior pass but not yet closed. Classification is
    // deterministic (classifySignalEffect, no LLM) and uses the steps
    // produced since render (now present in state.steps).
    const ledgerNow = state.signalLedger ?? [];
    const priorRendered = ledgerNow.filter(
      (e) => e.state === "rendered" && e.effect === undefined && (e.renderedIter ?? -1) < state.iteration,
    );
    if (priorRendered.length > 0) {
      let nextLedger = ledgerNow;
      for (const entry of priorRendered) {
        // Only steps produced AFTER the render can be a response to it.
        const result = classifySignalEffect(entry.target, state.steps.slice(entry.renderedStepCount ?? 0));
        nextLedger = closeSignal(nextLedger, entry.signalId, result.response, {
          observedTool: result.observedTool,
          detail: result.detail,
        });
        yield* emitSignalEffect({
          taskId: state.taskId,
          iteration: state.iteration,
          signalId: entry.signalId,
          response: result.response,
          observedTool: result.observedTool,
          detail: result.detail,
        });
      }
      state = transitionState(state, { signalLedger: nextLedger });
    }
    // V5 opt-in todo reminder (default OFF; inert unless `todo` is visible).
    const todoVisible = toolSurface.visible.some((t) => t.name === "todo");
    const checklistStep = stepChecklistReminder({
      enabled: input.checklistGuidance?.reminder === true,
      todoVisible,
      ledger: state.ledger,
      signalLedger: state.signalLedger,
      iteration: state.iteration,
      stepCount: state.steps.length,
    });
    const checklistReminder = pending?.checklistReminder ?? checklistStep.reminder;
    const envStep = yield* stepEnvironmentUpdate({
      pending: pending?.environmentUpdate,
      inputNotice: [input.environmentUpdate, planFindingsLine(input)].filter((n) => n !== undefined).join("\n") || undefined,
      signalLedger: checklistStep.signalLedger ?? state.signalLedger,
      taskId: state.taskId,
      iteration: state.iteration,
      stepCount: state.steps.length,
      suppressed: isPlanPosture(input),
    });
    state = transitionState(state, {
      pendingGuidance: undefined,
      ...(envStep.signalLedger ? { signalLedger: envStep.signalLedger } : checklistStep.signalLedger ? { signalLedger: checklistStep.signalLedger } : {}),
    });
    // This turn's guidance: the pending record with the two think-resolved
    // kinds (environment notice, todo reminder) — rendered once, below, by
    // the one guidance channel renderer.
    // F2: after two unresolved tool-call-shaped replies, withhold tools for one
    // call; that call's guidance is the plain-text instruction, never a tool steer (N1).
    // The exit gate's answer turn also withholds tools for its one call (answer-turn.ts).
    const struck = shouldWithholdTools(state);
    const answerTurn = !struck && answerTurnPending(state);
    // Lean final turn (harness switch, default OFF): tool work settled → no tools, thinking off, bounded budget.
    const lean = yield* decideLeanFinalTurn({ state, context, enabled: h.leanFinalTurn === true && !struck && !answerTurn });
    state = lean.state;
    const withholdTools = struck || answerTurn || lean.taken;
    const turnGuidance: PendingGuidance = { ...(pending ?? {}), environmentUpdate: envStep.notice, checklistReminder };
    const guidance = struck ? guidanceForToolsWithheld(turnGuidance) : answerTurn ? guidanceForAnswerTurn(turnGuidance, answerTurnSlips(state.steps).count > 0) : lean.taken ? guidanceForLeanFinalTurn(turnGuidance) : turnGuidance;
    let loopDetectedMessage: string | undefined;
    if (guidance.loopDetected && pipeline) {
      const defaultNudge = LOOP_DETECTED_DEFAULT;
      const nudgeResult = yield* Effect.promise(() =>
        pipeline.transform('nudge.loop-detected', defaultNudge, {
          iteration: state.iteration,
          phase: 'think',
          state: asKernelStateLike(state),
          strategy,
          trigger: 'loop-detector',
          severity: 'warn',
        })
      );
      loopDetectedMessage = nudgeResult ?? defaultNudge;
    }

    // ── Native FC: convert tool schemas to LLM ToolDefinition format ──────
    // The resolver already narrowed `callable` to missing-required + meta
    // while the required-tools gate is blocking — forcing models like
    // cogito:14b (no tool_choice support) to select the right tool instead of
    // stubbornly re-selecting a previously successful one. `callable` ⊆
    // `visible`, so FC definitions never offer a tool the prompt can't see.
    const filteredToolSchemas = toolSurface.callable;

    // ContextCurator (S2.5): sole authority for the per-iteration prompt.
    // - Slice A: port + default wrapper (byte-identical with ContextManager).
    // - Slice B: curator owns the trust-aware "Recent tool observations" section.
    // Canonical context-assembly seam: systemPrompt+messages come from
    // project(), the SOLE assembler. (The legacy `curate()` fallback and its
    // `RA_ASSEMBLY` env gate were deleted in Sprint-1 A2, 2026-06-02 — see
    // below; there is no opt-out.) Cleared the default-on bar by the hardened
    // cross-tier A/B grid before that deletion
    // (N=3, 2 tiers, faithfulness-graded:
    // wiki/Research/Harness-Reports/assembly-ab-grid-hardened-2026-05-31.md):
    // project() deterministic 1.0/1.0/1.0 section-coverage both tiers vs legacy
    // 0.82–0.91 + a hard runaway, −57% local tokens on compact, and terminates
    // final_answer_tool everywhere (legacy had end_turn/goalAchieved:null
    // coherence gaps on mid). No cell regresses. Mirrors recallGateEnabled().
    // Canonical assembly is the SOLE path (Sprint-1 A2, 2026-06-02). The
    // legacy defaultContextCurator else-branch + the assemblyEnabled gate were
    // deleted after cross-tier finalbase cleared the equal-or-better invariant
    // on every tier:
    //   local (qwen3.5):    project 75% / 100% rel  vs legacy 58% / 76%
    //   mid (haiku-4-5):    project 50% / 100% rel  vs legacy 50% / 100%  (TIED)
    //   frontier (sonnet):  project 58% / 76%  rel  vs legacy 58% / 76%   (TIED)
    // See: wiki/Research/Harness-Reports/sprint1-canonical-collapse/
    //      finalbase-{local,mid,frontier}.json + frontier-final.json.
    // One request builder for the first projection and the overflow retry's
    // re-projection (2d). Dialect-blindness fix (2026-08-05): pass the REAL
    // driver mode so the in-prompt tool reference is skipped on native-FC
    // (tools ride the FC `tools` array); text-parse/weak-FC still get it.
    // Observation spillover target (default OFF): the run id from the ambient run context.
    const spillRunId = h.observationMasking?.spillover !== undefined ? (yield* currentRunContext)?.runId : undefined;
    const spillTarget = spillRunId !== undefined ? { runId: spillRunId, baseDir: process.cwd() } : undefined;
    const supportsPromptCaching = resolveModelCapability(input.providerName ?? "", input.modelId ?? "").supportsPromptCaching;
    const requestAt = (s: KernelState, p: ContextProfile, meter?: string) =>
      buildThinkProviderRequest(s, p, effectiveSystemPrompt ?? "", promptSchemas, input.task, input.priorContext,
        context.toolCallingDriver.mode, h, input.remainingGoals, withholdTools, input.posture, toolSurface.allocation?.spent, input.currentTurnText, meter, spillTarget, { lazyServers, hasDeferredTools }, supportsPromptCaching);
    // Resource meter (harness switch, default OFF → one projection, no hook): read from this projection, re-project with its line.
    const unmetered = requestAt(state, profile);
    const meterText = yield* resourceMeterText({ state, h, pipeline, strategy, projection: unmetered, schemaTokens: withholdTools ? undefined : toolSurface.allocation?.spent });
    const { request, trace, spilledRefs } = meterText === undefined ? unmetered : requestAt(state, profile, meterText);
    if (spilledRefs !== undefined && spilledRefs.size > 0) {
      const spRef = yield* currentScratchpadStore;
      yield* Ref.update(spRef, (m) => {
        const next = new Map(m);
        for (const [k, v] of spilledRefs) if (!next.has(k)) next.set(k, v);
        return next;
      });
    }
    const systemPromptText: string = request.systemPrompt;
    const conversationMessages: LLMMessage[] = toLLMMessages(request.messages);
    // Stage F: each part toLLMMessages stubbed becomes a content-part-degraded trace fact.
    yield* emitContentPartsDegraded({ taskId: state.taskId, iteration: state.iteration, degraded: degradedParts(request.messages) });
    // Tool-result pairing: a recovered or unanswered tool_use is a loud signal, and the act reminder needs a result to point at.
    yield* emitToolResultPairing(trace, state.taskId, state.iteration);
    // Observable activity for HIL R2 append-once tool-result projection (verdict.ts --mechanism kv_prefix_stability).
    if (trace.messages.some((m) => m.role === "tool_result")) {
      yield* emitGuardFired({
        taskId: state.taskId,
        iteration: state.iteration,
        guard: "kv_prefix_stability",
        outcome: "pass",
        reason: "append-time monotone tool-result budget preserved historical message prefix",
        metadata: { cause: "append-once-tool-result-budget" },
      });
    }
    const shownGuidance = guidanceForProjectedThread(guidance, request.messages);

    // ── C4: record the compaction-marker fact (audit 03-F4) ───────────────────
    // project() re-projected the window with protected classes; when it dropped
    // exchanges, persist the dropped-ref enumeration as a `compaction-marker`
    // ledger fact (append via patch.ledger — the C1-owned chokepoint appends).
    // De-dup lives in the emitter. A compaction that could not shrink (all
    // protected) records a `compaction-no-shrink` harness-signal instead of a
    // silent no-op.
    if (trace.compaction) {
      if (trace.compaction.droppedRefs.length > 0) {
        state = transitionState(state, {
          ledger: recordCompactionMarker(
            state.ledger,
            trace.compaction.droppedRefs,
            state.iteration,
            "recency-window overflow",
          ),
        });
      }
      if (trace.compaction.noShrinkEvent) {
        state = transitionState(state, {
          ledger: recordCompactionNoShrink(state.ledger, state.iteration),
        });
      }
    }

    // ── FM-17 layer 1: record the result-truncated fact ─────────────────────
    // Mirrors the compaction-marker block above but reads per-MESSAGE projection
    // (project-results.ts), not the whole-thread compaction outcome — a result
    // can be individually truncated on a turn where compaction never ran.
    const truncatedRefs = trace.messages
      .filter((m) => m.projection === "preview+ref" && m.ref !== undefined)
      .map((m) => m.ref as string);
    if (truncatedRefs.length > 0) {
      // PHASE (finding C1): stamp the NEXT index, matching act.ts:1182/1205 and
      // kernel-state.ts's `projectStepsToLedger(patch.iteration)` convention.
      // `assess()` runs at the TOP of the pass (iterate-pass.ts) with
      // `currentIter = state.iteration`, i.e. BEFORE this projection — so a fact
      // stamped `state.iteration` here is never at `currentIter` when the next
      // assess() reads it, and the trailing-run stall computation sees
      // `has(currentIter) === false` forever. MEASURED before this fix on a real
      // 6-iteration run: stallCount was 0 on EVERY pass, so Layer C never fired.
      //
      // Holds for both return shapes of this function: the paths handing off
      // with `status: "acting"` leave the bump to act.ts, and the paths staying
      // "thinking" bump here — either way the state that reaches the next
      // assess() carries `state.iteration + 1`.
      state = transitionState(state, {
        ledger: recordResultTruncation(state.ledger, truncatedRefs, state.iteration + 1),
      });
    }
    // Observation spillover (default OFF): each aged result written to disk becomes one ledger fact.
    if (trace.spills !== undefined) {
      state = transitionState(state, { ledger: recordObservationSpillover(state.ledger, trace.spills, state.iteration + 1) });
    }
    // ── D1: projection-rendered trace event (the projector boundary) ──────────
    // The Projector is the last DAG node; emit its render as a replayable trace
    // line (sections + reachable refs + dropped refs + size) mirroring
    // contract-compiled / assessment. Best-effort: no bus → no-op.
    if (trace.projection) {
      // R4 — carry the per-result compression decisions + the capability window
      // the budgets came from, so the "crushed X→Y under budget B @ window W"
      // failure class surfaces in one trace/console line. Only preview+ref
      // results (the ones the model can't see in full) are interesting.
      const compressions = trace.messages
        .filter(
          (m): m is typeof m & { tool: string; rawChars: number; budget: number } =>
            m.projection === "preview+ref" &&
            typeof m.tool === "string" &&
            typeof m.rawChars === "number" &&
            typeof m.budget === "number",
        )
        .map((m) => ({
          tool: m.tool,
          rawChars: m.rawChars,
          shownChars: m.chars,
          budget: m.budget,
        }));
      yield* emitProjectionRendered({
        taskId: state.taskId,
        iteration: state.iteration,
        sections: trace.projection.sections.map((s) => s.name),
        refs: trace.projection.refs,
        droppedRefs: trace.projection.droppedRefs,
        chars: trace.projection.chars,
        window: trace.capability.window,
        tier: trace.capability.tier,
        ...(compressions.length > 0 ? { compressions } : {}),
      });

      // Curator-decision events — the emit side of a pipeline that was fully
      // built (event → execution-engine rationaleLog consumer → trace normalize
      // → diagnose debrief) but had ZERO callers, so trace/analyze.ts's blindspot
      // detector flagged "context kept/dropped/compressed (budget-inversion
      // evidence): emitCuratorDecision has 0 callers" on EVERY run. This is the
      // trace-side twin of the R4 console line: the projector's per-result
      // keep-vs-compress decision (the exact budget-inversion class fixed in
      // 838935cb) now reaches the debrief. Emit each COMPRESSED result (the
      // budget-relevant evidence); when a render compressed nothing, emit one
      // "kept" for the last projected result so a clean tool-using run still
      // clears the blindspot instead of tripping a false positive. Each ref's
      // `compressed` decision is emitted once per run (curator-decisions.ts).
      yield* emitCuratorDecisions({
        taskId: state.taskId,
        iteration: state.iteration,
        messages: trace.messages,
        capability: trace.capability,
      });
    }

    if (h.assemblyDebug) {
      console.error(`[RA_ASSEMBLY_TRACE] ${JSON.stringify({ taskId: state.taskId, iteration: state.iteration, capability: trace.capability, stages: trace.stages, messages: trace.messages, tools: trace.tools })}`);
    }

    // RA_PROMPT_DUMP — write the assembled prompt+messages to disk for diff.
    // Strictly diagnostic. Off by default. Path: /tmp/ra-prompt-dump-iter{N}.json
    const promptDumpPrefix = h.promptDumpPathPrefix;
    if (promptDumpPrefix) {
      const path = `${promptDumpPrefix}-iter${state.iteration}-${state.taskId.slice(-8)}.json`;
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require("node:fs") as typeof import("node:fs");
        fs.writeFileSync(path, JSON.stringify({ iteration: state.iteration, systemPromptText, conversationMessages }, null, 2));
      } catch { /* diagnostic only — never fail the run */ }
    }

    // ── Inc 1: recall overflow gate (tier-aware context architecture) ─────────
    // recall is only usable when a >4000-char tool result was truncated and its
    // storedKey is surfaced in THIS iteration's window. Below the inline cap the
    // full data is already inline and no key exists — advertising recall there
    // lures weak models into BLIND recall with invented keys (trace 01KSV58K:
    // recall("hn_posts") on a 3928-char inline result → {"found":false}). Gate on
    // the TRUE post-window messages (conversationMessages), not the all-time
    // scratchpad — a key that scrolls out of the window is unrecallable.
    // Calibration may force-enable for models measured as recall-native.
    //
    // DEFAULT-ON (opt-out via RA_RECALL_GATE=0) — cleared the project default-on
    // rule by the Phase-3 cross-tier ablation (ablation-warden, fixture-pinned
    // N=3, report: wiki/Research/Harness-Reports/phase3-ablation-2026-05-30.md):
    // gpt-4o-mini pass^k 2/5→5/5, composite +14.7pp, tokens −31.1%, recall-smells
    // 5→0; cogito tokens −11.2%, +0.9pp, recall-smells 2→0; zero cross-tier
    // divergence. The blind-recall lure (weak models calling recall() with invented
    // keys on inline data — recall-as-file-write class) is eliminated.
    // CAVEAT: MCP array/object data uses several recall-pointer marker formats; a
    // cross-tier MCP-data ablation is a Phase-4 follow-up before declaring the gate
    // universal — until then the HN-synthesis/inline-data proof is what justifies
    // the default. Calibration may force-enable for models measured as recall-native.
    // Stable tool list: recall stays listed; a call with nothing to read is
    // refused at call time (tool-surface.ts readiness table) instead.
    // Stable Turn-0 recall surface (HIL R2): whenever `recall` is on the
    // tool surface, keep it stably on the wire from Turn 0 so toolSurfaceHash
    // never mutates mid-run when the first truncated result arrives. Premature
    // blind recall reads are refused at call time via callNotReadyReason.
    const recallForceOn =
      input.calibration?.observationHandling === "uses-recall" ||
      h.stableToolList === true ||
      filteredToolSchemas.some((ts) => ts.name === "recall");
    if (input.calibration?.observationHandling === "uses-recall" && state.iteration === 0) {
      yield* emitCalibrationEffect(state.taskId, state.iteration, {
        field: "observationHandling",
        value: "uses-recall",
        consumer: "recall-overflow-gate",
        effect: "recall kept on the tool surface (force-on)",
      });
    }
    const gatedToolSchemas = recallGateEnabled()
      ? filterRecallByOverflow(filteredToolSchemas, conversationMessages, recallForceOn)
      : filteredToolSchemas;

    // ── tool-surface-resolved trace event (Overhaul Phase 2) ─────────────────
    // The resolver's reason map, amended with the recall-overflow gate verdict
    // (that gate runs here because it needs the assembled conversation window).
    {
      const surfaceReasons = new Map(toolSurface.reasons);
      const gatedNames = new Set(gatedToolSchemas.map((ts) => ts.name));
      for (const ts of filteredToolSchemas) {
        if (!gatedNames.has(ts.name)) {
          surfaceReasons.set(ts.name, "hidden: recall-overflow gate (no recallable key in window)");
        }
      }
      // Native FC strips harness-scope tools from the wire below; the record
      // must match what the model receives, so they are neither visible nor callable.
      const onWire = context.toolCallingDriver.mode !== "native-fc"
        ? (_ts: ToolSchema): boolean => true
        : (ts: ToolSchema): boolean => !isHarnessScopedTool(ts);
      for (const ts of [...promptSchemas, ...gatedToolSchemas]) {
        if (!onWire(ts)) surfaceReasons.set(ts.name, OFF_NATIVE_WIRE_REASON);
      }
      yield* emitToolSurfaceResolved({
        taskId: state.taskId,
        iteration: state.iteration,
        visible: promptSchemas.filter(onWire).map((ts) => ts.name),
        callable: gatedToolSchemas.filter(onWire).map((ts) => ts.name),
        reasons: [...surfaceReasons].map(([tool, reason]) => ({ tool, reason })),
        ...(toolSurface.allocation !== undefined ? { allocation: toSurfaceAllocation(toolSurface.allocation) } : {}),
      });
    }

    // ── TextParseDriver: inject format instructions into system prompt ────────
    // When the driver is in text-parse mode (local models that can't reliably emit
    // FC JSON), append the driver's format guide so the model knows how to express
    // tool calls as structured text. For native-fc mode, buildPromptInstructions
    // returns "" so this is a no-op.
    //
    // In native-fc mode, skip when toolSchemaDetail is "names-only"/"names-and-types"
    // (the profile suppressed full descriptions; native FC carries tools natively and
    // buildPromptInstructions returns "" anyway). In text-parse mode the instructions
    // ARE the calling mechanism and must always be injected — otherwise the model has
    // tool names but no format to express a call, and stalls.
    const canInjectDriverInstructions = shouldInjectDriverInstructions(
      context.toolCallingDriver.mode,
      profile.toolSchemaDetail,
    );
    // Compact profiles ("names-only"/"names-and-types") deliberately hide full
    // tool descriptions. The text-parse FORMAT must still be injected (it's the
    // calling mechanism), but strip descriptions from the schemas so the driver's
    // tool listing honors the profile rather than re-exposing what it suppressed.
    // With harness.compactCallConstraints the value constraints stay
    // (compactToolDescription, the one trimmer): prose goes, call facts do not.
    const compactProfile =
      profile.toolSchemaDetail === "names-only" || profile.toolSchemaDetail === "names-and-types";
    const compactMode = h.compactCallConstraints === true ? "constraints" : "none";
    const driverSchemas = compactProfile
      ? gatedToolSchemas.map((s) => ({ ...s, description: compactToolDescription(s, compactMode) }))
      : gatedToolSchemas;
    // A tools-withheld call teaches no call grammar and lists no tools: every
    // tool-referencing prompt block below keys off the one withhold decision.
    const driverInstructions = canInjectDriverInstructions && !withholdTools
      ? context.toolCallingDriver.buildPromptInstructions(driverSchemas)
      : "";

    // ── Decision Rationale (gated on tool availability) ──────────────────────
    // Only injected when tools are reachable on this turn. ~250 tokens of
    // formatting rules per call is dead weight on no-tool tasks (knowledge
    // recall, pure synthesis) — and the model can't emit a rationale block
    // for a tool call it has no way to make. Format is identical for
    // native-fc and text-parse paths; parseRationaleBlocks no-ops when no
    // blocks are present in the response.
    //
    // Empirical evidence: 2026-05-25 Mastra-vs-RA bench (local tier k1-france-
    // capital): RA 485 tok vs Mastra 50 tok for "Paris". Rationale block
    // accounted for ~250 of the 435-tok gap. Gating restores parity on
    // tasks where rationale was never going to be emitted anyway.
    // Opt-in audit gate (owner decision 2026-06-04) — see KernelInput.auditRationale.
    // Off by default: the rationale block is decode-tax-only (audit, not quality).
    // When ON, this reduces to the prior `hasReachableTools ? [...] : ""`, so the
    // emitted prompt is byte-identical to the old default.
    const auditRationaleOn =
      input.auditRationale === true || h.auditRationale;
    const hasReachableTools = !withholdTools && gatedToolSchemas.length > 0;
    const rationaleInstructions = hasReachableTools && auditRationaleOn
      ? [
          "## Decision Rationale (MANDATORY — every tool call)",
          "Every tool call you issue MUST be preceded by a rationale block in your text content. Tool calls without a matching rationale block are considered malformed and you will be asked to retry.",
          "Emit rationale blocks BEFORE the tool call(s), one per call, in order:",
          '<rationale call="1">{"why":"one sentence, ≤280 chars, explaining why this tool and these arguments","confidence":0.0-1.0}</rationale>',
          "Rules:",
          "- `call` is the 1-indexed position of the tool call within this turn (1 for the first, 2 for the second…).",
          "- `why` is REQUIRED, max 280 chars, must be specific to THIS call (not generic).",
          "- `confidence` is OPTIONAL (number 0-1).",
          "- The rationale is for post-hoc review only — NOT passed to the tool, does NOT change behavior.",
          "- If you emit no tool calls this turn, emit no rationale blocks.",
        ].join("\n")
      : "";

    // Tool index (2026-08-19; the allocator's rule 4 since 2026-12-01): one
    // line per tool the schema allocator presents as `index`, so the model
    // knows a permitted tool exists without paying for its schema. Native FC
    // ships them as callable stubs instead (a listed line is uncallable there),
    // unless the required-tools gate narrowed the call set.
    const indexListed = withholdTools ? [] : indexedTools(toolSurface.allocation, toolIndexUniverse(toolSurface, input));
    const indexMax = profile.toolIndexMaxEntries ?? h.toolIndexMaxEntries;
    const indexStubs = toolSurface.callable.length === toolSurface.visible.length
      ? indexStubTools(indexListed, context.toolCallingDriver.mode === "native-fc", indexMax)
      : [];
    const toolIndexText = !withholdTools && indexStubs.length === 0 ? buildToolIndexText(indexListed, indexMax, h.toolDiscovery) : "";

    const parts = [systemPromptText];
    if (driverInstructions) parts.push(driverInstructions);
    if (rationaleInstructions) parts.push(rationaleInstructions);
    if (toolIndexText) parts.push(toolIndexText);
    const checklistLine = checklistSystemLine(todoVisible && !withholdTools,input.checklistGuidance?.systemLine === true);
    if (checklistLine) parts.push(checklistLine);
    const parallelHint = yield* parallelToolHintLine({ state, context, h, toolsWithheld: withholdTools, surface: gatedToolSchemas, systemPrompt: systemPromptText });
    if (parallelHint) parts.push(parallelHint);
    // Hotfix 0.5-1 (2026-07-07): GuidanceContext was previously assembled
    // (and pendingGuidance cleared) but never passed to assembly — every
    // guidance-channel signal was a silent no-op.
    //
    // Automatic-caching fix (2026-08-24): guidance used to be rendered into
    // the SYSTEM PROMPT's dynamic tail, on the claim that "tail placement
    // keeps the stable prefix intact." That claim was wrong — appending
    // anywhere inside the system STRING still changes the whole string's
    // content and hash, and Anthropic's prompt cache hierarchy puts system
    // before messages, so any system-content change invalidates the cache
    // for that call and everything downstream. Live traces confirmed this:
    // system-prompt length churned 444 -> 649 -> 444 -> 444 chars across
    // iterations, tracking exactly when guidance fired. Guidance now lands
    // as a trailing message-thread entry instead (see guidanceText's use
    // building `messagesForRequest` below) — the system prompt stays
    // byte-identical across iterations whenever nothing structural changed,
    // maximizing automatic-caching reuse, while the message thread's
    // EXPECTED per-iteration growth absorbs the volatile content, exactly
    // matching how the automatic-caching breakpoint is designed to move
    // forward. The guidance message is request-only — it is built from
    // `conversationMessages` (a fresh per-iteration projection, not the
    // kernel's canonical `state.messages`) and never written back to state,
    // so it stays as ephemeral as the old system-prompt-tail approach was.
    //
    // `prompt.guidance` compose hook (2026-08-16): of the 9 guidance channels
    // (required-tools reminders, oracle/ICS nudges, error-recovery, the
    // post-tool-call finish nudge, quality-gate hints, evidence-gap
    // redirects, etc.), only `loopDetected` had ANY override point before
    // this — the other 8 were pure hardcoded text with zero composability,
    // directly contradicting the "no black-box agents" design goal. This
    // exposes the FULL rendered block as one hook so `.compose(h =>
    // h.on('prompt.guidance', ...))` can inspect, replace, or suppress
    // (return null) whatever the harness is about to tell the model, same
    // as `prompt.system` already does for the user's own base prompt.
    // Run posture (plan): ONE harness voice. Execute-oriented pending nudges
    // (act-reminder, required-tools pressure, checklist reminder, ICS/oracle,
    // env notice) stay suppressed at render; corrective recovery (errorRecovery,
    // loopDetected) survives so refused calls or stuck turns still get guidance.
    const planPosture = isPlanPosture(input);
    const postureSignal = yield* registerPostureSignal(state, input.posture);
    if (postureSignal) state = postureSignal.state;
    yield* emitPostureApplied({ posture: input.posture, signalId: postureSignal?.signalId, taskId: state.taskId, iteration: state.iteration, steps: state.steps });
    const rendered = renderGuidance(shownGuidance, { loopDetectedMessage });
    // The one join (Plan 9 Phase 4 stage D2): guidance renders as text parts.
    const planTurn = planTurnTools(input, { iteration: state.iteration, maxIterations: maxIterationsOf(state.meta), steps: state.steps });
    const planRecovery = planPosture
      ? {
          ...(shownGuidance.errorRecovery ? { errorRecovery: shownGuidance.errorRecovery } : {}),
          ...(shownGuidance.loopDetected ? { loopDetectedMessage: loopDetectedMessage ?? LOOP_DETECTED_DEFAULT } : {}),
        }
      : undefined;
    const guidanceParts = planPosture
      ? planPostureGuidanceParts(
          input.harness?.planToolCatalog === true ? buildPlanProducerContext({ schemas: input.allToolSchemas ?? input.availableToolSchemas, now: new Date(), reconTools: reconEligibleSchemas(input) }).catalogLine : undefined,
          planTurnGuidance(planTurn),
          planRecovery,
        )
      : rendered.parts;
    const defaultGuidanceText = guidanceParts.length > 0 ? contentText(guidanceParts) : null;
    const guidanceText = pipeline
      ? yield* Effect.promise(() =>
          pipeline.transform('prompt.guidance', defaultGuidanceText, {
            iteration: state.iteration,
            phase: 'think',
            state: asKernelStateLike(state),
            strategy,
          })
        )
      : defaultGuidanceText;
    // The guidance rides labelled as harness status (models read a bare user
    // turn as the human); `joinRequestTail` folds it into the labelled request
    // tail when the thread ends with one, so a turn carries one label.
    const guidanceTail: LLMMessage[] = guidanceText ? [{ role: "user", content: asHarnessStatus(guidanceText) }] : [];
    // guidanceText rides as a trailing user-role message on the OUTGOING
    // request only — conversationMessages (and therefore state.messages)
    // stays untouched, so guidance never becomes part of persisted
    // conversation history that gets replayed/compacted/traced.
    const { messages: messagesForRequest, folded, stable: stableMessageCount } = joinRequestTail(conversationMessages, guidanceTail);
    // The guidance bytes actually sent: unlabelled (after a blank line) when folded into the tail.
    const sentGuidance = !guidanceText ? null : folded ? `\n\n${guidanceText}` : asHarnessStatus(guidanceText);
    // Guidance accounting (Plan 8 T3): measured and recorded, never enforced.
    const cost = yield* guidanceTurnCost(state.iteration, sentGuidance,
      planPosture || guidanceText !== defaultGuidanceText ? [] : rendered.lines.map((l) => l.kind));
    if (cost) state = transitionState(state, { meta: { ...state.meta, guidanceCost: [...(state.meta.guidanceCost ?? []), cost] } });
    // The turn's one tool-recovery decision, recorded with its branch when sent.
    yield* emitToolRecoveryRendered(state, shownGuidance.toolRecovery, guidanceText);
    // Signal consumption edge (2026-10-25): stamp render for every pending
    // signal whose guidance field actually composed non-empty text. Stamp
    // requires the composed GuidanceContext slice to be non-empty (Review
    // Focus 5); empty-field signals stay "open" (unobserved at run end).
    // Plan posture suppresses execute-oriented and env pending fields at render
    // — only corrective recovery fields (errorRecovery, loopDetected) survive
    // and may be stamped rendered here.
    const pendingRefs = planPosture
      ? (pending?.pendingSignals ?? []).filter((ref) => PLAN_POSTURE_PRESERVED_GUIDANCE_FIELDS.has(ref.field))
      : (pending?.pendingSignals ?? []);
    // Context attribution (§8): the request's id exists before the render stamps that cite it.
    const llmCallId = newLlmCallId();
    state = yield* stampPostureRendered(state, postureSignal?.signalId, guidanceText, llmCallId);
    if (pendingRefs.length > 0 && guidanceText && guidanceText.trim().length > 0) {
      for (const ref of pendingRefs) {
        // A withheld turn may render other text in a ref's field: stamp only its own text.
        const hasRenderedValue =
          guidanceFieldHasText(shownGuidance, ref.field) ||
          (planPosture && ref.field === "loopDetected" && shownGuidance.loopDetected === true);
        if (hasRenderedValue && shownGuidance[ref.field] === turnGuidance[ref.field]) {
          state = transitionState(state, {
            signalLedger: markRendered(state.signalLedger ?? [], ref.signalId, state.iteration, state.steps.length),
          });
          yield* emitSignalRendered({
            taskId: state.taskId,
            iteration: state.iteration,
            signalId: ref.signalId,
            renderedInIter: state.iteration,
            renderedSection: "guidance",
            llmCallId,
          });
        }
      }
    }
    const systemPromptWithDriver = parts.join("\n\n");

    // ── Control-plane invariant: the FC array is DOMAIN-ONLY on native-FC ────
    // (2026-08-08-control-plane-vs-meta-tools). A harness-scope tool
    // (terminate/discover/recall) in a native-FC tool slot is pure token tax +
    // misuse temptation — the harness reads control from the response shape
    // (no-tool-call = the `end_turn` terminal, arbitrator.ts:286/427) instead.
    // Text-parse/none KEEP them: those models cannot signal control by shape,
    // so the sentinels are load-bearing. Harness membership: the `scope` field
    // when set, else `META_TOOLS` (single source). Domain tools always stay, so
    // an in-progress task never loses a real affordance.
    const isNativeFC = context.toolCallingDriver.mode === "native-fc";
    const baseWireToolSchemas = isNativeFC
      ? gatedToolSchemas.filter((ts) => !isHarnessScopedTool(ts))
      : gatedToolSchemas;
    // Every schema on the wire is a visible tool the allocator presented
    // `full` or `compact`, then (native FC) the `index` tools as stubs.
    const wireToolSchemas = [...baseWireToolSchemas, ...indexStubs];
    const effectiveCtx = resolveEffectiveNumCtx(profile);
    if (
      !withholdTools &&
      toolSurface.allocation !== undefined &&
      profile.tier !== "local" &&
      (profile.tier === "mid" || (effectiveCtx !== undefined && effectiveCtx <= COMPACT_PINNED_MAX_CONTEXT_TOKENS)) &&
      [...toolSurface.allocation.entries.values()].some((e) => e.reason === "pinned" && e.presentation === "compact")
    ) {
      yield* emitGuardFired({
        taskId: state.taskId,
        iteration: state.iteration,
        guard: "compact_pinned_schemas",
        outcome: "pass",
        reason: "mid-tier or <=32k window shipped pinned domain tool schemas compact",
        metadata: { cause: "mid-tier-compact-pinned", tier: profile.tier, ...(effectiveCtx !== undefined ? { maxContextTokens: effectiveCtx } : {}) },
      });
    }
    if (struck) yield* emitToolsWithheld(state);
    if (answerTurn) yield* emitAnswerTurn(state);
    // One wire builder (wire-parameter-schema.ts `toWireTool`), also the
    // allocator's cost unit: each tool renders at its allocated presentation
    // (tool-schema-allocator.ts). `compact` strips description prose at every
    // depth and keeps types, required, enums and value constraints.
    const toWireTool = (ts: ToolSchema) => toWireToolFor(ts, wireProfileFor(presentationOf(toolSurface.allocation, ts.name)));
    const llmTools = withholdTools ? [] : wireToolSchemas.map(toWireTool);

    // The ledger is final for this pass once render stamps land above; later
    // stages return states that may not carry it, so every exit re-pins it.
    const ledgerThisPass = state.signalLedger;
    const keepLedger = (s: KernelState): KernelState => ({ ...s, signalLedger: ledgerThisPass ?? s.signalLedger });

    // Stages 2+3 — gateway preflight (head-truncation guard, demand num_ctx,
    // gatewayStream construction), then init + consume the LLM stream. Only
    // hard failure path is `terminatedBy: "llm_error"`; single termination
    // ownership preserved (arbitrator decides, terminate.ts finalizes — never
    // here). A recoverable provider failure is retried in this turn under the
    // run's recovery budget: resample, compact (2d) or back off (think-call-recovery.ts).
    const projectedState = state;
    // Lean thinking (harness switch, default OFF): a tool-selection turn on a thinking model asks for thinking off.
    const leanThinking = yield* decideLeanThinking({ state, context, enabled: h.leanThinking === true, toolsWithheld: withholdTools, domainToolsOnWire: llmTools.length });
    // Final-turn thinking (harness switch, default off): the answer-only final iteration asks for thinking off, tools kept.
    const finalThinking = yield* decideFinalTurnThinking({ state, context, h, toolsWithheld: withholdTools, toolsOnWire: llmTools.length });
    state = finalThinking.state;
    const taken = takeContextChanges(state, trace);
    state = taken.state;
    const attribution = { systemParts: thinkSystemParts(trace, { driver: driverInstructions, rationale: rationaleInstructions, toolIndex: toolIndexText, checklist: checklistLine, parallelHint }), standingFrame: standingFrameText(trace), guidanceText: sentGuidance, changes: taken.changes };
    const prepare = { state, context, h, llmTools, systemPromptWithDriver, messagesForRequest, stableMessageCount, toolProvenance: provenanceBySanitizedName(wireToolSchemas), callId: llmCallId, attribution, ...(leanThinking || lean.taken || finalThinking.off ? { thinking: false as const } : {}), ...(lean.taken ? { answerOnlyBudget: true as const } : {}) };
    // Act-or-answer (harness switch, default OFF → both calls below are no-ops
    // around callThinkWithRecovery): "proactive" forces the first request
    // of a turn that must act; a prose turn while tool work is outstanding is
    // re-asked once with a required tool call (act-or-answer.ts).
    const actOrAnswer = { h, toolsWithheld: withholdTools, pressureCritical, universe: toolSurface.universe, wireToolSchemas, gatedToolSchemas, toWireTool };
    const firstCall = yield* callThinkActOrAnswer({
      prepare,
      reproject: (window) => toLLMMessages(requestAt(projectedState, { ...profile, explicitNumCtx: window }, meterText).request.messages),
      requestTail: guidanceTail,
    }, planProactiveActOrAnswer(prepare, actOrAnswer));
    const firstStream = firstCall.stream;
    if (firstStream._tag === "failed") return keepLedger(firstStream.state);
    const stream = yield* settleActOrAnswer({ ...actOrAnswer, first: firstStream, prepare, proactive: firstCall.proactive });

    // Stage 4 — normalize the consumed stream into the thought bundle.
    const response = yield* normalizeThinkResponse({
      state: stream.state,
      context,
      toolSurface,
      gatedToolSchemas,
      llmTools,
      systemPromptWithDriver,
      conversationMessages,
      missingRequiredForPressure,
      surfaceDeniedTool,
      surfaceGateNarrowed,
      deniedToolNames,
      accumulatedContent: stream.accumulatedContent,
      accumulatedThinking: stream.accumulatedThinking,
      accumulatedUsage: stream.accumulatedUsage,
      accumulatedLogprobs: stream.accumulatedLogprobs,
      accumulatedToolCalls: stream.accumulatedToolCalls,
      accumulatedStopReason: stream.accumulatedStopReason,
      toolsWithheld: withholdTools,
    });
    if (response._tag === "handled") return keepLedger(response.state);
    // A tool call on a tools-withheld turn never runs (unresolved-tool-call.ts).
    // On an answer turn, salvage a substantive deliverable carried inside an
    // explicit write/answer tool call and route it through the exit-gate oracle.
    if (withheldTurnCalledTool(withholdTools, response.assistantTurn.meta, stream.accumulatedToolCalls)) {
      const resolvedTextCalls =
        response.assistantTurn.resolution?.result._tag === "tool_calls"
          ? response.assistantTurn.resolution.result.calls
          : [];
      const withheldCalls = stream.accumulatedToolCalls.length > 0 ? stream.accumulatedToolCalls : resolvedTextCalls;
      const salvaged = !struck ? extractWithheldDeliverable(withheldCalls) : undefined;
      if (salvaged === undefined) {
        return keepLedger(yield* refuseWithheldToolCall(response.state, response, response.thought, struck, withheldCalls.map((c) => c.name)));
      }
      const salvagedTurn = yield* salvageWithheldDeliverable(response.state, response, salvaged);
      return yield* evaluateThinkTermination({
        state: keepLedger(salvagedTurn.state),
        context,
        adapter,
        toolSurface,
        driverSchemas,
        driverInstructions,
        newSteps: salvagedTurn.newSteps,
        newTokens: response.newTokens,
        newInputTokens: response.newInputTokens,
        newOutputTokens: response.newOutputTokens,
        newCost: response.newCost,
        thought: salvagedTurn.thought,
        thinking: response.thinking,
        thoughtResponse: salvagedTurn.thoughtResponse,
        preparsedRationaleBlocks: response.preparsedRationaleBlocks,
        assistantTurn: salvagedTurn.assistantTurn,
        accumulatedContent: salvaged.text,
        accumulatedToolCalls: [],
        accumulatedStopReason: "end_turn",
      });
    }

    // Shared turn context for the dispatch + oracle stages.
    const turn: ThinkTurnParams = {
      state: response.state,
      context,
      adapter,
      toolSurface,
      driverSchemas,
      driverInstructions,
      newSteps: response.newSteps,
      newTokens: response.newTokens,
      newInputTokens: response.newInputTokens,
      newOutputTokens: response.newOutputTokens,
      newCost: response.newCost,
      thought: response.thought,
      thinking: response.thinking,
      thoughtResponse: response.thoughtResponse,
      preparsedRationaleBlocks: response.preparsedRationaleBlocks,
      assistantTurn: response.assistantTurn,
      // Mutated in place by the de-sanitization pass above; same array.
      accumulatedContent: stream.accumulatedContent,
      accumulatedToolCalls: stream.accumulatedToolCalls,
      accumulatedStopReason: stream.accumulatedStopReason,
    };

    // Stage 5 — route the response (text-parse transition, fast-path exit,
    // native-FC resolver, no-resolver fallback) or fall through.
    const dispatched = yield* dispatchThinkResponse(turn);
    if (dispatched.handled) return keepLedger(dispatched.state);

    // Stage 6 — termination oracle + final pass state.
    return yield* evaluateThinkTermination({ ...turn, state: keepLedger(dispatched.state) });
  });
}
