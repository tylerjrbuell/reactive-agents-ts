/**
 * Strict cost ceiling for DIRECT model calls: the calls a strategy makes through
 * `gatewayComplete` outside the kernel think step (plan synthesis, critique,
 * extraction, classification, decomposition).
 *
 * The kernel think call is gated where its wire request is built
 * (`capabilities/reason/strict-call-gate.ts`, state-carried). A direct call has
 * no kernel state, so this gate reads the run's ambient meter and ORIGINAL
 * limits (`CurrentRunBudget`, `CurrentRunBudgetLimits`, never a per-kernel
 * reduced limit) and applies the SAME pricing rule (`strict-call-pricing.ts`,
 * verdicts in `loop/strict-call-budget.ts`):
 *
 * - fits: the request is untouched;
 * - lowered: `maxTokens` drops to what fits the remaining `costLimit`;
 * - refused (nothing fits, or an unknown price): the refusal is recorded on the
 *   run meter and the call fails without being sent. `budgetSignalOfState`
 *   reads `meter.strictRefusal` as an exceeded budget, so the kernel's next
 *   pre-call check ends the run `budget_exceeded` through the Arbitrator, the
 *   same exit a refused think call takes.
 *
 * No meter, no strict ceiling, or a settled meter: the request is returned
 * as-is, so every non-strict run is byte-identical.
 */
import { Effect, FiberRef, Schema } from "effect";
import {
  LLMError,
  LLMProviderType,
  resolveCapability,
  type CompletionRequest,
  type LLMProvider,
  type LLMService,
} from "@reactive-agents/llm-provider";
import { refusalOfVerdict } from "./loop/strict-call-budget.js";
import { CurrentRunBudget, CurrentRunBudgetLimits } from "./run-budget.js";
import { priceStrictCall } from "./strict-call-pricing.js";

type LLMServiceShape = LLMService["Type"];

const isLLMProvider = Schema.is(LLMProviderType);

/**
 * The provider a refused call reports. `LLMError.provider` is the closed
 * `LLMProvider` union, which has no `"test"` member, so the test provider (and
 * any name outside the union) reads as custom. The pricing lookup above keeps
 * the raw provider name; only this error field is relabelled.
 */
function errorProvider(provider: string | undefined): LLMProvider {
  return provider !== undefined && isLLMProvider(provider) ? provider : "custom";
}

/**
 * Price a finalized direct request against the run's strict ceiling. Returns the
 * request to send (maxTokens possibly lowered) or fails with an `LLMError`
 * when the call is refused.
 */
export function gateDirectCall(
  llm: LLMServiceShape,
  request: CompletionRequest,
): Effect.Effect<CompletionRequest, LLMError> {
  return Effect.gen(function* () {
    const meter = yield* FiberRef.get(CurrentRunBudget);
    const limits = yield* FiberRef.get(CurrentRunBudgetLimits);
    const costLimit = limits?.costLimit;
    if (
      meter === null ||
      meter.settled === true ||
      limits?.strict !== true ||
      costLimit === undefined ||
      !Number.isFinite(costLimit)
    ) {
      return request;
    }

    // A service that cannot report its config degrades to the request's own model fields.
    const config = yield* (llm.getModelConfig?.() ?? Effect.succeed(undefined)).pipe(
      Effect.catchAllDefect(() => Effect.succeed(undefined)),
    );
    const providerName = (typeof request.model === "object" ? request.model?.provider : undefined) ?? config?.provider;
    const modelId = typeof request.model === "string" ? request.model : (request.model?.model ?? config?.model);

    const { verdict, inputTokens } = yield* priceStrictCall({
      costLimit,
      spendUsd: meter.cost,
      spendComplete: meter.costComplete !== false,
      providerName,
      modelId,
      systemPrompt: request.systemPrompt ?? "",
      messages: request.messages,
      wireTools: request.tools ?? [],
      tokenizerFamily: resolveCapability(providerName ?? "", modelId ?? "").tokenizerFamily,
      requestedMaxTokens: request.maxTokens,
    });
    if (verdict.kind === "fits") return request;
    if (verdict.kind === "lowered") return { ...request, maxTokens: verdict.maxTokens };

    const refusal = refusalOfVerdict(verdict, costLimit);
    if (refusal !== undefined) meter.strictRefusal = refusal;
    return yield* Effect.fail(
      new LLMError({
        message:
          `strict-cost-ceiling: call refused (${refusal?.reason ?? "unknown"}); spend ` +
          `$${meter.cost.toFixed(4)}, costLimit $${costLimit.toFixed(4)}, estimated prompt ${inputTokens} tok. ` +
          `The run ends budget_exceeded.`,
        provider: errorProvider(providerName),
      }),
    );
  });
}
