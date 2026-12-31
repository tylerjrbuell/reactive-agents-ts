/**
 * Think phase — response normalization stage.
 *
 * `handleThinking`'s post-stream normalization, moved verbatim from
 * `think.ts` (#219 / HS-249 decomposition): native-FC name de-sanitization,
 * the 0-token diagnostic, entropy logprob capture, the `thoughtResponse`
 * shape, max_output_tokens recovery (Stage 1/2/exhausted), token
 * bookkeeping, thinking extraction + rescue, the single-parse rationale
 * invariant, HS-128 usage window, the W-Q tool-surface intervention stamp,
 * the thought step + fabricated-observation strip, assumption surfacing,
 * and the logModelIO thought event. Early exits (max_tokens recovery
 * paths) return `_tag: "handled"` with the final state; otherwise the
 * normalized thought bundle rides to the dispatch/oracle stages.
 */
import { Effect } from "effect";
import { parseRationaleBlocks, stripRationaleBlocks } from "@reactive-agents/tools";
import { messageContentToString, type LLMMessage, type StopReason } from "@reactive-agents/llm-provider";
import { sanitizeToolName, buildSanitizedReverseMap } from "../attend/context-utils.js";
import { extractThinking, isTruncatingStopReason, rescueFromThinking } from "../../utils/stream-parser.js";
import { makeStep } from "../sense/step-utils.js";
import { resolveToolSurface } from "./tool-surface.js";
import type { ToolSchema } from "../attend/tool-formatting.js";
import type { KernelState, KernelContext, KernelMessage } from "../../../kernel/state/kernel-state.js";
import { transitionState } from "../../../kernel/state/kernel-state.js";
import { authorityOf } from "../decide/authority.js";
import { surfaceAssumptions } from "./assumption-surfacing.js";
import { emitAssistantTurn, provedNativeCalling, resolveAssistantTurn } from "./assistant-turn.js";
import {
  isThinkingRunaway,
  isThinkingRunawayRetry,
  recoverPostRunawayTruncation,
  recoverThinkingRunaway,
} from "./thinking-runaway.js";
import { addCost } from "@reactive-agents/core";
import { addKnown, contributedHalf } from "../../utils/known-count.js";
import { escalatedOutputBudget, reservesThinkingHeadroom, resolveOutputBudget } from "../../llm-gateway.js";
import { contributeGuidance } from "../../state/guidance-channel.js";
import { cutOffToolCallGuidance } from "./cut-off-tool-call.js";
import { resolvableSurface } from "../act/repair-discovery.js";
import { forbiddenTools } from "../../contract/run-contract.js";

/**
 * The FC thread as `{role, content: string}` for the thought event's prompt
 * trace (logModelIO). Flattens through llm-provider's `messageContentToString`,
 * the same projection the `llm-exchange` trace and replay hashing use (Plan 9
 * Phase 4 stage D2). Tool-use blocks read `[tool_use:<name>]` and image blocks
 * a stable placeholder, so neither vanishes from the trace as `""`.
 */
export function toTraceMessages(
  messages: readonly LLMMessage[],
): { readonly role: string; readonly content: string }[] {
  return messages.map((m) => ({ role: m.role, content: messageContentToString(m.content) }));
}

/** Locals the normalization stage reads from the request + stream stages. */
export interface NormalizeThinkResponseParams {
  readonly state: KernelState
  readonly context: KernelContext
  readonly toolSurface: ReturnType<typeof resolveToolSurface>
  readonly gatedToolSchemas: readonly ToolSchema[]
  readonly llmTools: { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }[]
  readonly systemPromptWithDriver: string
  readonly conversationMessages: LLMMessage[]
  readonly missingRequiredForPressure: readonly string[]
  readonly surfaceDeniedTool: boolean
  readonly surfaceGateNarrowed: boolean
  readonly deniedToolNames: readonly string[]
  readonly accumulatedContent: string
  readonly accumulatedThinking: string
  readonly accumulatedUsage: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens: number; readonly estimatedCost?: number }
  readonly accumulatedLogprobs: readonly { readonly token: string; readonly logprob: number; readonly topLogprobs?: readonly { readonly token: string; readonly logprob: number }[] }[]
  readonly accumulatedToolCalls: { id: string; name: string; input: string }[]
  readonly accumulatedStopReason: string
  readonly toolsWithheld?: boolean
}

