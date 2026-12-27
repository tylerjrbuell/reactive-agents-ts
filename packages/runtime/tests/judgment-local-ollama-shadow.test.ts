// Run: bun run repo test packages/runtime/tests/judgment-local-ollama-shadow.test.ts
//
// GH #613: Shadow judgments on a local Ollama judge backend must be disabled
// by default so fire-and-forget shadow asks do not trigger concurrent model
// loads that contend with the main model on the local GPU. Explicit asks
// (`priority: "explicit"` / unset) still run; shadow can be opted back in via
// `ollama.allowShadow: true`, a remote Ollama URL, or explicit auto-shadow.
import { describe, expect, it } from "bun:test";
import { Effect, Either, Layer } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { JudgmentService } from "@reactive-agents/judgment";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { buildJudgmentLayer, isLocalOllamaUrl } from "../src/judgment-layer.js";

const QUESTIONS = { q: { type: "noul" as const } };

const deps = {
  llmLayer: TestLLMServiceLayer([]),
  eventBusLayer: EventBusLive,
};

describe("GH #613: local Ollama shadow judgment contention guard", () => {
  it("identifies local vs remote Ollama URLs", () => {
    expect(isLocalOllamaUrl(undefined)).toBe(true);
    expect(isLocalOllamaUrl("http://localhost:11434")).toBe(true);
    expect(isLocalOllamaUrl("http://127.0.0.1:11434")).toBe(true);
    expect(isLocalOllamaUrl("http://[::1]:11434")).toBe(true);
    expect(isLocalOllamaUrl("http://0.0.0.0:11434")).toBe(true);
    expect(isLocalOllamaUrl("http://gpu-box.internal:11434")).toBe(false);
    expect(isLocalOllamaUrl("https://ollama.example.com")).toBe(false);
  });

  it("drops priority: shadow asks on local Ollama without hitting the network", async () => {
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async () => {
        fetchCalls++;
        return new Response(JSON.stringify({ response: '{"q":{"kind":"noul","probability":0.5}}' }), { status: 200 });
      },
      { preconnect: origFetch.preconnect },
    );

    try {
      const layer = buildJudgmentLayer(
        { backend: "ollama", baseUrl: "http://127.0.0.1:11434", model: "nimble" },
        deps,
      );
      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* JudgmentService;
          const res = yield* svc
            .ask({ state: "test", questions: QUESTIONS, priority: "shadow" })
            .pipe(Effect.either);
          return res;
        }).pipe(Effect.provide(layer)),
      );
      expect(Either.isLeft(out) && out.left._tag).toBe("JudgmentShadowDropped");
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("allows priority: shadow asks on local Ollama when ollama.allowShadow is true", async () => {
    let fetchCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async () => {
        fetchCalls++;
        return new Response(
          JSON.stringify({
            message: { content: JSON.stringify({ q: { probability: 0.7 } }) },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      { preconnect: origFetch.preconnect },
    );

    try {
      const layer = buildJudgmentLayer(
        {
          backend: "ollama",
          baseUrl: "http://127.0.0.1:11434",
          model: "nimble",
          ollama: { allowShadow: true },
        },
        deps,
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* JudgmentService;
          yield* svc
            .ask({ state: "test", questions: QUESTIONS, priority: "shadow" })
            .pipe(Effect.either);
        }).pipe(Effect.provide(layer)),
      );
      expect(fetchCalls).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
