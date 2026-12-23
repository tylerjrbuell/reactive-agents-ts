// Run: bun test packages/runtime/tests/seam-structured-extraction-cost.test.ts --timeout 20000
//
// Seam pins for Issue #524 (structured-output extraction retries counted in
// TokenUsage, StreamCompleted.metadata, receipt, and RunCostFinalized) and
// Issue #530 (strict cost ceiling accumulates user pricing for Ollama models).

import { describe, expect, it } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Layer, Schema, Stream } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import {
  LLMService,
  TestLLMService,
  costFields,
  openAICompatBillableUsage,
  type StreamEvent,
  type TokenUsage,
} from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/builder.js";
import type { AgentStreamEvent } from "../src/stream-types.js";

const CITY = Schema.Struct({ city: Schema.String });

const settle = () => new Promise<void>((r) => setTimeout(r, 80));

type PriceRule = (callIndex: number) => { readonly cost: number; readonly input: number; readonly output: number };

const pricedPromptModeLLM = (
  scenario: Parameters<typeof TestLLMService>[0],
  rule: PriceRule,
) => {
  const base = TestLLMService(scenario);
  let callIdx = 0;
  const makeUsage = (idx: number): TokenUsage => {
    const { cost, input, output } = rule(idx);
    return {
      inputTokens: input,
      outputTokens: output,
      totalTokens: input + output,
      estimatedCost: cost,
      priceSource: "user",
    };
  };
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      getStructuredOutputCapabilities: () =>
        base.getStructuredOutputCapabilities().pipe(Effect.map((c) => ({ ...c, nativeJsonMode: false }))),
      complete: (req) => {
        const idx = ++callIdx;
        return base.complete(req).pipe(Effect.map((r) => ({ ...r, usage: makeUsage(idx) })));
      },
      stream: (req) => {
        const idx = ++callIdx;
        const usage = makeUsage(idx);
        return base.stream(req).pipe(
          Effect.map((s) =>
            Stream.map(s, (ev: StreamEvent): StreamEvent => (ev.type === "usage" ? { ...ev, usage } : ev)),
          ),
        );
      },
    }),
  );
};

