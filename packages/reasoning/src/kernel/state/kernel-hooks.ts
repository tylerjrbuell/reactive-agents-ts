/**
 * shared/kernel-hooks.ts — Centralized EventBus wiring for all kernels.
 *
 * Replaces the ~20 scattered `if (eb._tag === "Some") { yield* eb.value.publish(...) }`
 * calls across strategy files with a single `buildKernelHooks()` factory that returns
 * a KernelHooks instance wired to the EventBus via `publishReasoningStep`.
 *
 * This is the **single source of truth** for kernel lifecycle events — every kernel
 * uses these hooks instead of publishing events directly. This prevents double-counting
 * in MetricsCollector and ensures consistent event shapes across all strategies.
 */
import { Effect, Option } from "effect";
import type { AgentEvent, LedgerEntryAppendedEvent } from "@reactive-agents/core";
import { messageContentToString, type LLMMessage } from "@reactive-agents/llm-provider";
import type { KernelHooks, KernelState, EventBusInstance } from "./kernel-state.js";
import type { SynthesizedContext } from "../../context/synthesis-types.js";
import { ledgerEntriesForEvent, type LedgerEntry } from "../ledger/run-ledger.js";
import { publishReasoningStep } from "../../kernel/utils/service-utils.js";
import { isDurablePauseReason } from "../loop/terminate-reason.js";
import { toolCallFailureFields, type ToolCallOutcome } from "../utils/observation-helpers.js";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import { maxIterationsOf } from "./max-iterations.js";

/**
 * Wave C.1 slice 3 (fixed) — `KernelState` carries no `agentId` field (it
 * lives only on the optional `KernelInput.agentId`), and `onLedgerAppend`'s
 * fixed `(state, entries)` signature does not receive it either. The real
 * agentId is now threaded in via `buildKernelHooks(eventBus, agentId)` — see
 * `runner.ts`'s `buildKernelHooks(eventBus, effectiveInput.agentId)` call —
 * and closed over here. This fallback only fires when the caller's
 * `KernelInput.agentId` is `undefined`, mirroring the same fallback used
 * elsewhere in this package when an agent identity is unavailable in scope
 * (`tool-execution.ts`, `act.ts`, `tool-observe.ts`).
 */
const DEFAULT_LEDGER_TAP_AGENT_ID = "reasoning-agent";

/**
 * `{ llmCallId }` of the think request whose response this act round runs
 * (`state.meta.llmCallId`, set by the gateway preflight; context attribution
 * §8), else `{}`. A run that never thought leaves the field absent.
 */
const llmCallIdOf = (state: KernelState): { readonly llmCallId?: string } =>
  state.meta.llmCallId !== undefined ? { llmCallId: state.meta.llmCallId } : {};

/**
 * The call's arguments as an object, from `onAction`'s `input`. Every act-phase
 * caller passes `JSON.stringify(<healed call>.arguments)`, so this is the
 * post-heal argument object. Input that is not JSON stays the raw string.
 */
