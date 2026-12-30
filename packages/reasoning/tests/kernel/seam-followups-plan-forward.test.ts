// Run: bun test packages/reasoning/tests/kernel/seam-followups-plan-forward.test.ts --timeout 20000
//
// Follow-ups of the loop-resume and plan-unification work:
//   1. a loop stop (state.meta.loopStop) rides metadata.extensions.loopStop on every
//      kernel-backed terminal, so a non-durable or streamed run exposes the summary;
//   2. appendGuidanceText / contributeGuidance are on the public surface;
//   3. a supplied plan flows ReasoningService.execute -> registry -> strategy, and the
//      run's final plan returns in metadata.extensions.plan (core shape, final statuses);
//      adaptive routes a supplied plan to a strategy that adopts it;
//
// RED-ON-CUT: drop the loopStop line in kernelTerminalMetadata, the `corePlan`
// arm of joinedExtensions, the `plan` field on StrategyFn/execute, or the
// adaptive plan override.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import type { Plan as CorePlan } from "@reactive-agents/core";
import { LLMService, TestLLMService } from "@reactive-agents/llm-provider";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import * as surface from "../../src/index.js";
import { kernelTerminalMetadata } from "../../src/strategies/substrate/strategy-run.js";
import { buildLoopStopRecord } from "../../src/kernel/loop/loop-stop.js";
import { ReasoningService, ReasoningServiceLive } from "../../src/services/reasoning-service.js";
import { StrategyRegistryLive } from "../../src/services/strategy-registry.js";
import { executeAdaptive } from "../../src/strategies/adaptive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { KernelState } from "../../src/kernel/state/kernel-state.js";

// ── 1. loopStop on the terminal metadata ─────────────────────────────────────

describe("loopStop rides the kernel terminal metadata", () => {
  it("a loop-stopped state carries extensions.loopStop; a clean state carries none", () => {
    const stopped = makeKernelState({ status: "done" } as never);
    const record = buildLoopStopRecord(stopped, { reason: "loop_graceful" });
    const withStop = { ...stopped, meta: { ...stopped.meta, loopStop: record } } as KernelState;
    const meta = kernelTerminalMetadata(withStop, []);
    expect((meta.extensions as Record<string, unknown>).loopStop).toEqual(record);
    const clean = kernelTerminalMetadata(stopped, []);
    expect("loopStop" in (clean.extensions as Record<string, unknown>)).toBe(false);
  });
});

// ── 2. public surface ────────────────────────────────────────────────────────

describe("guidance writers are public", () => {
  it("appendGuidanceText and contributeGuidance are exported and append/merge", () => {
    const once = surface.appendGuidanceText(undefined, "icsGuidance", "a");
    expect(surface.appendGuidanceText(once, "icsGuidance", "b").icsGuidance).toBe("a\nb");
    expect(surface.contributeGuidance(once, [{ kind: "icsGuidance", text: "z" }]).icsGuidance).toBe("z");
  });
});

// ── 3. a supplied plan flows through the service and comes back ──────────────

const tool = (name: string) => ({
  name,
  description: `${name} tool`,
  parameters: [{ name: "query", type: "string", description: "input", required: false }],
});

const supplied: CorePlan = {
  id: "user-plan",
  goal: "Find AI news then summarize it",
  createdAt: 1,
  source: "user-edited",
  steps: [
    { id: "search", title: "search", tool: "web-search", args: { query: "ai news" }, status: "pending" },
    { id: "fetch", title: "fetch", tool: "web-fetch", dependsOn: ["search"], status: "pending" },
  ],
};

const harnessLayers = () => {
  const toolLayer = mockToolServiceLayer({
    execute: (req: { toolName: string }) => Effect.succeed({ success: true, result: `r-${req.toolName}` }),
    getTool: (name: string) => Effect.succeed(tool(name)),
    register: () => Effect.void,
    listTools: () => Effect.succeed([]),
    deregister: () => Effect.void,
  });
  const counts = { structured: 0 };
  const inner = TestLLMService([{ text: "Final summary." }]);
  const llm = Layer.succeed(LLMService, LLMService.of({
    ...inner,
    completeStructured: (req) => { counts.structured += 1; return inner.completeStructured(req); },
  }));
  return { counts, layer: Layer.mergeAll(toolLayer, llm) };
};

describe("supplied plan: ReasoningService.execute -> strategy -> metadata.extensions.plan", () => {
  it("blueprint adopts the plan (no planner call) and returns it in core shape, steps done, source kept", async () => {
    const { counts, layer } = harnessLayers();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reasoning = yield* ReasoningService;
        return yield* reasoning.execute({
          taskDescription: "Find AI news then summarize it",
          taskType: "research",
          memoryContext: "",
          availableTools: ["web-search", "web-fetch"],
          availableToolSchemas: [tool("web-search"), tool("web-fetch")],
          strategy: "blueprint",
          plan: supplied,
          taskId: "plan-forward-bp",
        });
      }).pipe(
        Effect.provide(Layer.provideMerge(ReasoningServiceLive(defaultReasoningConfig), Layer.mergeAll(layer, StrategyRegistryLive, EventBusLive))),
      ),
    );
    expect(counts.structured).toBe(0);
    const plan = (result.metadata.extensions as Record<string, unknown> | undefined)?.plan as CorePlan | undefined;
    expect(plan?.id).toBe("user-plan");
    expect(plan?.source).toBe("user-edited");
    expect(plan?.steps.map((s) => [s.id, s.status, s.tool])).toEqual([["search", "done", "web-search"], ["fetch", "done", "web-fetch"]]);
    expect(plan?.steps[1]?.dependsOn).toEqual(["search"]);
  });

  it("adaptive routes a supplied plan to a plan-adopting strategy and forwards it", async () => {
    const { layer } = harnessLayers();
    const result = await Effect.runPromise(
      provideTestEnvelope(
        executeAdaptive({
          taskDescription: "Find AI news then summarize it",
          taskType: "research",
          memoryContext: "",
          availableTools: ["web-search", "web-fetch"],
          availableToolSchemas: [tool("web-search"), tool("web-fetch")],
          config: defaultReasoningConfig,
          plan: supplied,
          taskId: "plan-forward-adaptive",
        }).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
      ),
    );
    // (Adaptive's own strategy classifier may call the model; the plan id proves the supplied plan ran.)
    const plan = (result.metadata.extensions as Record<string, unknown> | undefined)?.plan as CorePlan | undefined;
    expect(plan?.id).toBe("user-plan");
  });
});
