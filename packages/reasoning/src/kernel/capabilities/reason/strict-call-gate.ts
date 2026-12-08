/**
 * Think call gate for the strict cost ceiling (`.withBudget({ costLimit, strict: true })`).
 *
 * Runs in `prepareThinkGatewayCall`, where the wire request is known: it prices
 * the call (estimated prompt tokens + the output budget at the output rate)
 * against the run's remaining `costLimit` and applies the verdict of
 * `loop/strict-call-budget.ts`:
 *
 * - fits: the request is untouched;
 * - lowered: the intent's output budget drops to what fits, traced as a
 *   `harness_signal` step plus an injected-signal ledger entry (no console output);
 * - refused (nothing fits, or an unknown price): `state.meta.strictBudgetRefusal`
 *   is set and the call is not sent. `budgetSignalOfState` reads the refusal as
 *   an exceeded budget, so the next pass's pre-call check ends the run through
 *   the Arbitrator (`budget_exceeded`, `BudgetExhausted`), the one termination owner.
 *
 * No strict ceiling declared: returns its inputs untouched (byte-identical).
 */
import { Effect } from "effect";
import type { TokenizerFamily } from "@reactive-agents/llm-provider";
import type { LlmCallIntent } from "../../llm-gateway.js";
import { resolveOutputBudget } from "../../llm-gateway.js";
import { budgetSignalOfState, strictCostLimitOfState } from "../decide/budget-signal.js";
import { refusalOfVerdict } from "../../loop/strict-call-budget.js";
import { transitionState, type KernelState } from "../../state/kernel-state.js";
import { makeStep } from "../sense/step-utils.js";
import { injectSignal } from "../reflect/signal-injection.js";
import { priceStrictCall, worstCaseRates, type WireToolPayload } from "../../strict-call-pricing.js";
import type { LLMMessage } from "@reactive-agents/llm-provider";

// The pricing rule is shared with the gateway's direct-call gate; the name stays importable from here.
export { worstCaseRates };

/** What {@link applyStrictCallGate} reads. */
export interface StrictCallGateParams {
  readonly state: KernelState;
  readonly providerName: string | undefined;
  readonly modelId: string | undefined;
  /** The intent the request would be sent with. */
  readonly intent: LlmCallIntent;
  readonly systemPrompt: string;
  readonly messages: readonly LLMMessage[];
  readonly wireTools: readonly WireToolPayload[];
  readonly tokenizerFamily: TokenizerFamily | undefined;
}

/** The gate's outcome: the (maybe lowered) intent, the (maybe traced) state, and whether the call is refused. */
export interface StrictCallGateResult {
  readonly state: KernelState;
  readonly intent: LlmCallIntent;
  readonly refused: boolean;
}

/**
 * The think result for a refused call: shaped like a failed stream (so think
 * returns the state as-is) but the state's status is unchanged and carries
 * `meta.strictBudgetRefusal`. No model call ran; the next pass's pre-call check
 * ends the run `budget_exceeded`.
 */
export function refusedStreamResult(state: KernelState) {
  return {
    _tag: "failed" as const,
    cause: "strict-cost-ceiling: call refused",
    discarded: { textChars: 0, thinkingChars: 0, toolCalls: 0 },
    failedBeforeFirstEvent: true,
    state,
  };
}

/** Price the call and apply the strict verdict. Passes through when no strict ceiling is declared. */
export function applyStrictCallGate(params: StrictCallGateParams) {
  return Effect.gen(function* () {
    const { intent } = params;
    let { state } = params;
    const costLimit = strictCostLimitOfState(state);
    if (costLimit === undefined) return { state, intent, refused: false } satisfies StrictCallGateResult;

    const signal = budgetSignalOfState(state);
    const meter = state.meta.runBudgetMeter;
    const requestedMaxTokens = resolveOutputBudget(intent);
    const { verdict, inputTokens } = yield* priceStrictCall({
      costLimit,
      spendUsd: signal?.costUsd ?? 0,
      spendComplete: meter?.costComplete !== false,
      providerName: params.providerName,
      modelId: params.modelId,
      systemPrompt: params.systemPrompt,
      messages: params.messages,
      wireTools: params.wireTools,
      tokenizerFamily: params.tokenizerFamily,
      requestedMaxTokens,
    });
    if (verdict.kind === "fits") return { state, intent, refused: false } satisfies StrictCallGateResult;

    const refusal = refusalOfVerdict(verdict, costLimit);
    const message =
      verdict.kind === "lowered"
        ? `⚠️ strict-cost-ceiling: output budget lowered to ${verdict.maxTokens} tok ` +
          `(requested ${requestedMaxTokens ?? "provider default"}) so spend $${(signal?.costUsd ?? 0).toFixed(4)} ` +
          `plus this call's worst case $${verdict.worstCaseUsd.toFixed(4)} stays within costLimit $${costLimit.toFixed(4)}.`
        : `⚠️ strict-cost-ceiling: call refused (${refusal?.reason ?? "unknown"}); spend ` +
          `$${(signal?.costUsd ?? 0).toFixed(4)}, costLimit $${costLimit.toFixed(4)}. The run ends budget_exceeded.`;
    state = transitionState(state, { steps: [...state.steps, makeStep("harness_signal", message)] });
    state = (yield* injectSignal(state, {
      signalKind: "other",
      origin: "strict-cost-ceiling",
      content: message,
      metadata: {
        verdict: verdict.kind,
        costLimit,
        spendUsd: signal?.costUsd ?? 0,
        estimatedInputTokens: inputTokens,
        ...(requestedMaxTokens !== undefined ? { requestedMaxTokens } : {}),
        ...(verdict.kind === "lowered" ? { loweredMaxTokens: verdict.maxTokens, worstCaseUsd: verdict.worstCaseUsd } : {}),
        ...(refusal !== undefined ? { refusal: refusal.reason } : {}),
      },
    })).state;

    if (verdict.kind === "lowered") {
      return { state, intent: { ...intent, budgetTokens: verdict.maxTokens }, refused: false } satisfies StrictCallGateResult;
    }
    state = transitionState(state, { meta: { ...state.meta, strictBudgetRefusal: refusal } });
    return { state, intent, refused: true } satisfies StrictCallGateResult;
  });
}
