// Run: bun test packages/runtime/tests/spawn-agents.test.ts --timeout 15000
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/index.js";
import { makeSpawnHandlers } from "../src/builder/build-effect/spawn-handlers.js";

describe("spawn-agents — registration", () => {
  it("withDynamicSubAgents() registers spawn-agents tool (agent builds)", async () => {
    const agent = await ReactiveAgents.create()
      .withName("parallel-dispatch-test")
      .withProvider("test")
      .withDynamicSubAgents({ maxIterations: 3 })
      .withTestScenario([{ text: "Done." }])
      .build();

    expect(agent).toBeDefined();
    expect(agent.agentId).toContain("parallel-dispatch-test");
    await agent.dispose();
  }, 15000);

  it("withDynamicSubAgents() without spawn-agents still registers (no regression)", async () => {
    const agent = await ReactiveAgents.create()
      .withName("single-spawn-regression")
      .withProvider("test")
      .withDynamicSubAgents()
      .withTestScenario([{ text: "Done." }])
      .build();

    expect(agent).toBeDefined();
    await agent.dispose();
  }, 15000);

  it("spawn-agents tool has correct name via createSpawnAgentsTool()", async () => {
    const { createSpawnAgentsTool } = await import("@reactive-agents/tools");
    expect(createSpawnAgentsTool().name).toBe("spawn-agents");
  }, 15000);
});

describe("spawn-agents — failFast flag defaults", () => {
  it("spawn-agents tool has failFast parameter defaulting to false", async () => {
    const { createSpawnAgentsTool } = await import("@reactive-agents/tools");
    const tool = createSpawnAgentsTool();
    const param = tool.parameters.find((p) => p.name === "failFast");
    expect(param?.default).toBe(false);
  }, 15000);

  it("spawn-agents tool tasks parameter is required array", async () => {
    const { createSpawnAgentsTool } = await import("@reactive-agents/tools");
    const tool = createSpawnAgentsTool();
    const param = tool.parameters.find((p) => p.name === "tasks");
    expect(param?.required).toBe(true);
    expect(param?.type).toBe("array");
  }, 15000);
});

describe("Fix 6: spawn-agent / spawn-agents upfront validation (0 ghost children)", () => {
  it("spawn-agent rejects blank/whitespace/missing task upfront with example shape and 0 children started", async () => {
    const started: string[] = [];
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (a) => {
        started.push(a.name);
        return Effect.succeed({ subAgentName: a.name, success: true, summary: "ok", tokensUsed: 0 });
      },
    });
    for (const bad of [{ name: "w1", task: "" }, { name: "w2", task: "   \n\t  " }, { name: "w3" }]) {
      const out = (await Effect.runPromise(handlers.spawnHandler(bad))) as {
        ok: boolean;
        success: boolean;
        error: string;
      };
      expect(out.ok).toBe(false);
      expect(out.success).toBe(false);
      expect(out.error).toContain("Example:");
      expect(out.error).toContain("task");
    }
    expect(started).toEqual([]);
  });

  it("spawn-agents rejects a batch with any blank task upfront with 0 ghost children started", async () => {
    const started: string[] = [];
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (a) => {
        started.push(a.name);
        return Effect.succeed({ subAgentName: a.name, success: true, summary: "ok", tokensUsed: 0 });
      },
    });
    const out = (await Effect.runPromise(
      handlers.spawnAgentsHandler({
        tasks: [
          { name: "good-worker", task: "Inspect pricing docs" },
          { name: "blank-worker", task: "   " },
        ],
      }),
    )) as { ok: boolean; success: boolean; error: string; errors: string[] };
    expect(out.ok).toBe(false);
    expect(out.success).toBe(false);
    expect(out.error).toContain("0 sub-agents started");
    expect(out.error).toContain("Example:");
    expect(out.errors[0]).toContain("blank-worker");
    expect(started).toEqual([]);
  });

  it("spawn-agents rejects duplicate explicit names within the same batch upfront with 0 ghost children started", async () => {
    const started: string[] = [];
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (a) => {
        started.push(a.name);
        return Effect.succeed({ subAgentName: a.name, success: true, summary: "ok", tokensUsed: 0 });
      },
    });
    const out = (await Effect.runPromise(
      handlers.spawnAgentsHandler({
        tasks: [
          { name: "docs-worker", task: "Read section A" },
          { name: "Docs-Worker", task: "Read section B" },
        ],
      }),
    )) as { ok: boolean; success: boolean; error: string; errors: string[] };
    expect(out.ok).toBe(false);
    expect(out.success).toBe(false);
    expect(out.error).toContain("0 sub-agents started");
    expect(out.error).toContain("Example:");
    expect(out.errors[0]).toContain("duplicates");
    expect(started).toEqual([]);
  });
});
