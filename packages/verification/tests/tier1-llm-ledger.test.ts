import { describe, test, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { LLMService } from "@reactive-agents/llm-provider";
import {
  VerificationService,
  createVerificationLayer,
  createVerificationLayerWithRuntimeLlm,
} from "../src/index.js";

describe("Tier-1 verification LLM ledger invariant", () => {
  test("createVerificationLayerWithRuntimeLlm routes all LLM calls through LLMService", async () => {
    let completeCalls = 0;
    let embedCalls = 0;

    const SpyLLMLayer = Layer.succeed(LLMService, {
      complete: (_req: unknown) => {
        completeCalls++;
        return Effect.succeed({
          content: "[]",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 },
          model: "test-model",
          stopReason: "end_turn" as const,
        });
      },
      embed: (texts: readonly string[]) => {
        embedCalls++;
        return Effect.succeed(texts.map(() => [0.1, 0.2, 0.3]));
      },
    } as any);

    const layer = createVerificationLayerWithRuntimeLlm({
      enableSemanticEntropy: true,
      enableFactDecomposition: true,
      enableMultiSource: false,
      enableSelfConsistency: false,
      enableNli: false,
      enableHallucinationDetection: false,
    }).pipe(Layer.provide(SpyLLMLayer));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* VerificationService;
        return yield* svc.verify(
          "TypeScript was released by Microsoft in 2012. It adds static types to JavaScript.",
          "Tell me about TypeScript.",
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(result.status).toBe("verified");
    expect(completeCalls + embedCalls).toBeGreaterThan(0);
  });

  test("createVerificationLayer does not call LLM when useLLMTier is unset or false", async () => {
    let completeCalls = 0;
    let embedCalls = 0;

    const spyLLM = {
      complete: () => {
        completeCalls++;
        return Effect.succeed({ content: "[]" });
      },
      embed: (texts: readonly string[]) => {
        embedCalls++;
        return Effect.succeed(texts.map(() => [0, 0, 0]));
      },
    };

    for (const useLLMTier of [undefined, false] as const) {
      const layer = createVerificationLayer(
        {
          enableSemanticEntropy: true,
          enableFactDecomposition: true,
          enableMultiSource: false,
          enableSelfConsistency: true,
          enableNli: true,
          useLLMTier,
        },
        spyLLM,
      );

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* VerificationService;
          return yield* svc.verify("Paris is the capital of France.", "Capital of France?");
        }).pipe(Effect.provide(layer)),
      );

      expect(result.status).toBe("verified");
    }

    expect(completeCalls).toBe(0);
    expect(embedCalls).toBe(0);
  });
});
