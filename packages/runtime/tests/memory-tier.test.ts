import { describe, test, expect } from "bun:test";
import { Effect } from "effect";
import type { CompletionRequest } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src";
import { bridgeMemoryLLM, MEMORY_UTILITY_MAX_TOKENS } from "../src/runtime-memory-layer.js";

describe("Memory tier naming", () => {
  test("withMemory() with no args defaults to standard tier", async () => {
    const agent = await ReactiveAgents.create()
      .withProvider("test")
      .withMemory()
      .build();
    expect(agent).toBeDefined();
    await agent.dispose();
  });

  test("withMemory({ tier: 'standard' }) works", async () => {
    const agent = await ReactiveAgents.create()
      .withProvider("test")
      .withMemory({ tier: "standard" })
      .build();
    expect(agent).toBeDefined();
    await agent.dispose();
  });

  test("withMemory('1') emits deprecation warning", async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: string) => { if (typeof msg === "string") warnings.push(msg); };

    const agent = await ReactiveAgents.create()
      .withProvider("test")
      .withMemory("1")
      .build();

    console.warn = origWarn;
    await agent.dispose();
    expect(warnings.some((w) => w.includes("deprecated"))).toBe(true);
  });

  test("withMemory('2') emits deprecation warning mentioning enhanced", async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: string) => { if (typeof msg === "string") warnings.push(msg); };

    const agent = await ReactiveAgents.create()
      .withProvider("test")
      .withMemory("2")
      .build();

    console.warn = origWarn;
    await agent.dispose();
    expect(warnings.some((w) => w.includes("deprecated") && w.includes("enhanced"))).toBe(true);
  });

  test("Fix 5: bridgeMemoryLLM forwards purpose:'extract', thinking:false, and clamps maxTokens <= 512", async () => {
    const captured: CompletionRequest[] = [];
    const fakeLlm: Parameters<typeof bridgeMemoryLLM>[0] = {
      complete: (req: CompletionRequest) => {
        captured.push(req);
        return Effect.succeed({
          content: "ok",
          stopReason: "end_turn" as const,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 },
          model: "test",
        });
      },
      embed: () => Effect.succeed([]),
    };

    const bridged = bridgeMemoryLLM(fakeLlm);
    await Effect.runPromise(
      bridged.complete({
        messages: [{ role: "user", content: "extract facts" }],
        maxTokens: 4096,
      }),
    );
    await Effect.runPromise(
      bridged.complete({
        messages: [{ role: "user", content: "classify importance" }],
        purpose: "classify",
        thinking: false,
      }),
    );

    expect(captured).toHaveLength(2);
    expect(captured[0]?.purpose).toBe("extract");
    expect(captured[0]?.thinking).toBe(false);
    expect(captured[0]?.maxTokens).toBe(MEMORY_UTILITY_MAX_TOKENS);
    expect(captured[1]?.purpose).toBe("classify");
    expect(captured[1]?.thinking).toBe(false);
    expect(captured[1]?.maxTokens).toBe(MEMORY_UTILITY_MAX_TOKENS);
  });
});
