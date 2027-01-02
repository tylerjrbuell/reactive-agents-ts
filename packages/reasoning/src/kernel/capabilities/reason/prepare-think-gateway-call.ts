/**
 * Think phase — gateway-call preflight stage.
 *
 * `handleThinking`'s third stage, moved verbatim from `think.ts` (#219 /
 * HS-249 decomposition). Covers the W2e head-truncation guard preflight,
 * D-2026-07-30-I demand-driven num_ctx (with its monotone high-water meta
 * write), and the assembled `gatewayStream` call construction (logprobs,
 * budget intent, text-parse tools omission). The LLM service instance and
 * the think temperature are acquired here — the two prologue locals that
 * this stage actually consumes.
 */
import { Effect } from "effect";
import { LLMService, resolveCapability } from "@reactive-agents/llm-provider";
import { applyPlanBudgetClass, gatewayStream, reservesThinkingHeadroom, resolveOutputBudget, type LlmCallIntent } from "../../llm-gateway.js";
import { toGatewayBudgetClass } from "../../policy/harness-plan.js";
import { downshiftBudgetBand } from "../../assessment/pace-actions.js";
import { nextNumCtx } from "../../../assembly/capability.js";
import { resolveEffectiveNumCtx } from "../../../context/context-profile.js";
import { estimateWireTokens, guardOutputReserve, preflightHeadTruncation } from "./head-truncation-guard.js";
import { makeStep } from "../sense/step-utils.js";
import { transitionState, type KernelState, type KernelContext } from "../../../kernel/state/kernel-state.js";
import { injectSignal } from "../reflect/signal-injection.js";
import { emitWireRequest, type ToolProvenance } from "./wire-facts.js";
import { resolveHarnessConfig } from "../../../harness-config.js";
import { shouldNarrowToFinalAnswerOnly } from "./context-pressure.js";
import { hasSuccessfulWorkToolCall, isThinkingRunawayRetry, thinkingRunawayRetryBudget } from "./thinking-runaway.js";
import { isEmptyArgsRecoveryTurn } from "../decide/tool-call-refusals.js";
import { isZeroCallIntentRetryTurn } from "../decide/zero-call-fabrication.js";
import { sanitizeToolName } from "../attend/context-utils.js";
import { buildContextAttribution, buildToolSchemaManifest, newLlmCallId, type ThinkAttribution } from "./context-attribution.js";
import { applyStrictCallGate } from "./strict-call-gate.js";
import { shippedMcpTools, toolTraceFields } from "./tool-surface-change.js";
import { conversationChars } from "../attend/recall-read.js";
import type { CompletionRequest, LLMMessage } from "@reactive-agents/llm-provider";

/** Meta-tools the harness depends on — never shed by the head-truncation ladder. */
const GUARD_PROTECTED_META_TOOLS: readonly string[] = ["todo", "final-answer"];

declare module "../../../kernel/state/kernel-state.js" {
  interface KernelMeta {
    /** Exact systemPrompt last sent on a think call (per-pass; reused by terminal synthesis to preserve KV-cache prefix). */
    readonly lastSystemPrompt?: string;
    /** Exact cache-stable wire conversation prefix last sent on a think call (per-pass; reused by terminal synthesis). */
    readonly lastProjectedMessages?: readonly LLMMessage[];
    /** Actual projected conversation chars last sent on a think call (per-pass; bounds recall headroom). */
    readonly lastProjectedContextChars?: number;
  }
}

