// Run: bun test packages/reasoning/tests/kernel/meta-tool-config-wiring.test.ts --timeout 15000
//
// findConfig / pulseConfig reach the kernel's meta-tool wiring and change what
// the model gets. Before this, the kernel registered find with `config: {}` and
// the pulse handler ignored any config, so builder values were silently dropped.
import { Effect, Layer } from "effect";
import { describe, it, expect } from "bun:test";
import { resolveExecutableToolCapabilities } from "../../src/kernel/capabilities/act/tool-capabilities.js";
import { metaToolRegistry } from "../../src/kernel/capabilities/act/meta-tool-handlers.js";
import { applyPulseConfig } from "../../src/kernel/capabilities/act/pulse-config.js";
import type { KernelMetaToolsConfig } from "../../src/types/kernel-meta-tools.js";
import {
  ToolService,
  ToolServiceLive,
  createDocumentStore,
  makeRagIngestHandler,
  makeInMemoryStoreCallback,
} from "@reactive-agents/tools";
import { documentStoreSlot } from "@reactive-agents/tools/internal/run-slots";
import { LLMService } from "@reactive-agents/llm-provider";
import { EventBus, rootContext } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";

const mockLLMLayer = Layer.succeed(LLMService, {
  complete: () => Effect.succeed({ content: "", usage: { promptTokens: 0, completionTokens: 0 }, model: "test" } as never),
  stream: () => Effect.succeed({ content: "", usage: { promptTokens: 0, completionTokens: 0 }, model: "test" } as never),
  embed: () => Effect.succeed({ embeddings: [[0]], model: "test", usage: { promptTokens: 0 } } as never),
} as never);
const mockEventBusLayer = Layer.succeed(EventBus, {
  publish: () => Effect.void,
  subscribe: () => Effect.succeed({ unsubscribe: Effect.void }),
} as never);
const depsLayer = Layer.merge(mockLLMLayer, mockEventBusLayer);
const fullLayer = Layer.mergeAll(Layer.provide(ToolServiceLive, depsLayer), depsLayer);

const findHits = async (metaTools: KernelMetaToolsConfig): Promise<number> => {
  const store = createDocumentStore();
  await Effect.runPromise(
    makeRagIngestHandler(makeInMemoryStoreCallback(store))({
      content: "The pangolin ledger records quarterly cobalt shipments.",
      source: "notes.md",
    }),
  );
  const program = Effect.gen(function* () {
    yield* resolveExecutableToolCapabilities({ availableToolSchemas: [], metaTools });
    const toolService = yield* ToolService;
    const result = yield* toolService.execute({
      toolName: "find",
      arguments: { query: "pangolin ledger cobalt", scope: "documents" },
      agentId: "test-agent",
      sessionId: "test-session",
    });
    return (result.result as { results?: unknown[] }).results ?? [];
  });
  const results = await Effect.runPromise(
    program.pipe(
      withRunScope(rootContext("find-config", "test-agent"), bindRun(documentStoreSlot, store)),
      Effect.provide(fullLayer),
    ),
  );
  return results.length;
};

describe("findConfig reaches the kernel's find handler", () => {
  it("default config finds the document", async () => {
    expect(await findHits({ find: true })).toBeGreaterThan(0);
  }, 15000);

  it("minRagScore above any score drops every hit", async () => {
    expect(await findHits({ find: true, findConfig: { minRagScore: 5 } })).toBe(0);
  }, 15000);
});

const pulseContent = async (metaTools: KernelMetaToolsConfig | undefined): Promise<Record<string, unknown>> => {
  const handler = metaToolRegistry.get("pulse");
  if (!handler) throw new Error("pulse handler missing");
  const state = {
    meta: {},
    controllerDecisionLog: ["d1"],
    iteration: 1,
    tokens: 10,
  };
  const context = {
    input: { task: "t", metaTools, allToolSchemas: [], requiredTools: [] },
    profile: { maxTokens: 8000 },
  };
  const result = await Effect.runPromise(
    handler(
      { id: "c1", name: "pulse", arguments: {} } as never,
      state as never,
      context as never,
      [],
      new Set<string>(),
    ),
  );
  return JSON.parse(result.content) as Record<string, unknown>;
};

describe("pulseConfig shapes the kernel's pulse response", () => {
  it("default keeps behavior and controller sections", async () => {
    const out = await pulseContent(undefined);
    expect(out).toHaveProperty("behavior");
    expect(out).toHaveProperty("controller");
  }, 15000);

  it("includeBehavior:false drops behavior only", async () => {
    const out = await pulseContent({ pulse: true, pulseConfig: { includeBehavior: false } });
    expect(out).not.toHaveProperty("behavior");
    expect(out).toHaveProperty("controller");
  }, 15000);

  it("includeControllerDecisions:false drops controller only", async () => {
    const out = await pulseContent({ pulse: true, pulseConfig: { includeControllerDecisions: false } });
    expect(out).not.toHaveProperty("controller");
    expect(out).toHaveProperty("behavior");
  }, 15000);

  it("applyPulseConfig is identity when unset", () => {
    const r = { behavior: 1, controller: 2 };
    expect(applyPulseConfig(r, undefined)).toBe(r);
  }, 15000);
});
