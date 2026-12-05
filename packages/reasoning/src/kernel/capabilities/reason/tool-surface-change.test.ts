// Run: bun test packages/reasoning/src/kernel/capabilities/reason/tool-surface-change.test.ts --timeout 15000
//
// seam: tool-surface-change.ts — trace fields for why the wire tools array
// changed, and the tool index text recorded outside the system-prompt cap.
// Plus the observable-llm hop: the fields reach LLMExchangeEmitted.

import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { LLMService, type CompletionRequest, type CompletionResponse, type StreamEvent } from "@reactive-agents/llm-provider";
import { currentDiscoveredToolsStore } from "@reactive-agents/tools";
import { makeObservableLLM } from "../../observable-llm.js";
import { capToolIndex, classifyToolSurfaceChange, TOOL_INDEX_TRACE_MAX, toolTraceFields } from "./tool-surface-change.js";
import type { ToolProvenance } from "./wire-facts.js";

const prov = (entries: Record<string, ToolProvenance>) => new Map(Object.entries(entries));

describe("classifyToolSurfaceChange", () => {
  it("unchanged surface and first call yield nothing", () => {
    const base = { provenance: prov({}), discovered: [], previousMcp: undefined };
    expect(classifyToolSurfaceChange({ ...base, previous: ["a", "b"], current: ["a", "b"] })).toBeUndefined();
    expect(classifyToolSurfaceChange({ ...base, previous: undefined, current: ["a"] })).toBeUndefined();
  });

  it("an added discovered tool is trigger discover-tools", () => {
    const change = classifyToolSurfaceChange({
      previous: ["a"], current: ["a", "web-search"], provenance: prov({ "web-search": "builtin" }),
      discovered: ["web-search"], previousMcp: undefined,
    });
    expect(change).toEqual({ trigger: "discover-tools", added: ["web-search"] });
  });

  it("added MCP tools are mcp-load; removed MCP tools are mcp-drop; the rest unknown", () => {
    expect(classifyToolSurfaceChange({
      previous: ["a"], current: ["a", "srv_t"], provenance: prov({ srv_t: "mcp" }), discovered: [], previousMcp: [],
    })?.trigger).toBe("mcp-load");
    expect(classifyToolSurfaceChange({
      previous: ["a", "srv_t"], current: ["a"], provenance: prov({}), discovered: [], previousMcp: ["srv_t"],
    })).toEqual({ trigger: "mcp-drop", removed: ["srv_t"] });
    expect(classifyToolSurfaceChange({
      previous: ["a", "b"], current: ["a"], provenance: prov({}), discovered: [], previousMcp: [],
    })?.trigger).toBe("unknown");
  });
});

describe("capToolIndex", () => {
  it("keeps text past the 4000-char system-prompt cap, cuts at its own cap, drops empty", () => {
    const long = "x".repeat(10_000);
    expect(capToolIndex(long)).toBe(long);
    expect(capToolIndex("y".repeat(TOOL_INDEX_TRACE_MAX + 5))?.length).toBe(TOOL_INDEX_TRACE_MAX);
    expect(capToolIndex("")).toBeUndefined();
    expect(capToolIndex(undefined)).toBeUndefined();
  });
});

describe("toolTraceFields reads the run's discovered store", () => {
  it("discover-tools load gives trigger discover-tools with the added name", async () => {
    const fields = await Effect.runPromise(
      Effect.gen(function* () {
        const ref = yield* currentDiscoveredToolsStore;
        yield* Ref.update(ref, (s) => new Set([...s, "web-search"]));
        return yield* toolTraceFields({
          previous: ["a"], current: ["a", "web-search"], provenance: prov({}), previousMcp: undefined, toolIndexText: "idx",
        });
      }),
    );
    expect(fields.toolSurfaceChange).toEqual({ trigger: "discover-tools", added: ["web-search"] });
    expect(fields.toolIndex).toBe("idx");
  });

  it("unchanged surface carries no toolSurfaceChange", async () => {
    const fields = await Effect.runPromise(
      toolTraceFields({ previous: ["a"], current: ["a"], provenance: prov({}), previousMcp: undefined, toolIndexText: undefined }),
    );
    expect(fields).toEqual({});
  });
});

describe("observable-llm carries the fields onto LLMExchangeEmitted", () => {
  const events: readonly StreamEvent[] = [
    { type: "text_delta", text: "hi" },
    { type: "content_complete", content: "hi" },
    { type: "usage", usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3, estimatedCost: 0 } },
  ];
  const inner = Layer.succeed(LLMService, {
    complete: () => Effect.succeed({ content: "ok", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 }, model: "m" } as CompletionResponse),
    stream: () => Effect.succeed(Stream.fromIterable(events)),
    completeStructured: () => Effect.succeed({ ok: true }),
    embed: () => Effect.succeed([]),
    countTokens: () => Effect.succeed(0),
    getModelConfig: () => Effect.succeed({}),
    getStructuredOutputCapabilities: () => Effect.succeed({}),
    capabilities: () => Effect.succeed({}),
  } as unknown as LLMService["Type"]);

  const capture = (request: CompletionRequest) =>
    Effect.gen(function* () {
      const sink = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.on("LLMExchangeEmitted", (ev) => Ref.update(sink, (xs) => [...xs, ev]));
      const llm = yield* LLMService;
      yield* Stream.runCollect(yield* llm.stream(request));
      return yield* Ref.get(sink);
    }).pipe(Effect.provide(Layer.merge(makeObservableLLM().pipe(Layer.provide(inner)), EventBusLive)));

  it("a toolIndex over 4000 chars is not cut; toolSurfaceChange rides; absent stays absent", async () => {
    const toolIndex = "t".repeat(9000);
    const [withFields] = await Effect.runPromise(
      capture({
        messages: [{ role: "user", content: "go" }],
        systemPrompt: "s".repeat(9000),
        traceContext: {
          taskId: "r", iteration: 1, toolIndex,
          toolSurfaceChange: { trigger: "discover-tools", added: ["web-search"] },
        },
      }),
    );
    const ev = withFields as Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
    expect(ev.toolIndex).toBe(toolIndex);
    expect(ev.systemPromptTruncated).toBe(true);
    expect(ev.toolSurfaceChange).toEqual({ trigger: "discover-tools", added: ["web-search"] });

    const [bare] = await Effect.runPromise(capture({ messages: [{ role: "user", content: "go" }], traceContext: { taskId: "r", iteration: 2 } }));
    const bareEv = bare as Extract<AgentEvent, { _tag: "LLMExchangeEmitted" }>;
    expect("toolSurfaceChange" in bareEv).toBe(false);
    expect("toolIndex" in bareEv).toBe(false);
  }, 15000);
});