/** Locals {@link prepareThinkGatewayCall} needs from the request core. */
export interface PrepareThinkGatewayCallParams {
  readonly state: KernelState
  readonly context: KernelContext
  readonly h: ReturnType<typeof resolveHarnessConfig>
  readonly llmTools: { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }[]
  readonly systemPromptWithDriver: string
  readonly messagesForRequest: LLMMessage[]
  /**
   * How many leading `messagesForRequest` the turn's request-only tail leaves
   * untouched (`joinRequestTail`'s `stable`). Sent as
   * `CompletionRequest.stableMessageCount`, the prompt-cache boundary hint.
   */
  readonly stableMessageCount?: number
  /** sanitized wire name → provenance (builtin/meta/user/mcp), for the wire-request facts. */
  readonly toolProvenance?: ReadonlyMap<string, ToolProvenance>
  /** Forced-call retry only (act-or-answer.ts). Absent on every other call. */
  readonly toolChoice?: CompletionRequest["toolChoice"]
  /** Lean thinking (lean-thinking.ts): `false` = this turn's request carries `thinking: false`. Absent otherwise. */
  readonly thinking?: false
  /**
   * Lean final turn (lean-final-turn.ts): the think budget is resolved WITHOUT
   * the thinking allowance (the turn runs with thinking off). Absent otherwise.
   */
  readonly answerOnlyBudget?: true
  /**
   * Context attribution (§8): the id think allocated for its request (used by
   * the first request only; a retry in the same turn gets a fresh id) and the
   * parts think built. Absent: the request still gets an id and a manifest.
   */
  readonly callId?: string
  readonly attribution?: ThinkAttribution
}

/**
 * Preflight the gateway call (head-truncation ladder, demand num_ctx) and
 * return the mutated state plus the unexecuted stream effect. No I/O.
 */
