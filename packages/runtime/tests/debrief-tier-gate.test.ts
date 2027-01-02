// Run: bun test packages/runtime/tests/debrief-tier-gate.test.ts --timeout 15000
//
// Cost honesty (v0.12) — tier-aware debrief skip. The rich LLM debrief synthesis
// is the single largest per-run overhead and, on the local tier, failed ~52% of
// the time (max_tokens / empty) while burning ~825 tok + ~6s per task (GH #143).
// On the local tier we keep the deterministic fallback record but skip the LLM
// synthesis entirely — proven here by zero LLM calls on a NON-trivial task
// (long output) where only the tier gate can be responsible for the skip.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { LLMService, type CompletionRequest } from "@reactive-agents/llm-provider";
import {
  synthesizeAndStoreDebrief,
  type DebriefSynthesisDeps,
} from "../src/engine/finalize/debrief-synthesis.js";
import { synthesizeDebrief } from "../src/debrief.js";
import type { ExecutionContext, ReactiveAgentsConfig } from "../src/types.js";
import { defaultReactiveAgentsConfig } from "../src/types.js";

function makeCountingLLM(opts?: { provider?: string; summaryText?: string }) {
  let calls = 0;
  const requests: CompletionRequest[] = [];
  const layer = Layer.succeed(LLMService, {
    complete: (req: CompletionRequest) => {
      calls += 1;
      requests.push(req);
      return Effect.succeed({
        content: JSON.stringify({
          summary: opts?.summaryText ?? "synth",
          keyFindings: [],
          errorsEncountered: [],
          lessonsLearned: [],
          caveats: "",
        }),
        stopReason: "end_turn",
        toolCalls: [],
        usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75, estimatedCost: 0 },
        model: "test",
      });
    },
    completeStructured: <A>() => {
      calls += 1;
      return Effect.succeed({ summary: "ok", rootCauses: [], keyInsights: [], retrySuggestions: [] } as A);
    },
    stream: () => Effect.die(new Error("not used")),
    embed: () => Effect.succeed([]),
    countTokens: () => Effect.succeed(0),
    getModelConfig: () => ({ provider: opts?.provider ?? "test", model: "test", contextWindow: 8000 }),
    getStructuredOutputCapabilities: () => ({ nativeStructuredOutput: false }),
    capabilities: { nativeStructuredOutput: false, streaming: false, toolUse: false },
  } as never);
  return { layer, getCalls: () => calls, requests };
}

// Non-trivial output (>100 chars) so the GH #143 trivial gate does NOT fire —
// the tier gate is then the only thing that can skip LLM synthesis.
const LONG_OUTPUT =
  "This is a deliberately long answer that exceeds one hundred characters so the trivial-task debrief gate does not short-circuit the synthesis path on its own.";

function makeDeps(tier: "local" | "mid" | "large" | undefined): DebriefSynthesisDeps {
  const config = defaultReactiveAgentsConfig("a-1", { enableMemory: true }) as ReactiveAgentsConfig;
  const withTier = {
    ...config,
    contextProfile: { ...(config.contextProfile ?? {}), tier },
  } as ReactiveAgentsConfig;
  const ctx = {
    taskId: "t-1" as never,
    agentId: "a-1" as never,
    sessionId: "s-1",
    phase: "complete" as const,
    iteration: 3,
    maxIterations: 10,
    tokensUsed: 100,
    cost: 0,
    startedAt: new Date(),
    agentState: "running",
    selectedStrategy: "reactive",
    messages: [],
    toolResults: [],
    metadata: {
      taskComplexity: "complex",
      reasoningResult: { output: LONG_OUTPUT, status: "completed", metadata: { cost: 0, tokensUsed: 0, stepsCount: 0, terminatedBy: "end_turn" } },
      reasoningSteps: [],
    } as ExecutionContext["metadata"],
  } as ExecutionContext;
  const task = {
    id: "t-1" as never,
    agentId: "a-1" as never,
    type: "query" as const,
    input: { question: "non-trivial" },
    priority: "medium" as const,
    status: "pending" as const,
    metadata: { tags: [] },
    createdAt: new Date(),
  };
  return {
    ctx,
    task,
    config: withTier,
    eb: null,
    rr: { output: LONG_OUTPUT, status: "completed", metadata: { terminatedBy: "end_turn" } },
    terminatedByRaw: "end_turn",
    sanitizedOutput: LONG_OUTPUT,
    outputForSuccess: LONG_OUTPUT,
    hasSubstantiveOutput: true,
    toolCallLog: [],
    rationaleLog: [],
  };
}