export function actionArgs(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

/**
 * One synthesized message as the `ContextSynthesized` event payload. Block
 * content flattens through llm-provider's `messageContentToString` (the
 * `llm-exchange` / replay projection; Plan 9 Phase 4 stage D2), so tool-use
 * and image blocks keep a placeholder instead of vanishing. Empty block text
 * is `null`, as before.
 */
export function llmMessageToSynthesisPayload(m: LLMMessage): { readonly role: string; readonly content: string | null } {
  const role = m.role;
  const c = m.content;
  if (typeof c === "string") return { role, content: c };
  if (c == null) return { role, content: null };
  if (Array.isArray(c)) {
    const text = messageContentToString(c).trim();
    return { role, content: text.length > 0 ? text : null };
  }
  return { role, content: null };
}

/** Extract kernelPass from state meta with fallback to strategy:main. */
function getKernelPass(state: KernelState): string {
  return state.meta.kernelPass ?? `${state.strategy}:main`;
}

/**
 * Build KernelHooks wired to an EventBus instance (or no-op if EventBus is None).
 *
 * Each hook publishes the appropriate event(s) via `publishReasoningStep`, which
 * handles the None case internally and swallows publish errors.
 */
export function buildKernelHooks(eventBus: Option.Option<EventBusInstance>, agentId?: string): KernelHooks {
  return {
    onThought: (state: KernelState, thought: string, prompt?: { system: string; user: string; messages?: readonly { readonly role: string; readonly content: string }[]; rawResponse?: string }): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        yield* publishReasoningStep(eventBus, {
          _tag: "ReasoningStepCompleted",
          taskId: state.taskId,
          strategy: state.strategy,
          step: state.steps.length + 1,
          totalSteps: 0,
          thought,
          kernelPass: getKernelPass(state),
          producedBy: "kernel",
          // The model turn that produced the step (runtime's thought projection prefers it).
          iteration: state.iteration,
          ...(prompt ? {
            prompt: { system: prompt.system, user: prompt.user },
            ...(prompt.messages ? { messages: prompt.messages } : {}),
            ...(prompt.rawResponse !== undefined ? { rawResponse: prompt.rawResponse } : {}),
          } : {}),
        });
        // ContextPressure is NOT emitted here anymore — it now rides the
        // observable-llm chokepoint (makeObservableLLM → emitContextPressure),
        // the single layer ALL strategy paths flow through. Per-strategy hooks
        // can't reach eventBus-less plan-execute/reflexion sub-kernels, so this
        // emission was non-uniform; the chokepoint is. See
        // wiki/Planning/Implementation-Plans/2026-06-06-uniform-contextpressure-chokepoint.md
      }),

    onAction: (
      state: KernelState,
      tool: string,
      input: string,
      opts?: Parameters<KernelHooks["onAction"]>[3],
    ): Effect.Effect<void, never> => {
      const effects: Effect.Effect<void, never>[] = [
        publishReasoningStep(eventBus, {
          _tag: "ReasoningStepCompleted",
          taskId: state.taskId,
          strategy: state.strategy,
          step: state.steps.length + 1,
          totalSteps: 0,
          action: JSON.stringify({ tool, input }),
          kernelPass: getKernelPass(state),
          producedBy: "kernel",
          iteration: state.iteration,
        }),
      ];
      // Symmetric to `ToolCallCompleted` emitted at onObservation. Without
      // this `ToolCallStarted` emission the kernel-driven strategies
      // (reactive / adaptive) silently drop tool-selection rationale —
      // execution-engine's debrief subscriber only sees the event from
      // plan-execute + runtime inline-act, so `debrief.rationale[]` lacks
      // all tool entries on reactive runs.
      if (opts?.callId) {
        effects.push(
          publishReasoningStep(eventBus, {
            _tag: "ToolCallStarted",
            taskId: state.taskId,
            toolName: tool,
            callId: opts.callId,
            iteration: state.iteration,
            args: actionArgs(input),
            ...(opts.rationale ? { rationale: opts.rationale } : {}),
            ...llmCallIdOf(state),
            ...(opts.initiator !== undefined ? { initiator: opts.initiator } : {}),
          }),
        );
      }
      return Effect.all(effects).pipe(Effect.asVoid);
    },

    onObservation: (state: KernelState, result: string, success: boolean, outcome?: ToolCallOutcome): Effect.Effect<void, never> => {
      const lastStep = state.steps[state.steps.length - 1];
      // Only the action step carries toolUsed — system-injected observations
      // (completion-guard redirects, nudges) have no preceding action step and
      // must not emit a ToolCallCompleted event or they show as "unknown" in metrics.
      const resolvedToolName = lastStep?.metadata?.toolUsed as string | undefined;
      // Replay parity: the recorded ToolCallCompleted must carry the SAME args
      // the model produced, or the replay diff hashes `undefined` against the
      // real arguments and every tool-using golden reads as divergent. Args are
      // model-generated (already paid for in context), so no truncation here —
      // trace size is governed by the retention caps, not per-field clipping.
      const resolvedToolCall = lastStep?.metadata?.toolCall as
        | { id?: string; arguments?: unknown }
        | undefined;
      const resolvedArgs = resolvedToolCall?.arguments;
      // Pair with the callId `onAction` published (act.ts passes `tc.id`, which
      // the action step stores at metadata.toolCall.id). Emitting the step's own
      // ULID here instead made ToolCallStarted/ToolCallCompleted unjoinable — a
      // stream consumer could not match a completion to its start.
      const resolvedCallId = resolvedToolCall?.id ?? lastStep?.id ?? "";
      // Who started the call: the action step stores `initiator: "harness"`
      // when the harness made the call with no model reply behind it (input
      // prefetch), so the completion carries the same mark as its start.
      const initiator = lastStep?.metadata?.initiator === "harness" ? { initiator: "harness" as const } : {};
      const effects: Effect.Effect<void, never>[] = [
        publishReasoningStep(eventBus, {
          _tag: "ReasoningStepCompleted",
          taskId: state.taskId,
          strategy: state.strategy,
          step: state.steps.length + 1,
          totalSteps: 0,
          observation: result,
          kernelPass: getKernelPass(state),
          producedBy: "kernel",
          iteration: state.iteration,
        }),
      ];
      if (resolvedToolName) {
        // Trace iter stamp: the core `ToolCallCompleted` type has no `iteration`
        // yet (core follow-up). The widened intersection is still an
        // `AgentEvent`; trace `normalize` reads the optional field, so
        // `tool-call-end.iter` pairs with its `tool-call-start` instead of -1.
        const completed: Extract<AgentEvent, { _tag: "ToolCallCompleted" }> & { readonly iteration: number } = {
          _tag: "ToolCallCompleted",
          taskId: state.taskId,
          toolName: resolvedToolName,
          callId: resolvedCallId,
          durationMs: (lastStep?.metadata?.duration as number | undefined) ?? 0,
          success,
          kernelPass: getKernelPass(state),
          iteration: state.iteration,
          ...(resolvedArgs !== undefined ? { args: resolvedArgs } : {}),
          ...(success ? { result } : { error: result }),
          // A call that never ran, and the tool's typed failure kind (both absent on success).
          ...toolCallFailureFields(success, outcome),
          ...llmCallIdOf(state),
          ...initiator,
        };
        effects.push(publishReasoningStep(eventBus, completed));
      } else {
        // System-injected observation (e.g. completion-guard redirect, gate block).
        // No ToolCallCompleted emitted — kept out of metrics — but logged at debug
        // so it remains visible during troubleshooting.
        // logDebug is variadic over MESSAGES, not (msg, meta) — a second object
        // arg was rendered with String() and reached the console as the literal
        // "[object Object]", discarding every field we meant to troubleshoot with.
        effects.push(
          Effect.logDebug("[kernel-hooks] system observation — no ToolCallCompleted emitted").pipe(
            Effect.annotateLogs({
              taskId: state.taskId,
              lastStepType: lastStep?.type ?? "none",
              lastStepId: lastStep?.id ?? "none",
              kernelPass: getKernelPass(state),
              observationSnippet: result.slice(0, 120),
            }),
          ),
        );
      }
      return Effect.all(effects).pipe(Effect.asVoid);
    },

    // A durable pause (approval / interaction) ends `status:"done"` with the
    // pause sentinel as output. That is not an answer: publishing it as
    // FinalAnswerProduced showed observers a "final answer" reading "Run
    // paused — awaiting human approval." (Cortex QA 2026-11-11). The pause is
    // reported by its own signal (`awaitingApprovalFor` / `RunPaused`).
    onDone: (state: KernelState): Effect.Effect<void, never> =>
      isDurablePauseReason(state.meta.terminatedBy) ? Effect.void : publishReasoningStep(eventBus, {
        _tag: "FinalAnswerProduced",
        taskId: state.taskId,
        strategy: state.strategy,
        answer: state.output ?? "",
        iteration: state.iteration,
        totalTokens: state.tokens,
        kernelPass: getKernelPass(state),
      }),

    onError: (state: KernelState, error: string): Effect.Effect<void, never> =>
      publishReasoningStep(eventBus, {
        _tag: "ReasoningFailed",
        taskId: state.taskId,
        strategy: state.strategy,
        error,
        iteration: state.iteration,
      }),

    onIterationProgress: (state: KernelState, toolsThisStep: readonly string[]): Effect.Effect<void, never> =>
      publishReasoningStep(eventBus, {
        _tag: "ReasoningIterationProgress",
        taskId: state.taskId,
        iteration: state.iteration,
        maxIterations: maxIterationsOf(state.meta),
        strategy: state.strategy,
        toolsThisStep,
      }),

    onStrategySwitched: (state: KernelState, from: string, to: string, reason: string): Effect.Effect<void, never> =>
      publishReasoningStep(eventBus, {
        _tag: "StrategySwitched",
        taskId: state.taskId,
        from,
        to,
        reason,
        timestamp: Date.now(),
        iteration: state.iteration,
      }),

    onStrategySwitchEvaluated: (state: KernelState, evaluation: { shouldSwitch: boolean; recommendedStrategy: string; reasoning: string }): Effect.Effect<void, never> =>
      publishReasoningStep(eventBus, {
        _tag: "StrategySwitchEvaluated",
        taskId: state.taskId,
        shouldSwitch: evaluation.shouldSwitch,
        recommendedStrategy: evaluation.recommendedStrategy,
        reasoning: evaluation.reasoning,
        timestamp: Date.now(),
      }),

    onContextSynthesized: (
      synthesized: SynthesizedContext,
      taskId: string,
      agentId: string,
    ): Effect.Effect<void, never> =>
      Option.match(eventBus, {
        onNone: () => Effect.void,
        onSome: (bus) =>
          bus
            .publish({
              _tag: "ContextSynthesized",
              taskId,
              agentId,
              iteration: synthesized.signalsSnapshot.iteration,
              synthesisPath: synthesized.synthesisPath,
              synthesisReason: synthesized.synthesisReason,
              taskPhase: synthesized.taskPhase,
              estimatedTokens: synthesized.estimatedTokens,
              messages: synthesized.messages.map(llmMessageToSynthesisPayload),
              signalsSnapshot: {
                entropy: synthesized.signalsSnapshot.entropy,
                trajectoryShape: synthesized.signalsSnapshot.trajectoryShape,
                tier: synthesized.signalsSnapshot.tier,
                requiredTools: synthesized.signalsSnapshot.requiredTools,
                toolsUsed: synthesized.signalsSnapshot.toolsUsed,
                iteration: synthesized.signalsSnapshot.iteration,
                lastErrors: synthesized.signalsSnapshot.lastErrors,
              },
            } as AgentEvent)
            .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "reasoning/src/kernel/state/kernel-hooks.ts:197", tag: errorTag(err) }))),
      }),

    onLedgerAppend: (
      state: KernelState,
      entries: readonly LedgerEntry[],
      opts?: { readonly restored?: true },
    ): Effect.Effect<void, never> =>
      publishReasoningStep(
        eventBus,
        {
          _tag: "LedgerEntryAppended",
          agentId: agentId ?? DEFAULT_LEDGER_TAP_AGENT_ID,
          taskId: state.taskId,
          entries: ledgerEntriesForEvent(entries),
          ...(opts?.restored ? { restored: true as const } : {}),
          timestamp: Date.now(),
        } satisfies LedgerEntryAppendedEvent,
      ),
  };
}
