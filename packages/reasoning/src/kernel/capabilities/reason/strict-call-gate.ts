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
import { Effect, Option } from "effect";
import { PriceBook, priceFor, type PriceEntry, type TokenizerFamily } from "@reactive-agents/llm-provider";
import type { LlmCallIntent } from "../../llm-gateway.js";
import { resolveOutputBudget } from "../../llm-gateway.js";
import { budgetSignalOfState, strictCostLimitOfState } from "../decide/budget-signal.js";
import { refusalOfVerdict, strictCallVerdict, type StrictCallRates } from "../../loop/strict-call-budget.js";
import { transitionState, type KernelState } from "../../state/kernel-state.js";
import { makeStep } from "../sense/step-utils.js";
import { injectSignal } from "../reflect/signal-injection.js";
import { estimateWireTokens, type WireToolPayload } from "./head-truncation-guard.js";
import type { LLMMessage } from "@reactive-agents/llm-provider";

/**
 * The dearest per-1M rates a call of `promptTokens` can bill at: the entry's
 * long-context tier for that prompt size, and the dearest of uncached input
 * and cache-write rates for the input side. Pure.
 */
export function worstCaseRates(entry: PriceEntry, promptTokens: number): StrictCallRates {
  const tier = [...(entry.tiers ?? [])].reverse().find((t) => promptTokens >= t.minPromptTokens);
  const input = tier?.input ?? entry.input;
  const output = tier?.output ?? entry.output;
  const write5m = tier?.cacheWrite5m ?? entry.cacheWrite5m ?? input;
  const write1h = tier?.cacheWrite1h ?? entry.cacheWrite1h ?? write5m;
  return { inputPerMillion: Math.max(input, write5m, write1h), outputPerMillion: output };
}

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
    const inputTokens = yield* estimateWireTokens(params.systemPrompt, params.messages, params.wireTools, params.tokenizerFamily);
    const book = yield* Effect.serviceOption(PriceBook);
    const provider = params.providerName ?? "";
    const model = params.modelId ?? "";
    const entry = Option.isSome(book) ? book.value.priceFor(provider, model) : priceFor(provider, model);
    const requestedMaxTokens = resolveOutputBudget(intent);
    const verdict = strictCallVerdict({
      costLimit,
      spendUsd: signal?.costUsd ?? 0,
      spendComplete: meter?.costComplete !== false,
      inputTokens,
      requestedMaxTokens,
      rates: Option.isSome(entry) ? worstCaseRates(entry.value, inputTokens) : undefined,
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
