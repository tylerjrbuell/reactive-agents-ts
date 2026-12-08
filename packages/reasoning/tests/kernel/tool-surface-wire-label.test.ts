// Run: bun test packages/reasoning/tests/kernel/tool-surface-wire-label.test.ts --timeout 20000
//
// The `tool-surface-resolved` trace must match the native tool list the model
// receives. On native FC think.ts strips harness-scope tools (final-answer,
// discover-tools, recall...) from the wire: control rides the response shape.
// Before the fix the event still listed final-answer as visible with reason
// "meta-floor" (4,117 times in one trace census), so surface analysis read a
// tool the model never saw. The strip and the label now share one predicate
// (`isHarnessScopedTool`).
//
// RED-ON-CUT: make the event ignore the strip (visible = promptSchemas names,
// reasons unamended) -> the first cell fails.
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { NativeFCDriver, TextParseDriver } from "@reactive-agents/tools";
import { LLMService } from "@reactive-agents/llm-provider";
import type { CompletionRequest, CompletionResponse, StreamEvent, StructuredCompletionRequest } from "@reactive-agents/llm-provider";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { noopHooks, type KernelContext, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";
import { isHarnessScopedTool } from "../../src/kernel/capabilities/reason/tool-surface.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

const DOMAIN: ToolSchema = {
  name: "file-read",
  description: "Read a file",
  parameters: [{ name: "path", type: "string", description: "path", required: true }],
};

const CANNED: readonly StreamEvent[] = [
  { type: "text_delta", text: "ok" },
  { type: "content_complete", content: "ok" },
  { type: "usage", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 } },
];

async function turn(native: boolean) {
  const captured: CompletionRequest[] = [];
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      complete: () => Effect.succeed<CompletionResponse>({ content: "", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0 }, model: "test" }),
      stream: (request: CompletionRequest) => {
        captured.push(request);
        return Effect.succeed(Stream.fromIterable(CANNED));
      },
      completeStructured: <A>(_r: StructuredCompletionRequest<A>) => Effect.die("unused"),
      embed: (texts: readonly string[]) => Effect.succeed(texts.map(() => new Array<number>(8).fill(0))),
      countTokens: (messages: readonly unknown[]) => Effect.succeed(messages.length),
      getModelConfig: () => Effect.succeed({ provider: "ollama", model: "qwen3:4b" }),
      getStructuredOutputCapabilities: () => Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
    }),
  );
  const state: KernelState = {
    taskId: "wire-label", strategy: "reactive", kernelType: "react", steps: [], toolsUsed: new Set<string>(),
    scratchpad: new Map<string, string>(), iteration: 0, tokens: 0, cost: 0, status: "thinking", output: null,
    error: null, llmCalls: 0, meta: { maxIterations: 10 }, controllerDecisionLog: [], messages: [],
  };
  const context: KernelContext = {
    input: {
      task: "read the file",
      availableToolSchemas: [DOMAIN],
      // stable list: final-answer is offered from turn 1, so it is in the resolved surface.
      harness: resolveHarnessConfig({ stableToolList: true }),
      providerName: "ollama",
      modelId: "qwen3:4b",
    },
    profile: { ...CONTEXT_PROFILES.local, maxTokens: 32_768 },
    compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
    toolService: { _tag: "None" },
    hooks: noopHooks,
    toolCallingDriver: native ? new NativeFCDriver() : new TextParseDriver(),
  };
  const events = await Effect.runPromise(
    Effect.gen(function* () {
      const seen = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.subscribe((ev) => Ref.update(seen, (xs) => [...xs, ev]));
      yield* handleThinking(state, context);
      return yield* Ref.get(seen);
    }).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
  );
  const request = captured[0];
  if (request === undefined) throw new Error("no wire request captured");
  const resolved = events.flatMap((e) => (e._tag === "ToolSurfaceResolvedEmitted" ? [e] : []));
  expect(resolved).toHaveLength(1);
  return { wire: (request.tools ?? []).map((t) => t.name), resolved: resolved[0]! };
}

describe("tool-surface-resolved matches the native tool list", () => {
  it("native FC: final-answer is off the wire, so it is not visible or callable and its reason says so", async () => {
    const { wire, resolved } = await turn(true);
    expect(wire).toEqual(["file-read"]);
    expect(resolved.visible).toEqual(["file-read"]);
    expect(resolved.callable).toEqual(["file-read"]);
    const reason = resolved.reasons.find((r) => r.tool === "final-answer")?.reason ?? "";
    expect(reason).not.toContain("meta-floor");
    expect(reason).toStartWith("hidden:");
  });

  it("text-parse: final-answer stays listed, so it stays visible with its floor reason", async () => {
    const { resolved } = await turn(false);
    expect(resolved.visible).toContain("final-answer");
    expect(resolved.reasons.find((r) => r.tool === "final-answer")?.reason).toBe("visible: meta-floor");
  });

  it("one predicate: harness scope, or a META_TOOLS name with no domain scope", () => {
    expect(isHarnessScopedTool({ ...DOMAIN, name: "final-answer" })).toBe(true);
    expect(isHarnessScopedTool({ ...DOMAIN, scope: "harness" })).toBe(true);
    expect(isHarnessScopedTool({ ...DOMAIN, name: "final-answer", scope: "domain" })).toBe(false);
    expect(isHarnessScopedTool(DOMAIN)).toBe(false);
  });
});
