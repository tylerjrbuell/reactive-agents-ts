// Run: bun test packages/reasoning/tests/kernel/llm-exchange-provider-timings.test.ts --timeout 20000
//
// Provider timings on the model-call trace record (2026-12-02). A provider
// that measures where a call's wall time went (`ProviderTimings`: Ollama's
// load / prefill / decode split) reports it on `CompletionResponse.timings`
// and on the stream's `usage` event. The observable LLM chokepoint carries it
// onto `LLMExchangeEmitted.response.timings`, and the trace's `llm-exchange`
// record keeps it, so a wall-time floor splits into load, prefill and decode.
// A provider that reports none leaves the field absent (unknown, never 0).

import { describe, expect, it } from "bun:test";
import { Context, Effect, Layer, Ref, Stream } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import {
  LLMService,
  TestLLMServiceLayer,
  type CompletionRequest,
  type ProviderTimings,
  type StreamEvent,
} from "@reactive-agents/llm-provider";
import { toTraceEvent } from "@reactive-agents/trace";
import { makeObservableLLM } from "../../src/kernel/observable-llm.js";

const request: CompletionRequest = { messages: [{ role: "user", content: "hi" }] };
const usage = { inputTokens: 10, outputTokens: 20, totalTokens: 30, estimatedCost: 0 };
const timings: ProviderTimings = { loadMs: 1200, prefillMs: 340, decodeMs: 910, totalMs: 2475 };

/** Provider double: `reported` timings (or none) on both the complete() response and the stream's usage event. */
const provider = (reported: ProviderTimings | undefined) =>
  Layer.effect(
    LLMService,
    Effect.gen(function* () {
      const base = yield* LLMService;
      return {
        ...base,
        complete: () =>
          Effect.succeed({ content: "ok", stopReason: "end_turn" as const, usage, model: "stub", ...(reported ? { timings: reported } : {}) }),
        stream: () =>
          Effect.succeed(
            Stream.make<StreamEvent[]>(
              { type: "text_delta", text: "ok" },
              { type: "content_complete", content: "ok" },
              { type: "usage", usage, ...(reported ? { timings: reported } : {}) },
            ),
          ),
      } as Context.Tag.Service<LLMService>;
    }),
  ).pipe(Layer.provide(TestLLMServiceLayer([{ text: "unused" }])));

const exchanges = (call: "complete" | "stream", reported: ProviderTimings | undefined) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sink = yield* Ref.make<readonly AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.on("LLMExchangeEmitted", (ev) => Ref.update(sink, (xs) => [...xs, ev]));
      const llm = yield* LLMService;
      if (call === "complete") yield* llm.complete(request);
      else yield* Stream.runCollect(yield* llm.stream(request));
      return yield* Ref.get(sink);
    }).pipe(Effect.provide(Layer.merge(makeObservableLLM().pipe(Layer.provide(provider(reported))), EventBusLive))),
  );

/** `response.timings` of the trace record each exchange normalizes to. */
const recordedTimings = (raw: readonly AgentEvent[]): unknown[] =>
  raw.flatMap((e, i) => {
    const t = toTraceEvent(e, i);
    return t?.kind === "llm-exchange" ? [Reflect.get(t.response, "timings")] : [];
  });

describe("llm-exchange carries the provider's timings", () => {
  for (const call of ["stream", "complete"] as const) {
    it(`${call}(): reported timings ride the exchange onto the trace record`, async () => {
      const raw = await exchanges(call, timings);
      expect(raw).toHaveLength(1);
      expect(recordedTimings(raw)).toEqual([timings]);
    });

    it(`${call}(): no reported timings leaves the field absent`, async () => {
      const raw = await exchanges(call, undefined);
      expect(raw).toHaveLength(1);
      const ex = raw[0]!;
      expect(ex._tag === "LLMExchangeEmitted" && "timings" in ex.response).toBe(false);
    });
  }
});