/**
 * Normalize the consumed stream into the thought bundle. `_tag: "handled"`
 * arms (max_output_tokens recovery Stage 1/2/exhausted) carry the final
 * `KernelState` — identical transitions to the original inline returns.
 */
export function normalizeThinkResponse(params: NormalizeThinkResponseParams) {
  return Effect.gen(function* () {
    const {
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
      accumulatedContent,
      accumulatedThinking,
      accumulatedUsage,
      accumulatedLogprobs,
      accumulatedToolCalls,
      accumulatedStopReason,
      toolsWithheld,
    } = params;
    let { state } = params;
    const { input, hooks } = context;
    // ── Native-FC name de-sanitization ───────────────────────────────────────
    // Outbound, tool schemas were sanitized to satisfy the provider regex
    // (e.g. MCP `github/list_commits` → `github_list_commits`). Map the returned
    // tool-call names BACK to the canonical registered names BEFORE either
    // consumer (the toolCallResolver path and the no-resolver native-FC
    // fallback) so registry lookup/execution is unchanged. The reverse map is
    // built from the EXACT schemas offered this turn. accumulatedToolCalls is a
    // mutable list of objects, so in-place name reassignment is safe.
    const { map: canonicalBySanitized, collisions } = buildSanitizedReverseMap(
      gatedToolSchemas.map((ts) => ts.name),
    );
    if (collisions.length > 0) {
      yield* Effect.logWarning(
        `[think] tool-name sanitization collision — inbound de-sanitization may ` +
        `dispatch the wrong tool: ${collisions
          .map(([a, b]) => `"${a}" ~ "${b}" → "${sanitizeToolName(a)}"`)
          .join("; ")}. Rename the tools to disambiguate.`,
      );
    }
    for (const tc of accumulatedToolCalls) {
      const canon = canonicalBySanitized.get(tc.name);
      if (canon !== undefined) tc.name = canon;
    }

    // ── 0-token diagnostic ───────────────────────────────────────────────────
    // Surface silent empty responses from providers (e.g. Gemini, GPT-4o-mini)
    // before they silently produce success=false. The most likely cause is the
    // fast-path firing despite requiredTools being set, OR a provider returning
    // an empty stream with no error event.
    if (
      accumulatedUsage.totalTokens === 0 &&
      accumulatedContent.length === 0 &&
      accumulatedToolCalls.length === 0
    ) {
      const fastPathEligible = state.iteration === 0 && !((input.requiredTools?.length ?? 0) > 0);
      yield* Effect.log(
        `[think] WARNING: LLM returned 0 tokens at iteration ${state.iteration}. ` +
        `stopReason=${accumulatedStopReason}. ` +
        `hasRequiredTools=${(input.requiredTools?.length ?? 0) > 0} (${(input.requiredTools ?? []).join(",")}). ` +
        `fast-path-eligible=${fastPathEligible}. ` +
        `toolCallResolver=${!!input.toolCallResolver}. ` +
        `llmToolsCount=${llmTools.length}.`
      );
    }

    // Store logprobs in entropy meta for the entropy sensor
    if (accumulatedLogprobs.length > 0) {
      const entropyMeta = state.meta.entropy ?? {};
      state = transitionState(state, { meta: { ...state.meta, entropy: { ...entropyMeta, lastLogprobs: accumulatedLogprobs, providerName: input.providerName } } });
    }

    // Build response shape matching original llm.complete() return
    const thoughtResponse = {
      content: accumulatedContent,
      stopReason: accumulatedStopReason as StopReason,
      usage: accumulatedUsage,
      model: input.modelId ?? "unknown",
      // W1.3 — mirror CompletionResponse.thinking (llm-provider types.ts): the
      // provider's internal reasoning, when the model produced any. Set ONLY
      // when non-empty so the no-thinking object shape is byte-identical to
      // HEAD (arm-2 regression pin). Consumed below by the pre-existing
      // providerThinking → rescueFromThinking → lastThinking machinery.
      ...(accumulatedThinking.length > 0 ? { thinking: accumulatedThinking } : {}),
    };

    // Increment LLM call counter
    state = transitionState(state, { llmCalls: (state.llmCalls ?? 0) + 1 });

    // ── max_output_tokens recovery ───────────────────────────────────────────
    // Stage 1: LLM hit its output token limit for the first time — escalate by
    //          a bounded factor (escalatedOutputBudget) and re-run the same
    //          request (no message injection).
    // Stage 2: Override already set — inject a recovery user turn and continue.
    //          Maximum 3 Stage 2 attempts before failing.
    if (thoughtResponse.stopReason === "max_tokens") {
      const recoveryCount = state.maxOutputTokensRecoveryCount ?? 0;

      // Thinking runaway (empty content, thinking only): never escalate the
      // budget — one retry at the same budget, then an honest failure.
      const hasActiveTools = llmTools.length > 0 || gatedToolSchemas.length > 0;
      if (isThinkingRunaway(accumulatedContent, accumulatedThinking, accumulatedToolCalls.length)) {
        return {
          _tag: "handled" as const,
          state: yield* recoverThinkingRunaway(
            state,
            accumulatedThinking.length,
            accumulatedUsage.outputTokens,
            "max-tokens",
            { hasActiveTools },
          ),
        };
      }
      // Post-runaway retry truncated at max_tokens (visible content or cut-off
      // tool call): never escalate 4x — emit runaway_recovery block and take at
      // most one bounded concise follow-up turn before failing honestly.
      if (isThinkingRunawayRetry(state)) {
        return {
          _tag: "handled" as const,
          state: yield* recoverPostRunawayTruncation({
            state,
            contentChars: accumulatedContent.length,
            toolNames: accumulatedToolCalls.map((tc) => tc.name),
            outputTokens: accumulatedUsage.outputTokens,
            hasActiveTools,
          }),
        };
      }
      if (!state.maxOutputTokensOverride) {
        // Stage 1: escalate token limit, re-run same request (no iteration bump).
        // Bounded (N4): a factor of the cap that truncated — the larger of the
        // reported output tokens and this profile's think budget — never a flat
        // near-whole-context budget a looping model can fill.
        const thinkBudget = resolveOutputBudget({
          purpose: "think",
          tier: context.profile.tier,
          thinkingModel: reservesThinkingHeadroom(context.profile.thinkingModel, context.input.providerName),
        }) ?? 0;
        const truncatedAt = Math.max(accumulatedUsage.outputTokens ?? 0, thinkBudget);
        return { _tag: "handled" as const, state: transitionState(state, {
          maxOutputTokensOverride: escalatedOutputBudget(truncatedAt),
        }) };
      } else if (recoveryCount < 3 && accumulatedToolCalls.length > 0) {
        // Stage 2, cut off inside a tool call: the partial call never runs and
        // never enters the thread. A call cannot be resumed mid-arguments, so
        // the guidance channel names the cut-off and asks for smaller calls
        // (cut-off-tool-call.ts) instead of the prose "resume" message.
        const cutAt = Math.max(accumulatedUsage.outputTokens ?? 0, state.maxOutputTokensOverride ?? 0);
        return { _tag: "handled" as const, state: transitionState(state, {
          pendingGuidance: contributeGuidance(state.pendingGuidance, [{
            kind: "errorRecovery",
            text: cutOffToolCallGuidance(accumulatedToolCalls.map((tc) => tc.name), cutAt),
          }]),
          maxOutputTokensRecoveryCount: recoveryCount + 1,
        }) };
      } else if (recoveryCount < 3) {
        // Stage 2: inject recovery message, continue conversation (no iteration bump)
        const recoveryMessage: KernelMessage = {
          role: "user",
          content: "[Harness] Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.",
        };
        return { _tag: "handled" as const, state: transitionState(state, {
          messages: [...state.messages, recoveryMessage],
          maxOutputTokensRecoveryCount: recoveryCount + 1,
        }) };
      } else {
        // Exhausted all recovery attempts — surface error
        return { _tag: "handled" as const, state: transitionState(state, {
          status: "failed",
          error: "max_output_tokens limit reached after recovery attempts",
        }) };
      }
    }

    const rawThought = thoughtResponse.content;
    const newTokens = state.tokens + thoughtResponse.usage.totalTokens;
    const newInputTokens = addKnown(state.inputTokens, contributedHalf(thoughtResponse.usage.inputTokens, thoughtResponse.usage.totalTokens));
    const newOutputTokens = addKnown(state.outputTokens, contributedHalf(thoughtResponse.usage.outputTokens, thoughtResponse.usage.totalTokens));
    // core addCost: an unknown price adds nothing, so state.cost never goes NaN.
    // Completeness is tracked by the run meter (observable-llm), not here.
    const newCost = addCost({ usd: state.cost, complete: true }, thoughtResponse.usage.estimatedCost).usd;

    // Strip <think>...</think> blocks before parsing
    const { thinking: extractedThinking, content: cleanContent } = extractThinking(rawThought);
    const providerThinking = thoughtResponse.thinking;
    const thinking = extractedThinking || providerThinking || null;
    // Thinking is evidence, never the deliverable: with no visible content the
    // thought is empty (the thinking rides `metadata.thinking` below), so it
    // can never be proposed as a draft or final answer (run
    // 01M8WDC8TYVHB07XSREC5WT7ZP shipped gemma4 thinking as result.output).
    let thought = cleanContent || (thinking ? "" : rawThought);
    // Thinking models (e.g. cogito) may put the full answer in the thinking field
    // with only a tiny fragment in content. When content is deficient, extract
    // structured value (final answer, code, tool calls) from thinking.
    // W1.5-defect gate: the UNLABELED-PROSE fallback inside rescueFromThinking
    // fires only when generation was CUT before the model finished. Computed
    // deterministically from the exchange stop reason (Golden Rule 5 — the
    // provider reported it; no LLM judgment). Natural-stop exchanges (end_turn)
    // keep their terse visible answer — the post-w1 S2 capture (909a1b98)
    // proved the un-gated guard shipped a reasoning tail over the correct
    // '3052' on 5/5 terse-answer runs.
    if (thought.trim().length < 50 && thinking && thinking.length > 100) {
      const rescued = rescueFromThinking(thinking, thought.trim(), {
        exchangeTruncated: isTruncatingStopReason(thoughtResponse.stopReason),
      });
      if (rescued) thought = rescued;
    }

    // A turn that is only thinking (no visible content, no tool call, nothing
    // labelled to rescue) has no answer: the same bounded recovery as a
    // max_tokens runaway (one retry with thinking off, then an honest failure).
    // Runs before the recovery-state reset below so the retry count carries.
    if (thought.trim().length === 0 && isThinkingRunaway(accumulatedContent, accumulatedThinking, accumulatedToolCalls.length)) {
      return {
        _tag: "handled" as const,
        state: yield* recoverThinkingRunaway(
          state,
          (thinking ?? "").length,
          accumulatedUsage.outputTokens,
          "thinking-only",
          { hasActiveTools: llmTools.length > 0 || gatedToolSchemas.length > 0 },
        ),
      };
    }

    // Clear recovery state after a successful (non-max_tokens) response so that
    // maxOutputTokensOverride does not persist and silently inflate billing for
    // all remaining iterations. Also reset the count so a later max_tokens event
    // in the same run re-enters Stage 1 cleanly.
    if (state.maxOutputTokensOverride !== undefined || state.maxOutputTokensRecoveryCount !== undefined) {
      state = transitionState(state, {
        maxOutputTokensOverride: undefined,
        maxOutputTokensRecoveryCount: undefined,
      });
    }

    // HS-cleanup-1 root fix: parse rationale blocks ONCE from the raw text,
    // then strip the wrapper XML from the thought before storing. Native-FC
    // attachment (lines below) reuses these pre-parsed blocks via the
    // `prerasedRationaleBlocks` snapshot — see act/text-parse branches.
    //
    // Invariant: framework markup (`<rationale call="N">{...}</rationale>`)
    // never enters `state.steps[].content`, so it cannot re-enter the model
    // context next iteration nor surface as user-facing output.
    const preparsedRationaleBlocks = parseRationaleBlocks(
      `${thought ?? ""}\n${thinking ?? ""}`,
    );
    thought = stripRationaleBlocks(thought);

    // W-Q tool-surface intervention — stamp the highest-authority not-yet-seen
    // hard narrowing onto this thought step (dedup: once per run per actor).
    // Only ONE intervention rides a step; deny (constant) takes priority over
    // the transient gate-narrow, which then lands on a later iteration's step.
    const priorSurfaceActors = new Set(
      state.steps
        .map((s) => s.metadata?.intervention?.actor)
        .filter((a): a is string => a !== undefined),
    );
    const surfaceIntervention =
      surfaceDeniedTool && !priorSurfaceActors.has("tool-surface:forbidden-deny")
        ? {
            actor: "tool-surface:forbidden-deny",
            authorityClass: authorityOf("tool-surface:forbidden-deny"),
            evidence: `contract deny-list removed: ${deniedToolNames.join(", ")}`,
            whatChanged: "tool-surface: forbidden-by-contract tool(s) hidden from the surface",
            iter: state.iteration,
          }
        : surfaceGateNarrowed && !priorSurfaceActors.has("tool-surface:gate-narrow")
          ? {
              actor: "tool-surface:gate-narrow",
              authorityClass: authorityOf("tool-surface:gate-narrow"),
              evidence: `required-tools gate narrowed FC surface (${toolSurface.visible.length}→${toolSurface.callable.length}); pending: ${missingRequiredForPressure.join(", ")}`,
              whatChanged: "tool-surface: gate narrowed callable tools while required tools pending",
              iter: state.iteration,
            }
          : undefined;
    // D2 — THE assistant-turn boundary: resolve this turn once, BEFORE the
    // thought step exists, so the step is born carrying its deliverable view.
    const assistantTurn = yield* resolveAssistantTurn({
      resolver: input.toolCallResolver,
      nativeCalls: accumulatedToolCalls,
      content: accumulatedContent,
      stopReason: accumulatedStopReason,
      surface: resolvableSurface(toolSurface.universe, input.allToolSchemas ?? [], forbiddenTools(state.meta.runContract)),
      thought,
      provedNative: !toolsWithheld && provedNativeCalling(state.steps, context.toolCallingDriver.mode),
      firstTurnExamples: !toolsWithheld && state.iteration === 0 && context.toolCallingDriver.mode === "native-fc",
    });
    yield* emitAssistantTurn(state.taskId, state.iteration, assistantTurn.meta);
    const thoughtMeta = {
      ...(thinking ? { thinking } : {}),
      ...(surfaceIntervention !== undefined ? { intervention: surfaceIntervention } : {}),
      assistantTurn: assistantTurn.meta,
    };
    const thoughtStep = makeStep("thought", thought, thoughtMeta);
    const newSteps = [...state.steps, thoughtStep];

    // Strip fabricated action/observation pairs — small models often "simulate"
    // multiple tool calls in one thought. Only the FIRST ACTION is real; everything
    // after a fabricated "Observation:" is hallucinated and must be stripped.
    const firstActionIdx = thought.search(/ACTION:/i);
    if (firstActionIdx >= 0) {
      // Find the first "Observation:" AFTER the first ACTION
      const afterAction = thought.slice(firstActionIdx);
      const fabObsMatch = afterAction.match(/\nObservation[:\s]/i);
      if (fabObsMatch && fabObsMatch.index !== undefined) {
        thought = thought.slice(0, firstActionIdx + fabObsMatch.index).trimEnd();
      }
    }

    // ── v0.11.x: surface model-stated assumptions as AssumptionRecordedEvents.
    // Best-effort; failure is swallowed inside the emitter so think never breaks.
    yield* surfaceAssumptions({
      thought,
      thinking,
      taskId: state.taskId,
      iteration: state.iteration,
    });

    // Publish thought event with full prompt trace for logModelIO.
    // messages[] carries the complete FC conversation thread with role labels.
    // rawResponse is the unmodified LLM output before thought-stripping.
    const messagesForTrace = toTraceMessages(conversationMessages);
    const userContent = messagesForTrace.map((m) => m.content).join("\n---\n");
    yield* hooks.onThought(state, thought, {
      system: systemPromptWithDriver,
      user: userContent,
      messages: messagesForTrace,
      rawResponse: rawThought,
    });

    // Payload seam — the normalized response bundle for dispatch/oracle.
    return {
      _tag: "continue" as const,
      state,
      thought,
      thinking,
      thoughtResponse,
      newSteps,
      newTokens,
      newInputTokens,
      newOutputTokens,
      newCost,
      preparsedRationaleBlocks,
      assistantTurn,
    };
  });
}
