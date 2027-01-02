// Run: bun test packages/reasoning/tests/kernel/recall-full-read.test.ts --timeout 20000
//
// R1 (owner trace 01M7SZPWPNY8, gemini-flash, umami task): a large result was
// compacted to `_tool_result_1`; the model called `recall(_tool_result_1,
// full: true)` and the recall OUTPUT went through the ordinary per-result
// sizing, so it came back as a preview and was re-stored as `_tool_result_3`.
// The data never returned. A recall read is never turned into a notice, and the
// one limit for every other result follows the window (`toolResultBudget`).
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { EventBusLive, rootContext } from "@reactive-agents/core";
import { withRunScope } from "@reactive-agents/core/internal/run-scope";
import { makeRecallHandler, ToolService, createToolsLayer } from "@reactive-agents/tools";
import { resolveExecutableToolCapabilities } from "../../src/kernel/capabilities/act/tool-capabilities.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { toolResultBudget } from "../../src/assembly/capability.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";
import type { KernelInput, KernelRunOptions } from "../../src/kernel/state/kernel-state.js";

const SCHEMAS = [
  {
    name: "get_metrics",
    description: "fetch a metrics ranking",
    parameters: [{ name: "type", type: "string", required: true }],
  },
  {
    name: "recall",
    description: "read a stored key",
    parameters: [
      { name: "key", type: "string", required: true },
      { name: "full", type: "boolean", required: false },
    ],
  },
];

/** A JSON ranking large enough to overflow the frontier inline cap (>20K chars). */
const ranking = (type: string): string =>
  JSON.stringify(
    { type, data: Array.from({ length: 500 }, (_, i) => ({ x: `/page-${type}-${i}`, y: 1000 - i })) },
    null,
    2,
  );

const toolLayer = mockToolServiceLayer({
  execute: (req) => {
    const r = req as { toolName: string; arguments?: Record<string, unknown> };
    if (r.toolName === "recall") {
      return makeRecallHandler()(r.arguments ?? {}).pipe(
        Effect.map((result) => ({ success: true, result })),
        Effect.orDie,
      );
    }
    return Effect.succeed({ success: true, result: ranking(String(r.arguments?.type ?? "path")) });
  },
  getTool: (name: string) =>
    Effect.succeed({ name, description: "test", parameters: [{ name: "type", type: "string", required: true }] }),
});

const input: KernelInput = {
  task: "Rank the pages by views and report the last-ranked page.",
  availableToolSchemas: SCHEMAS,
  metaTools: { recall: true },
  contextProfile: { tier: "frontier" },
  resultCompression: { budget: 20_000 },
  // In the owner trace the compaction stub surfaced the recall keys; no
  // compaction runs in this short script, so offer recall outright.
  calibration: { observationHandling: "uses-recall" },
} as KernelInput;

const opts: KernelRunOptions = {
  maxIterations: 6,
  strategy: "reactive",
  kernelType: "react",
  taskId: "recall-full-read",
  modelId: "gemini-flash-latest",
};

describe("R1 — a recall read returns stored evidence in full", () => {
  it("toolResultBudget: a quarter of the window, at least 24,000 chars from 32K up, unless the user set one", () => {
    expect([2048, 8192, 16_384].map((w) => toolResultBudget(w))).toEqual([2048, 8192, 16_384]);
    for (const window of [32_768, 128_000, 1_000_000]) {
      expect(toolResultBudget(window)).toBeGreaterThanOrEqual(24_000);
      expect(toolResultBudget(window)).toBeLessThanOrEqual(32_000);
    }
    expect(toolResultBudget(undefined)).toBe(toolResultBudget(32_768));
    const harness = resolveHarnessConfig({ toolResultBudgetChars: 700 });
    expect(toolResultBudget(128_000, undefined, harness)).toBe(700);
    expect(toolResultBudget(128_000, 600, harness)).toBe(600);
  });

  it("compacted result → recall(full: true) puts the complete content in the model's thread", async () => {
    const turns = [
      { toolCall: { name: "get_metrics", args: { type: "path" } } },
      { toolCall: { name: "recall", args: { key: "_tool_result_1", full: true } } },
      { toolCall: { name: "recall", args: { key: "_tool_result_1", start: 16_000, maxChars: 16_000 } } },
      { text: "The last-ranked page is /page-path-499." },
    ];
    const pass = await Effect.runPromise(
      withRunScope(rootContext("recall-full-read", "agent-r1"))(runPass(reactKernel, input, opts)).pipe(
        Effect.provide(Layer.mergeAll(TestLLMServiceLayer(turns), toolLayer, EventBusLive)),
      ),
    );

    // The fetch itself was compacted (the precondition of the owner trace).
    const fetchObs = pass.steps.find(
      (s) => s.type === "observation" && s.metadata?.observationResult?.toolName === "get_metrics",
    );
    expect(fetchObs?.content ?? "").not.toContain("/page-path-499");

    const recallObs = pass.steps.filter(
      (s) => s.type === "observation" && s.metadata?.observationResult?.toolName === "recall",
    );
    expect(recallObs.length).toBe(2);
    for (const obs of recallObs) {
      expect(obs.content ?? "").not.toContain("too large to show here");
      // Not re-stored as a new stored-result key.
      expect(obs.metadata?.storedKey).toBeUndefined();
    }
    expect(recallObs[0]!.content ?? "").toContain("showing chars 0-16000");
    expect(recallObs[1]!.content ?? "").toContain("/page-path-499");

    // And the provider thread carries it, not only the step record.
    const toolMessages = pass.messages.filter((m) => m.role === "tool_result");
    expect(toolMessages.some((m) => JSON.stringify(m).includes("/page-path-499"))).toBe(true);
  }, 20000);

  it("tool-capabilities wires RecallConfig.knownToolNames so empty-store recall('<toolName>') hints discover-tools", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* resolveExecutableToolCapabilities({
          availableToolSchemas: [{ name: "file-read", description: "read file", parameters: [] }],
          allToolSchemas: [
            { name: "file-read", description: "read file", parameters: [] },
            { name: "crypto-price", description: "fetch crypto price", parameters: [] },
          ],
          metaTools: { recall: true },
        });
        const ts = yield* ToolService;
        return yield* ts.execute({
          toolName: "recall",
          arguments: { key: "crypto-price" },
          agentId: "agent-r1",
          sessionId: "sess-r1",
        });
      }).pipe(Effect.provide(createToolsLayer())),
    );

    const rendered = typeof result.result === "string" ? result.result : JSON.stringify(result.result);
    expect(rendered).toContain("discover-tools");
  });
});