export function prepareThinkGatewayCall(params: PrepareThinkGatewayCallParams) {
  return Effect.gen(function* () {
    let { state } = params;
    const { input, profile } = params.context;
    const { context, h, llmTools, systemPromptWithDriver, messagesForRequest } = params;
    const llm = yield* LLMService;
    const temp = params.context.input.temperature ?? params.context.profile.temperature ?? 0.7;

    // Request logprobs when entropy sensor may be active (modelId present in meta)
    const wantLogprobs = state.meta.entropy?.modelId !== undefined;

    // Budget resolution moved to the LLM gateway (Phase 1): tier-adaptive
    // think budget + B2 thinking allowance live in resolveOutputBudget; a
    // kernel pressure override (state.maxOutputTokensOverride) rides the
    // explicit budgetTokens escape hatch.
    //
    // E3 economize actuator: under the long-horizon profile, a non-`green` pace
    // band downshifts this NON-synthesis think budget at the gateway (cap at
    // `standard`). OFF, or a `green` band → `paceBand` undefined → the gateway
    // resolves the budget byte-identically to today.
    const economizeBand = downshiftBudgetBand(
      state.meta.horizonProfile === "long",
      state.meta.assessment,
    );

    // ── W2e head-truncation guard (plan 2.5) ────────────────────────────────
    // Deterministic pre-request preflight: corrected prompt tokens (system +
    // history + the schema term — fed for the first time here) + the gateway's
    // own output budget, against the model's num_ctx ceiling. On overflow the
    // ladder shrinks TOOL SURFACE first (required + classifier-relevant
    // protected), then HISTORY oldest-first. The system-prompt HEAD is never
    // the sacrifice: Ollama head-truncates silently when the real prompt
    // overflows (the chars/4 undercount + never-estimated tools array made
    // every gate read green while the agent ran without its identity). Fires
    // only when a window ceiling is resolvable (profile.maxTokens, bound to
    // recommendedNumCtx by resolveProfileWithWindow/applyCapabilityMaxTokens);
    // identity-preserving no-op on fit. Pure arithmetic — no LLM call.
    const runawayRetry = isThinkingRunawayRetry(state);
    const rawThinkIntent: LlmCallIntent = {
      purpose: "think",
      tier: profile.tier,
      thinkingModel: reservesThinkingHeadroom(profile.thinkingModel, input.providerName) && params.answerOnlyBudget !== true,
      ...(economizeBand ? { paceBand: economizeBand } : {}),
      ...(state.maxOutputTokensOverride !== undefined
        ? { budgetTokens: state.maxOutputTokensOverride }
        : {}),
    };
    const normalBudget =
      runawayRetry && state.maxOutputTokensOverride === undefined
        ? resolveOutputBudget(rawThinkIntent)
        : undefined;
    const nonThinkingBase =
      runawayRetry && state.maxOutputTokensOverride === undefined
        ? resolveOutputBudget({ ...rawThinkIntent, thinkingModel: false })
        : undefined;
    const retryBudget = thinkingRunawayRetryBudget(normalBudget, nonThinkingBase);
    const baseThinkIntent: LlmCallIntent =
      retryBudget !== undefined && normalBudget !== undefined && retryBudget < normalBudget
        ? { ...rawThinkIntent, budgetTokens: retryBudget }
        : rawThinkIntent;
    const thinkIntent: LlmCallIntent =
      state.meta.harnessPlan !== undefined
        ? applyPlanBudgetClass(baseThinkIntent, toGatewayBudgetClass(state.meta.harnessPlan.budget.budgetClass))
        : baseThinkIntent;
    // Schema term reflects ONLY what actually ships: text-parse mode sends no
    // `tools:` param at all, so charging it would over-fire on a phantom cost.
    const shippedWireTools =
      context.toolCallingDriver.mode !== "text-parse" ? llmTools : [];
    // Fires ONLY on the provider whose wire actually enforces num_ctx by
    // head-truncating (Ollama/local.ts resolveOllamaNumCtx): cloud providers
    // take no numCtx param and reject/handle long prompts server-side, and
    // nominal capability rows (fallback 2048 for unrecognized/test models)
    // would otherwise starve surfaces that never needed the window. Same
    // provider-scoping rationale as the demand-num_ctx policy below
    // (D-2026-07-30-I: `tier: "local"` is the generic fallback and the test
    // stub's row — tier alone would misfire here too).
    // One tokenizer-family resolution shared by the guard bill AND the
    // demand-num_ctx sizing (W2e review #2: both must see the SAME
    // schema-inclusive, family-corrected arithmetic — no drift).
    const wireTokenizerFamily = resolveCapability(
      input.providerName ?? "",
      input.modelId ?? "",
    ).tokenizerFamily;
    // W2e review #3: provider-default budget (resolveOutputBudget → undefined,
    // maxTokens omitted = output bounded only by the window) reserves the
    // documented thinking-safe minimum via the guard module, never 0.
    // GH #241: the ceiling is the EFFECTIVE window (explicit `.withModel`
    // override wins over the capability recommendation, mirroring the
    // Ollama wire precedence) — never bare `profile.maxTokens`.
    const guardNumCtx =
      input.providerName === "ollama" ? resolveEffectiveNumCtx(profile) : undefined;
    // Stable tool list: tools may be shed only on the turn the list is pinned;
    // later turns shrink history instead, so the tool block stays put.
    const stablePin = h.stableToolList === true ? state.meta.stableToolList : undefined;
    const allowToolDrop = stablePin === undefined || stablePin.pinnedAt === state.iteration;
    const guardWire =
      guardNumCtx !== undefined
        ? yield* preflightHeadTruncation({
            systemPrompt: systemPromptWithDriver,
            messages: messagesForRequest,
            wireTools: shippedWireTools,
            // The reserve is the gateway's OWN arithmetic for this exact
            // intent — one definition of the budget, no drift between the
            // guard and what gatewayStream will allocate.
            outputBudget: guardOutputReserve(thinkIntent),
            numCtx: guardNumCtx,
            tokenizerFamily: wireTokenizerFamily,
            requiredTools: input.requiredTools ?? [],
            relevantTools: input.relevantTools ?? [],
            // Never shed a tool the run already used, nor a meta-tool the
            // harness depends on (bookkeeping + terminal-answer rails).
            protectedTools: [...state.toolsUsed, ...GUARD_PROTECTED_META_TOOLS],
            allowToolDrop,
          })
        : null;
    // A shed on the pinning turn leaves the pinned list for the rest of the pass.
    if (stablePin !== undefined && guardWire !== null && guardWire.droppedToolNames.length > 0) {
      const dropped = new Set(guardWire.droppedToolNames);
      const shedNow = stablePin.pinned.filter((n) => dropped.has(sanitizeToolName(n)));
      state = transitionState(state, {
        meta: {
          ...state.meta,
          stableToolList: {
            ...stablePin,
            pinned: stablePin.pinned.filter((n) => !shedNow.includes(n)),
            shed: [...stablePin.shed, ...shedNow],
          },
        },
      });
    }
    // Output budget is clamped FIRST by the guard (room left beside the
    // corrected prompt); only a bounded budget can be clamped.
    const clampedBudget =
      guardWire !== null &&
      guardWire.outputClamped &&
      resolveOutputBudget(thinkIntent) !== undefined
        ? guardWire.outputBudget
        : undefined;
    const clampedIntent: LlmCallIntent =
      clampedBudget !== undefined
        ? { ...thinkIntent, budgetTokens: clampedBudget }
        : thinkIntent;
    const wireMessages = guardWire?.messages ?? messagesForRequest;
    const wireTools = guardWire?.wireTools ?? shippedWireTools;
    // Strict cost ceiling (strict-call-gate.ts): price the call; lower its output
    // budget to fit or refuse it. Passes through when no strict ceiling is declared.
    const strictGate = yield* applyStrictCallGate({
      state, providerName: input.providerName, modelId: input.modelId, intent: clampedIntent,
      systemPrompt: systemPromptWithDriver, messages: wireMessages, wireTools, tokenizerFamily: wireTokenizerFamily,
    });
    state = strictGate.state;
    const gatewayIntent: LlmCallIntent = strictGate.intent;
    if (guardWire !== null && guardWire.fired) {
      const guardMessage =
        `⚠️ head-truncation-guard: corrected prompt (${guardWire.correctedTokensBefore} tok) ` +
        `+ output budget exceeded num_ctx ${guardNumCtx}; shrank tool surface ` +
        `(dropped ${guardWire.droppedToolNames.length > 0 ? guardWire.droppedToolNames.join(", ") : "none"})` +
        ` then history (${guardWire.droppedMessageCount} oldest message(s)) to ` +
        `${guardWire.correctedTokensAfter} tok. System prompt head untouched` +
        `${guardWire.stillOverflowing ? " — STILL OVERFLOWS after both ladders; provider-side truncation risk remains" : ""}.`;
      // The step is the LEDGER fact: step-projection maps harness_signal
      // steps to the existing `harness-signal` kind through growRunLedger
      // at the pass boundary (no new kinds — wire-or-delete honored by reuse).
      state = transitionState(state, {
        steps: [...state.steps, makeStep("harness_signal", guardMessage)],
      });
      // Step-carried (rides history, not a Guidance field): ledgered with its id
      // but never stamped rendered — honestly `unobserved`, not untracked.
      state = (yield* injectSignal(state, {
        signalKind: "other",
        origin: "head-truncation-guard",
        content: guardMessage,
        metadata: {
          correctedTokensBefore: guardWire.correctedTokensBefore,
          correctedTokensAfter: guardWire.correctedTokensAfter,
          numCtx: guardNumCtx,
          droppedToolNames: guardWire.droppedToolNames,
          droppedMessageCount: guardWire.droppedMessageCount,
          stillOverflowing: guardWire.stillOverflowing,
        },
      })).state;
    }

    if (clampedBudget !== undefined && guardWire !== null && !guardWire.fired) {
      const clampMessage =
        `⚠️ head-truncation-guard: output budget clamped to ${clampedBudget} tok ` +
        `(corrected prompt ${guardWire.correctedTokensAfter} tok, num_ctx ${guardNumCtx}); ` +
        `tools and history untouched.`;
      state = transitionState(state, {
        steps: [...state.steps, makeStep("harness_signal", clampMessage)],
      });
      state = (yield* injectSignal(state, {
        signalKind: "other",
        origin: "head-truncation-guard",
        content: clampMessage,
        metadata: {
          correctedTokensAfter: guardWire.correctedTokensAfter,
          numCtx: guardNumCtx,
          clampedOutputBudget: clampedBudget,
        },
      })).state;
    }

    // D-2026-07-30-I: demand-driven num_ctx (opt-in). Only the local Ollama
    // provider reads request.numCtx (local.ts resolveOllamaNumCtx — request
    // wins over capability/config defaults), so this is a no-op elsewhere.
    // Gated on `providerName === "ollama"`, NOT `profile.tier === "local"` —
    // verified `tier: "local"` is also the generic capability FALLBACK for any
    // unrecognized provider (capability.ts fallbackCapability) and the "test"
    // stub's static entry, so tier alone would misfire on non-Ollama request
    // paths. Output budget 2000 matches from-kernel-state.ts's resolveCapability
    // call. Monotone within a run (never shrinks — Ollama reloads the model on
    // any num_ctx change): grows from state.meta.numCtxHighWater, capped at
    // the EFFECTIVE ceiling (GH #241: explicit override wins — a demand
    // bucket above the explicit window would ride request.numCtx past what
    // Ollama was told to enforce).
    const demandNumCtx =
      h.numCtxPolicy === "demand" && input.providerName === "ollama"
        ? nextNumCtx(
            // W2e review #2 (demand-policy leak): size from the guard's OWN
            // schema-inclusive, family-corrected arithmetic — a bucket that
            // ignored the FC tools array under-provisioned num_ctx while the
            // guard (capped at the same ceiling) read green.
            yield* estimateWireTokens(
              systemPromptWithDriver,
              wireMessages,
              wireTools,
              wireTokenizerFamily,
            ),
            2000,
            state.meta.numCtxHighWater,
            resolveEffectiveNumCtx(profile),
          )
        : undefined;
    if (demandNumCtx !== undefined) {
      state = transitionState(state, {
        meta: { ...state.meta, numCtxHighWater: demandNumCtx },
      });
    }

    // Wire-boundary facts (tracing audit L3/L4): recorded from the values just
    // computed above — the SAME ones the request is built from.
    const shippedTools = wireTools.length > 0 && context.toolCallingDriver.mode !== "text-parse" ? wireTools : [];
    const shippedNames = shippedTools.map((t) => t.name);
    // Tool-surface trace fields: computed BEFORE emitWireRequest overwrites lastShippedTools.
    const toolTrace = yield* toolTraceFields({
      previous: state.meta.lastShippedTools,
      current: shippedNames,
      provenance: params.toolProvenance ?? new Map(),
      previousMcp: state.meta.lastShippedMcpTools,
      toolIndexText: params.attribution?.systemParts.find((p) => p.section === "tool-index")?.text,
    });
    state = yield* emitWireRequest(state, {
      provider: input.providerName,
      numCtxSent: demandNumCtx,
      effectiveCeiling: guardNumCtx,
      explicitNumCtx: profile.explicitNumCtx,
      outputBudgetRequested: resolveOutputBudget(thinkIntent),
      outputBudgetSent: resolveOutputBudget(gatewayIntent),
      outputClamped: clampedBudget !== undefined,
      promptTokensEstimate: guardWire?.correctedTokensAfter,
      guardFired: guardWire?.fired === true,
      shippedTools: shippedNames,
      provenance: params.toolProvenance ?? new Map(),
      previousShippedTools: state.meta.lastShippedTools,
    });

    // Context attribution (§8), built from the same wire values the request
    // carries. A retry in this turn finds think's id already used and takes a
    // fresh one; the changes were reported on the first request.
    const firstRequest = params.callId !== undefined && state.meta.llmCallId !== params.callId;
    const callId = firstRequest && params.callId !== undefined ? params.callId : newLlmCallId();
    const toolSchemas = buildToolSchemaManifest(shippedTools, state.meta.lastToolSchemaHash, wireTokenizerFamily);
    const attribution = params.attribution
      ? buildContextAttribution(firstRequest ? params.attribution : { ...params.attribution, changes: [] }, wireMessages, wireTokenizerFamily)
      : undefined;
    // The head-truncation guard sheds the OLDEST messages, so the stable prefix
    // shrinks by as many; the cache boundary stays on the same message.
    const stableOnWire = Math.max(0, (params.stableMessageCount ?? 0) - (guardWire?.droppedMessageCount ?? 0));
    const lastProjectedMessages = stableOnWire > 0 ? wireMessages.slice(0, stableOnWire) : wireMessages;
    const lastProjectedContextChars = conversationChars(wireMessages);
    state = transitionState(state, {
      meta: {
        ...state.meta,
        llmCallId: callId,
        lastToolSchemaHash: toolSchemas.hash,
        lastShippedMcpTools: shippedMcpTools(shippedNames, params.toolProvenance ?? new Map()),
        ...(systemPromptWithDriver.length > 0 ? { lastSystemPrompt: systemPromptWithDriver } : {}),
        ...(lastProjectedMessages.length > 0 ? { lastProjectedMessages } : {}),
        lastProjectedContextChars,
      },
    });
    const emptyArgsRecovery =
      state.iteration > 0 &&
      (input.providerName === "ollama" || profile.tier === "local") &&
      wireTools.length > 0 &&
      context.toolCallingDriver.mode !== "text-parse" &&
      isEmptyArgsRecoveryTurn(state.steps);
    const zeroCallIntentRetry =
      state.iteration > 0 &&
      wireTools.length > 0 &&
      context.toolCallingDriver.mode !== "text-parse" &&
      isZeroCallIntentRetryTurn(state);
    const effectiveToolChoice =
      params.toolChoice !== undefined
        ? params.toolChoice
        : (runawayRetry && wireTools.length > 0 && context.toolCallingDriver.mode !== "text-parse" && !hasSuccessfulWorkToolCall(state)) ||
          emptyArgsRecovery ||
          zeroCallIntentRetry
          ? "required"
          : undefined;
    const llmStreamEffect = gatewayStream(llm, gatewayIntent, {
      messages: wireMessages,
      ...(stableOnWire > 0 ? { stableMessageCount: stableOnWire } : {}),
      ...(input.modelId ? { model: input.modelId } : {}),
      systemPrompt: systemPromptWithDriver,
      temperature: temp,
      // Snapshot run correlation into the request so the observable-LLM wrapper
      // (below the kernel) can key the LLMExchange trace to the real run instead
      // of the 'llm-direct'/0 placeholder. Build-time snapshot, FiberRef-free.
      traceContext: {
        taskId: state.taskId,
        iteration: state.iteration,
        callId,
        toolSchemas,
        ...(attribution ? { context: attribution } : {}),
        ...toolTrace,
      },
      ...(demandNumCtx !== undefined ? { numCtx: demandNumCtx } : {}),
      // TextParseDriver: pass empty tools array — constrained providers (Anthropic/OpenAI)
      // enforce FC when tools are present, which breaks text-parse mode for local models.
      // W2e: `wireTools` is the head-truncation-guard output (== llmTools when the
      // request fits — identity-preserving).
      ...(wireTools.length > 0 && context.toolCallingDriver.mode !== "text-parse" ? { tools: wireTools } : {}),
      ...(wantLogprobs ? { logprobs: true, topLogprobs: 5 } : {}),
      // Plan 9 #9: the one thinking-runaway retry runs with thinking off.
      // Lean thinking (default OFF) sends the same override on a tool-selection turn.
      ...(runawayRetry || params.thinking === false ? { thinking: false } : {}),
      ...(effectiveToolChoice !== undefined ? { toolChoice: effectiveToolChoice } : {}),
    });

    // Payload seam — the prepared stream effect for consumeThinkStream.
    return {
      state,
      llmStreamEffect,
      /** The output budget the request carries (an output-side shrink lowers it). */
      outputBudgetSent: resolveOutputBudget(gatewayIntent),
      /** A strict cost ceiling refused the call: the stream effect must NOT be run. */
      refused: strictGate.refused,
    };
  });
}