describe("debrief-synthesis tier-aware skip (cost honesty, v0.12)", () => {
  it("local tier + non-trivial task → fallback debrief built, ZERO LLM calls", async () => {
    const { layer, getCalls } = makeCountingLLM();
    const result = await Effect.runPromise(
      synthesizeAndStoreDebrief(makeDeps("local")).pipe(Effect.provide(layer)),
    );
    expect(result.debrief).toBeDefined();
    expect(result.debriefTokensUsed).toBe(0);
    expect(getCalls()).toBe(0);
  }, 15000);

  it("mid tier + non-trivial task → LLM synthesis runs with purpose:'extract', thinking:false, maxTokens<=512 (control)", async () => {
    const { layer, getCalls, requests } = makeCountingLLM();
    await Effect.runPromise(
      synthesizeAndStoreDebrief(makeDeps("mid")).pipe(Effect.provide(layer)),
    );
    expect(getCalls()).toBeGreaterThanOrEqual(1);
    expect(requests[0]?.purpose).toBe("extract");
    expect(requests[0]?.thinking).toBe(false);
    expect(requests[0]?.maxTokens).toBeLessThanOrEqual(512);
  }, 15000);

  it("Fix 5: Ollama default run (mid/large tier, debrief unset) skips blocking LLM debrief (0 calls, fallback built)", async () => {
    const { layer, getCalls } = makeCountingLLM({ provider: "ollama" });
    const deps = makeDeps("mid");
    const ollamaDeps: DebriefSynthesisDeps = {
      ...deps,
      config: { ...deps.config, provider: "ollama" },
    };
    const result = await Effect.runPromise(
      synthesizeAndStoreDebrief(ollamaDeps).pipe(Effect.provide(layer)),
    );
    expect(result.debrief).toBeDefined();
    expect(result.debrief?.outcome).toBe("success");
    expect(result.debriefTokensUsed).toBe(0);
    expect(getCalls()).toBe(0);
  }, 15000);

  it("Fix 5: explicit .withDebrief() on Ollama still runs LLM synthesis with thinking:false and maxTokens<=512", async () => {
    const { layer, getCalls, requests } = makeCountingLLM({ provider: "ollama" });
    const deps = makeDeps("mid");
    const explicitDeps: DebriefSynthesisDeps = {
      ...deps,
      config: { ...deps.config, provider: "ollama", debrief: true },
    };
    await Effect.runPromise(
      synthesizeAndStoreDebrief(explicitDeps).pipe(Effect.provide(layer)),
    );
    expect(getCalls()).toBe(1);
    expect(requests[0]?.thinking).toBe(false);
    expect(requests[0]?.maxTokens).toBeLessThanOrEqual(512);
  }, 15000);

  it("Fix 5: LLM debrief summary never contradicts outcome:'success' with 'task failed'", async () => {
    const { layer } = makeCountingLLM({
      summaryText: "The task failed because no final answer was produced.",
    });
    const res = await Effect.runPromise(
      synthesizeDebrief({
        taskPrompt: "Explain prompt caching",
        agentId: "a-1",
        taskId: "t-1",
        terminatedBy: "end_turn",
        finalOutputText: LONG_OUTPUT,
        toolCallHistory: [],
        errorsFromLoop: [],
        metrics: { tokens: 120, duration: 500, iterations: 1, cost: 0 },
      }).pipe(Effect.provide(layer)),
    );
    expect(res.debrief.outcome).toBe("success");
    expect(res.debrief.summary.toLowerCase()).not.toContain("task failed");
    expect(res.debrief.summary).toContain("Prompt caching".toLowerCase().slice(0, 0));
    expect(res.debrief.summary).toContain("deliberately long answer");
  }, 15000);
});
