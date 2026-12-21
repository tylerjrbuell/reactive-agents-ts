import { Effect, Context, Layer } from "effect";
import type { VerificationResult, VerificationConfig, VerificationLLM, LayerResult, RiskLevel } from "./types.js";
import { VerificationError } from "./errors.js";
import { checkSemanticEntropy, checkSemanticEntropyLLM } from "./layers/semantic-entropy.js";
import { checkFactDecomposition, checkFactDecompositionLLM } from "./layers/fact-decomposition.js";
import { checkMultiSource, checkMultiSourceLLM } from "./layers/multi-source.js";
import { checkSelfConsistency } from "./layers/self-consistency.js";
import { checkNli } from "./layers/nli.js";
import { checkHallucination, checkHallucinationLLM } from "./layers/hallucination-detection.js";

// ─── Service Tag ───

export class VerificationService extends Context.Tag("VerificationService")<
  VerificationService,
  {
    /** Verify a response against an input query. */
    readonly verify: (
      response: string,
      input: string,
    ) => Effect.Effect<VerificationResult, VerificationError>;

    /** Get current verification config. */
    readonly getConfig: () => Effect.Effect<VerificationConfig, never>;
  }
>() {}

// ─── Implementation factory (shared by static Layer + runtime LLM wiring) ───

/**
 * Build the VerificationService implementation for the given config.
 * When `llm` is provided and `config.useLLMTier` is true, semantic entropy,
 * fact decomposition, multi-source, and hallucination layers use LLM-backed checks.
 */
export const makeVerificationService = (
  config: VerificationConfig,
  llm?: VerificationLLM,
): Context.Tag.Service<VerificationService> => ({
  verify: (response, input) =>
    Effect.gen(function* () {
      const layerResults: LayerResult[] = [];
      const useLLM = config.useLLMTier === true && llm != null;

      if (config.enableSemanticEntropy) {
        layerResults.push(
          yield* (useLLM
            ? checkSemanticEntropyLLM(response, input, llm!)
            : checkSemanticEntropy(response, input)),
        );
      }

      if (config.enableFactDecomposition) {
        layerResults.push(
          yield* (useLLM
            ? checkFactDecompositionLLM(response, llm!)
            : checkFactDecomposition(response)),
        );
      }

      if (config.enableMultiSource) {
        layerResults.push(
          yield* (useLLM
            ? checkMultiSourceLLM(response, llm!)
            : checkMultiSource(response)),
        );
      }

      if (config.enableSelfConsistency) {
        layerResults.push(yield* checkSelfConsistency(response));
      }

      if (config.enableNli) {
        layerResults.push(yield* checkNli(response, input));
      }

      if (config.enableHallucinationDetection) {
        layerResults.push(
          yield* (useLLM
            ? checkHallucinationLLM(response, input, llm!, config.hallucinationThreshold ?? 0.10)
            : checkHallucination(response, input, config.hallucinationThreshold ?? 0.10)),
        );
      }

      const overallScore =
        layerResults.length > 0
          ? layerResults.reduce((sum, r) => sum + r.score, 0) / layerResults.length
          : 0.5;

      const riskLevel: RiskLevel =
        overallScore >= 0.8 ? "low" :
        overallScore >= 0.6 ? "medium" :
        overallScore >= 0.4 ? "high" : "critical";

      const recommendation =
        overallScore >= config.passThreshold ? "accept" as const :
        overallScore >= config.riskThreshold ? "review" as const :
        "reject" as const;

      return {
        status: "verified" as const,
        overallScore,
        passed: overallScore >= config.passThreshold,
        riskLevel,
        layerResults: [...layerResults],
        recommendation,
        verifiedAt: new Date(),
      } satisfies VerificationResult;
    }),

  getConfig: () => Effect.succeed(config),
});

// ─── Live Implementation ───

export const VerificationServiceLive = (config: VerificationConfig, llm?: VerificationLLM) =>
  Layer.succeed(VerificationService, makeVerificationService(config, llm));
