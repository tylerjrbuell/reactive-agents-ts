/**
 * Seam pin for `trace-context.ts`: `CompletionRequest.traceContext` accepts the
 * core context-attribution fields (callId, contextWindow, toolSchemas,
 * context). Lives under `src/` so `typecheck` compiles it: dropping a field
 * from `LLMTraceContext` turns this file into a type error (red on cut), and
 * the runtime asserts keep the shape honest under `bun test`.
 */
import { describe, expect, it } from "bun:test";
import type { ContextAttribution, ContextWindowSize, ToolSchemaManifest } from "@reactive-agents/core";
import type { CompletionRequest, LLMTraceContext } from "./index.js";

const contextWindow: ContextWindowSize = { tokens: 32_768, source: "provider" };
const toolSchemas: ToolSchemaManifest = {
  hash: "h1",
  tools: [{ name: "web-search", wireChars: 412, tokens: 103, tokenSource: "estimate" }],
  bodies: [{ name: "web-search", schema: { type: "object" } }],
};
const context: ContextAttribution = {
  sections: [{ section: "persona", chars: 120, tokens: 30, tokenSource: "estimate" }],
  changes: [{ change: "compacted", section: "tool-results", ref: "r1", tool: "web-search" }],
};

describe("trace-context seam", () => {
  it("CompletionRequest.traceContext carries every context-attribution field", () => {
    const traceContext: LLMTraceContext = {
      taskId: "task-1",
      iteration: 3,
      callId: "call-1",
      contextWindow,
      toolSchemas,
      context,
    };
    const request: CompletionRequest = {
      messages: [{ role: "user", content: "hi" }],
      traceContext,
    };
    expect(request.traceContext?.callId).toBe("call-1");
    expect(request.traceContext?.contextWindow).toEqual(contextWindow);
    expect(request.traceContext?.toolSchemas).toEqual(toolSchemas);
    expect(request.traceContext?.context).toEqual(context);
  });

  it("traceContext carries toolIndex and toolSurfaceChange", () => {
    const traceContext: LLMTraceContext = {
      toolIndex: "web-search: find pages",
      toolSurfaceChange: { trigger: "discover-tools", added: ["web-search"], removed: [] },
    };
    const request: CompletionRequest = {
      messages: [{ role: "user", content: "hi" }],
      traceContext,
    };
    expect(request.traceContext?.toolIndex).toBe("web-search: find pages");
    expect(request.traceContext?.toolSurfaceChange?.trigger).toBe("discover-tools");
  });

  it("every field stays optional so existing callers compile unchanged", () => {
    const legacy: CompletionRequest = {
      messages: [{ role: "user", content: "hi" }],
      traceContext: { taskId: "task-1", iteration: 0 },
    };
    const empty: LLMTraceContext = {};
    expect(legacy.traceContext?.callId).toBeUndefined();
    expect(empty).toEqual({});
  });
});