describe("Issue #524 — structured-output extraction retries in TokenUsage & run totals", () => {
  it("failed extraction retries emit TokenUsage and are included in StreamCompleted.metadata and RunCostFinalized", async () => {
    const agent = await ReactiveAgents.create()
      .withName("extract-retry-fail-524")
      .withProvider("test")
      .withReplayLLM(
        pricedPromptModeLLM(
          [
            { text: "FINAL ANSWER: The city is Paris." },
            { text: "not valid json 1" },
            { text: "not valid json 2" },
            { text: "not valid json 3" },
          ],
          (i) => ({ cost: 0.001 * i, input: 100 * i, output: 20 * i }),
        ),
      )
      .withReasoning({ maxIterations: 1, defaultStrategy: "reactive" })
      .build();

    try {
      const busEvents: AgentEvent[] = [];
      await agent.subscribe((e) => {
        busEvents.push(e);
      });

      const streamEvents: AgentStreamEvent[] = [];
      for await (const ev of agent.runStream("Name a city", {
        outputSchema: CITY,
        outputSchemaOptions: { mode: "fast", onParseFail: "degrade" },
        density: "full",
      })) {
        streamEvents.push(ev);
      }
      await settle();

      const tokenUsages = streamEvents.filter(
        (e): e is Extract<AgentStreamEvent, { _tag: "TokenUsage" }> => e._tag === "TokenUsage",
      );
      const completed = streamEvents.find(
        (e): e is Extract<AgentStreamEvent, { _tag: "StreamCompleted" }> => e._tag === "StreamCompleted",
      );

      expect(completed).toBeDefined();
      expect(completed!.object).toBeUndefined();
      expect(completed!.objectError).toBeDefined();
      expect(completed!.objectReport?.promptAttempts).toBe(3);

      // 1 main call + 3 extraction attempts = 4 TokenUsage events
      expect(tokenUsages.length).toBe(4);

      const expectedTokens = tokenUsages.reduce((sum, e) => sum + e.tokensTotal, 0);
      const expectedCost = tokenUsages.reduce((sum, e) => sum + (e.costUsd ?? 0), 0);

      expect(completed!.metadata.tokensUsed).toBe(expectedTokens);
      expect(completed!.metadata.cost).toBeCloseTo(expectedCost, 12);
      expect(completed!.metadata.llmCalls).toBe(4);

      const taskId = String(completed!.taskId);
      const finalized = busEvents.filter(
        (e): e is Extract<AgentEvent, { _tag: "RunCostFinalized" }> =>
          e._tag === "RunCostFinalized" && e.taskId === taskId,
      );
      expect(finalized.length).toBe(1);
      expect(finalized[0]!.totalCostUsd).toBeCloseTo(expectedCost, 12);
      expect(finalized[0]!.costComplete).toBe(true);
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("successful extraction retry emits TokenUsage for all attempts and includes them in StreamCompleted.metadata and RunCostFinalized", async () => {
    const agent = await ReactiveAgents.create()
      .withName("extract-retry-ok-524")
      .withProvider("test")
      .withReplayLLM(
        pricedPromptModeLLM(
          [
            { text: "FINAL ANSWER: The city is Rome." },
            { text: "not json" },
            { text: '{"city":"Rome"}' },
          ],
          (i) => ({ cost: 0.002 * i, input: 150 * i, output: 30 * i }),
        ),
      )
      .withReasoning({ maxIterations: 1, defaultStrategy: "reactive" })
      .build();

    try {
      const busEvents: AgentEvent[] = [];
      await agent.subscribe((e) => {
        busEvents.push(e);
      });

      const streamEvents: AgentStreamEvent[] = [];
      for await (const ev of agent.runStream("Name a city", {
        outputSchema: CITY,
        outputSchemaOptions: { mode: "fast", onParseFail: "degrade" },
        density: "full",
      })) {
        streamEvents.push(ev);
      }
      await settle();

      const tokenUsages = streamEvents.filter(
        (e): e is Extract<AgentStreamEvent, { _tag: "TokenUsage" }> => e._tag === "TokenUsage",
      );
      const completed = streamEvents.find(
        (e): e is Extract<AgentStreamEvent, { _tag: "StreamCompleted" }> => e._tag === "StreamCompleted",
      );

      expect(completed).toBeDefined();
      expect(completed!.object).toEqual({ city: "Rome" });
      expect(completed!.objectError).toBeUndefined();

      // 1 main call + 2 extraction attempts (1 failed + 1 succeeded) = 3 TokenUsage events
      expect(tokenUsages.length).toBe(3);

      const expectedTokens = tokenUsages.reduce((sum, e) => sum + e.tokensTotal, 0);
      const expectedCost = tokenUsages.reduce((sum, e) => sum + (e.costUsd ?? 0), 0);

      expect(completed!.metadata.tokensUsed).toBe(expectedTokens);
      expect(completed!.metadata.cost).toBeCloseTo(expectedCost, 12);

      const taskId = String(completed!.taskId);
      const finalized = busEvents.filter(
        (e): e is Extract<AgentEvent, { _tag: "RunCostFinalized" }> =>
          e._tag === "RunCostFinalized" && e.taskId === taskId,
      );
      expect(finalized.length).toBe(1);
      expect(finalized[0]!.totalCostUsd).toBeCloseTo(expectedCost, 12);
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

describe("Issue #530 — strict cost ceiling accumulates Ollama user pricing", () => {
  it("accumulates user-priced Ollama calls against strict costLimit and halts before exceeding", async () => {
    // Ephemeral local Ollama stub so validateProviderConnection never touches localhost:11434 in CI.
    const stubServer = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") {
        res.end(JSON.stringify({ models: [{ name: "qwen3.5:2b" }] }));
        return;
      }
      if (req.url === "/api/show") {
        res.end(JSON.stringify({ template: "", capabilities: [] }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
    const stubBaseUrl = `http://127.0.0.1:${(stubServer.address() as AddressInfo).port}`;

    const pricing = { "qwen3.5:2b": { input: 5, output: 20 } } as const;
    // Call 1 reports 1,000 input + 1,225 output tokens => (1000*5 + 1225*20)/1e6 = $0.0295.
    // With costLimit: 0.03 and strict: true, remaining ($0.0005) cannot fit MIN_STRICT_OUTPUT_TOKENS (64 * $20/1M = $0.00128),
    // so call 2 is blocked by the strict ceiling (budget_exceeded).
    const base = TestLLMService([
      { toolCall: { name: "ping", args: {} } },
      { text: "FINAL ANSWER: second call should be blocked" },
    ]);
    const ollamaCallUsage = (): TokenUsage => ({
      inputTokens: 1000,
      outputTokens: 1225,
      totalTokens: 2225,
      ...costFields("ollama", "qwen3.5:2b", openAICompatBillableUsage({ prompt_tokens: 1000, completion_tokens: 1225 }), pricing),
    });
    const ollamaPriced = Layer.succeed(
      LLMService,
      LLMService.of({
        ...base,
        getModelConfig: () => Effect.succeed({ provider: "ollama", model: "qwen3.5:2b" }),
        complete: (req) =>
          base.complete(req).pipe(
            Effect.map((r) => ({
              ...r,
              usage: ollamaCallUsage(),
            })),
          ),
        stream: (req) =>
          base.stream(req).pipe(
            Effect.map((s) =>
              Stream.map(s, (ev: StreamEvent): StreamEvent =>
                ev.type === "usage"
                  ? {
                      ...ev,
                      usage: ollamaCallUsage(),
                    }
                  : ev,
              ),
            ),
          ),
      }),
    );

    let agent: Awaited<ReturnType<ReturnType<typeof ReactiveAgents.create>["build"]>> | undefined;
    try {
      agent = await ReactiveAgents.create()
        .withName("ollama-strict-ceiling-530")
        .withProvider("ollama", { baseUrl: stubBaseUrl })
        .withModel("qwen3.5:2b")
        .withModelPricing(pricing)
        .withBudget({ costLimit: 0.03, strict: true })
        .withTools({
          tools: [
            {
              definition: {
                name: "ping",
                description: "returns pong",
                parameters: [],
                riskLevel: "low",
                timeoutMs: 5000,
                requiresApproval: false,
                source: "function",
              },
              handler: () => Effect.succeed("pong"),
            },
          ],
        })
        .withReplayLLM(ollamaPriced)
        .withReasoning({ maxIterations: 3, defaultStrategy: "reactive" })
        .build();

      const busEvents: AgentEvent[] = [];
      await agent.subscribe((e) => {
        busEvents.push(e);
      });
      const streamEvents: AgentStreamEvent[] = [];
      for await (const ev of agent.runStream("call ping then answer", { density: "full" })) {
        streamEvents.push(ev);
      }
      await settle();

      const tokenUsages = streamEvents.filter(
        (e): e is Extract<AgentStreamEvent, { _tag: "TokenUsage" }> => e._tag === "TokenUsage",
      );
      const completed = streamEvents.find(
        (e): e is Extract<AgentStreamEvent, { _tag: "StreamCompleted" }> => e._tag === "StreamCompleted",
      );
      const budgetExhausted = busEvents.filter((e) => e._tag === "BudgetExhausted");

      // Call 1 booked $0.0295 with priceSource "user"; strict ceiling prevented call 2 from pushing past $0.03.
      expect(tokenUsages.length).toBe(1);
      expect(tokenUsages[0]!.priceSource).toBe("user");
      expect(tokenUsages[0]!.costUsd).toBeCloseTo(0.0295, 12);
      expect(completed).toBeDefined();
      expect(completed!.metadata.cost).toBeCloseTo(0.0295, 12);
      expect(budgetExhausted.length).toBeGreaterThanOrEqual(1);
    } finally {
      if (agent) await agent.dispose();
      stubServer.closeAllConnections?.();
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }
  }, 20000);
});
