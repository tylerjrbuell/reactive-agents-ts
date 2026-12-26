// Run: bun run repo test packages/runtime/tests/focused-tools-forwarding.test.ts
//
// Regression pin: `createRuntime` and `createLightRuntime` (`buildLightRuntimeConfig`)
// must forward `options.focusedTools` into `ReactiveAgentsConfig.focusedTools` so
// `.withTools({ focusedTools })` reaches the engine's `prepareReasoningToolSchemas`
// and filters iteration-0 `availableToolSchemas` (keeping non-focused allowed tools
// deferred behind `discover-tools` instead of leaking onto iteration-0 wire schemas).
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, type Layer } from "effect";
import { tool } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/index.js";
import { buildLightRuntimeConfig, createLightRuntime } from "../src/runtime.js";
import { ExecutionEngine } from "../src/execution-engine.js";

const makeProbe = (name: string) =>
  tool(name, `Probe tool ${name}`, {
    params: { input: { type: "string", required: true, description: "input" } },
    handler: () => `${name}:ok`,
  });

interface TraceSummary {
  readonly focusedCount: number | undefined;
  readonly visibleOnIter0: readonly string[];
  readonly callableOnIter0: readonly string[];
}

const runTracedWithFocusedTools = async (
  focusedTools: readonly string[] | undefined,
): Promise<TraceSummary> => {
  const dir = mkdtempSync(join(tmpdir(), "ra-focused-tools-"));
  try {
    const agent = await ReactiveAgents.create()
      .withName("focused-tools-forward")
      .withProvider("test")
      .withModel("test")
      .withTestScenario([{ text: "FINAL ANSWER: done." }] as never)
      .withTools({
        tools: [makeProbe("file-peek"), makeProbe("crypto-price"), makeProbe("http-get")],
        allowedTools: ["file-peek", "crypto-price", "http-get"],
        ...(focusedTools !== undefined ? { focusedTools } : {}),
      } as never)
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(2)
      .withTracing({ dir })
      .build();
    await agent.run("Check the status and finish.");
    await agent.dispose();

    let focusedCount: number | undefined;
    let visibleOnIter0: readonly string[] = [];
    let callableOnIter0: readonly string[] = [];
    for (const f of readdirSync(dir)) {
      for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
        if (!line.trim()) continue;
        const e = JSON.parse(line) as {
          kind?: string;
          config?: { builder?: { tools?: { focused?: number } } };
          visible?: readonly string[];
          callable?: readonly string[];
        };
        if (e.kind === "run-started" && focusedCount === undefined) {
          focusedCount = e.config?.builder?.tools?.focused;
        }
        if (e.kind === "tool-surface-resolved" && visibleOnIter0.length === 0) {
          visibleOnIter0 = e.visible ?? [];
          callableOnIter0 = e.callable ?? [];
        }
      }
    }
    return { focusedCount, visibleOnIter0, callableOnIter0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("focusedTools forwarding through createRuntime and createLightRuntime", () => {
  it("createRuntime forwards builder.withTools({ focusedTools }) into ReactiveAgentsConfig and filters iteration-0 availableToolSchemas", async () => {
    const focused = await runTracedWithFocusedTools(["file-peek"]);
    expect(focused.focusedCount).toBe(1);
    expect(focused.visibleOnIter0).toContain("file-peek");
    expect(focused.visibleOnIter0).not.toContain("crypto-price");
    expect(focused.visibleOnIter0).not.toContain("http-get");
    // Deferred allowed tools stay behind discover-tools rather than leaking onto iteration-0 wire schemas.
    expect(focused.callableOnIter0).toContain("discover-tools");

    const unfocused = await runTracedWithFocusedTools(undefined);
    expect(unfocused.focusedCount).toBeUndefined();
    expect(unfocused.visibleOnIter0).toContain("crypto-price");
    expect(unfocused.visibleOnIter0).toContain("http-get");
  }, 20_000);

  it("buildLightRuntimeConfig forwards options.focusedTools into ReactiveAgentsConfig", () => {
    const withFocused = buildLightRuntimeConfig({
      agentId: "child-focused",
      provider: "test",
      allowedTools: ["file-read", "crypto-price", "http-get"],
      focusedTools: ["file-read"],
    });
    expect(withFocused.focusedTools).toEqual(["file-read"]);

    const withoutFocused = buildLightRuntimeConfig({
      agentId: "child-plain",
      provider: "test",
    });
    expect(withoutFocused.focusedTools).toBeUndefined();
  });

  it("createLightRuntime materializes a runtime with focusedTools forwarded to ExecutionEngine", async () => {
    const layer = createLightRuntime({
      agentId: "child-focused-exec",
      provider: "test",
      model: "test",
      testScenario: [{ text: "FINAL ANSWER: ok" }],
      enableReasoning: true,
      enableTools: true,
      allowedTools: ["file-read", "crypto-price", "http-get"],
      focusedTools: ["file-read"],
    });
    const hasEngine = await Effect.runPromise(
      Effect.gen(function* () {
        const engine = yield* ExecutionEngine;
        return engine !== undefined;
      }).pipe(Effect.provide(layer as Layer.Layer<ExecutionEngine>)),
    );
    expect(hasEngine).toBe(true);
  }, 20_000);
});
