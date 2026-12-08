/**
 * Strict cost ceiling: pricing one model call against the run's remaining
 * `costLimit` (`.withBudget({ costLimit, strict: true })`).
 *
 * The ONE pricing rule both gates share: the kernel think-call gate
 * (`capabilities/reason/strict-call-gate.ts`, which owns the kernel state writes)
 * and the direct-call gate (`direct-call-strict-gate.ts`, which `llm-gateway.ts`
 * runs for calls a strategy makes outside the kernel think step). The verdict arithmetic itself is
 * `loop/strict-call-budget.ts`; this module only gathers its inputs: the
 * prompt-size estimate and the worst-case rates from the price book.
 *
 * Lives beside `llm-gateway.ts` (not under `capabilities/`) so the gateway can
 * import it without a module cycle.
 */
import { Effect, Option } from "effect";
import {
  PriceBook,
  estimateTokenCount,
  priceFor,
  type LLMMessage,
  type PriceEntry,
  type TokenizerFamily,
} from "@reactive-agents/llm-provider";
import { strictCallVerdict, type StrictCallRates, type StrictCallVerdict } from "./loop/strict-call-budget.js";

/** The FC wire-array element shape as built by think.ts `llmTools`. */
export interface WireToolPayload {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

/**
 * The prompt's token estimate: the messages (system prompt first) plus the
 * tool-schema array as it rides the wire. Pure arithmetic, no LLM call.
 */
export function estimateWireTokens(
  systemPrompt: string,
  messages: readonly LLMMessage[],
  wireTools: readonly WireToolPayload[],
  tokenizerFamily?: TokenizerFamily,
): Effect.Effect<number, never> {
  return Effect.gen(function* () {
    const promptTerm = yield* estimateTokenCount(
      [{ role: "system" as const, content: systemPrompt }, ...messages],
      tokenizerFamily,
    );
    const schemaTerm =
      wireTools.length === 0
        ? 0
        : yield* estimateTokenCount(
            [{ role: "user" as const, content: JSON.stringify(wireTools) }],
            tokenizerFamily,
          );
    return promptTerm + schemaTerm;
  });
}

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

/** What {@link priceStrictCall} reads: the wire request and the run's spend. */
export interface StrictCallPricingParams {
  readonly costLimit: number;
  /** Run spend so far, USD. */
  readonly spendUsd: number;
  /** `false` once any earlier call had no known price. */
  readonly spendComplete: boolean;
  readonly providerName: string | undefined;
  readonly modelId: string | undefined;
  readonly systemPrompt: string;
  readonly messages: readonly LLMMessage[];
  readonly wireTools: readonly WireToolPayload[];
  readonly tokenizerFamily: TokenizerFamily | undefined;
  /** The request's output budget; `undefined` = provider default. */
  readonly requestedMaxTokens: number | undefined;
}

/** The verdict plus the prompt estimate it was priced on. */
export interface StrictCallPricing {
  readonly verdict: StrictCallVerdict;
  readonly inputTokens: number;
}

/**
 * Price one call and decide it. The price book in context (the run's user
 * prices) wins over the built-in table; no known price is an `unknown-price`
 * verdict, never a free call.
 */
export function priceStrictCall(params: StrictCallPricingParams): Effect.Effect<StrictCallPricing, never> {
  return Effect.gen(function* () {
    const inputTokens = yield* estimateWireTokens(params.systemPrompt, params.messages, params.wireTools, params.tokenizerFamily);
    const book = yield* Effect.serviceOption(PriceBook);
    const provider = params.providerName ?? "";
    const model = params.modelId ?? "";
    const entry = Option.isSome(book) ? book.value.priceFor(provider, model) : priceFor(provider, model);
    const verdict = strictCallVerdict({
      costLimit: params.costLimit,
      spendUsd: params.spendUsd,
      spendComplete: params.spendComplete,
      inputTokens,
      requestedMaxTokens: params.requestedMaxTokens,
      rates: Option.isSome(entry) ? worstCaseRates(entry.value, inputTokens) : undefined,
    });
    return { verdict, inputTokens };
  });
}
