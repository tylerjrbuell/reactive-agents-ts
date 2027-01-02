// Run: bun run repo test packages/runtime/tests/seam-sub-agent-wrapup.test.ts
//
// Seam pins for the sub-agent wrap-up:
//  1. `charter: false` gives the child the pre-charter prompt, byte for byte (the A/B off arm).
//  2. A `spawn-agents` batch under a strict budget splits the remainder, floor(remaining / n) each.
//  3. A child's controller carries none of the parent's durable hooks.
//  4. A read-only child's own child (the grandchild) is read-only, three levels deep.
//  (The registry id = RunContext runId pin lives in subagent/registry-steering.test.ts.)
//
// Red-on-cut: (1) drop the `charter === false` branch in composeCharterPrompt;
// (2) drop the `batchSize` division in childBudgetDecision, or the `batchSize` the
// batch handler stamps; (3) restore the `onCheckpoint`/`onToolEffect*` getters in
// makeChildController; (4) drop the `access === "read-only" ? { subAgentToolPolicy ... }`
// carry-down in sub-agent-executor.ts.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import * as toolsMod from "@reactive-agents/tools";
import type { ToolDefinition } from "@reactive-agents/tools";
import type { RunControllerLike } from "@reactive-agents/core";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { composeCharterPrompt } from "../src/builder/build-effect/sub-agent-access.js";
import { childBudgetDecision } from "../src/builder/build-effect/sub-agent-strict-budget.js";
import { makeChildController } from "../src/builder/build-effect/child-run.js";
import { makeSpawnHandlers } from "../src/builder/build-effect/spawn-handlers.js";
import { buildSubAgentTask, type ParentToolService, type SubAgentExecutorDeps } from "../src/builder/build-effect/sub-agent-executor.js";
import { buildSubAgentSystemPrompt } from "../src/builder/helpers.js";

describe("charter: false is the pre-charter prompt", () => {
  const input = {
    parentName: "lead",
    childTask: "find the numbers",
    toolNames: ["file-read"],
    access: "inherit" as const,
    steerable: true,
    configSystemPrompt: "CONFIG_PROMPT",
    parentCtx: { taskDescription: "write the report" },
  };

  it("equals the directive + parent-context + config prompt, byte-identical", () => {
    const off = composeCharterPrompt({ ...input, charter: false });
    expect(off).toBe(toolsMod.composeSubAgentDirectivePrompt("CONFIG_PROMPT", { taskDescription: "write the report" }));
    expect(off).toContain(toolsMod.SUB_AGENT_DIRECTIVE);
    expect(off).not.toContain("delegate of parent agent");
    // Through persona composition too: what the child's runtime gets.
    expect(buildSubAgentSystemPrompt(undefined, off, "kid")).toBe(
      buildSubAgentSystemPrompt(
        undefined,
        toolsMod.composeSubAgentDirectivePrompt("CONFIG_PROMPT", { taskDescription: "write the report" }),
        "kid",
      ),
    );
  });

  it("default (charter absent) is the pre-charter prompt; charter: true opts in", () => {
    const pre = toolsMod.composeSubAgentDirectivePrompt("CONFIG_PROMPT", { taskDescription: "write the report" });
    expect(composeCharterPrompt(input)).toBe(pre);
    expect(composeCharterPrompt(input)).not.toContain("delegate of parent agent");
    expect(composeCharterPrompt({ ...input, charter: true })).toContain("delegate of parent agent");
    expect(composeCharterPrompt({ ...input, charter: true })).toContain("file-read");
    expect(composeCharterPrompt({ ...input, charter: true })).not.toContain(toolsMod.SUB_AGENT_DIRECTIVE);
  });
});

// ── a scripted three-level delegation under a Cortex-shaped parent ─────────────

const def = (name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  source: name.includes("/") ? "mcp" : "function",
  description: `${name} tool`,
  parameters: [],
  riskLevel: "low",
  timeoutMs: 10_000,
  requiresApproval: false,
  ...extra,
});

const makeParent = () => {
  const calls: string[] = [];
  const service: ParentToolService = {
    listTools: () => Effect.succeed([def("notion/notion-create-pages")]),
    execute: (p: { toolName: string }) =>
      Effect.sync(() => {
        calls.push(p.toolName);
        return { success: true, result: "ok", toolName: p.toolName, executionTimeMs: 0 };
      }),
  };
  return { calls, service };
};

const deps = (service: ParentToolService, scenario: TestTurn[], extra: Partial<SubAgentExecutorDeps>): SubAgentExecutorDeps => ({
  parentProvider: "test",
  parentModel: "test-model",
  parentName: "lead-parent",
  defaultMaxIter: 4,
  maxRecursionDepth: 3,
  getParentToolService: () => service,
  mcpServers: [],
  parentToolSurface: {},
  parentReasoningOptions: undefined,
  parentEnableGuardrails: undefined,
  parentEnableObservability: undefined,
  parentObservabilityOptions: undefined,
  parentContextProfile: undefined,
  parentEnableCostTracking: undefined,
  parentTestScenario: scenario,
  parentAgentId: "parent-agent",
  getParentContext: () => ({ taskDescription: "PARENT_TASK_TEXT" }),
  toolsMod,
  ...extra,
});

// root -> child (LEVELONE) -> grandchild (WRITEGRAND, tries the mutating MCP tool).
const threeLevels: TestTurn[] = [
  {
    match: "LEVELONE",
    toolCall: {
      name: "spawn-agent",
      args: { task: "WRITEGRAND publish the page", name: "grand", tools: ["notion/notion-create-pages"] },
    },
  },
  { match: "WRITEGRAND", toolCall: { name: "notion/notion-create-pages", args: { title: "x" } } },
  { text: "Done." },
];

describe("a grandchild inherits read-only", () => {
  it("child asked read-only by the spawn call alone: the grandchild cannot call the mutating tool", async () => {
    const { calls, service } = makeParent();
    await Effect.runPromise(
      buildSubAgentTask({ task: "LEVELONE delegate it", name: "child", access: "read-only" }, deps(service, threeLevels, {})),
    );
    expect(calls).toEqual([]);
  }, 60_000);

  it("control: with no access request the same grandchild does write", async () => {
    const { calls, service } = makeParent();
    await Effect.runPromise(buildSubAgentTask({ task: "LEVELONE delegate it", name: "child" }, deps(service, threeLevels, {})));
    expect(calls).toContain("notion/notion-create-pages");
  }, 60_000);
});

describe("strict budget: a spawn-agents batch splits the remainder", () => {
  it("each of n children gets floor(remaining / n); shares never sum past the remainder", () => {
    const strict = { costLimit: 1, strict: true } as const;
    expect(childBudgetDecision(strict, 0.4, 3)).toEqual({ budgetLimits: { costLimit: 0.2, strict: true } });
    expect(childBudgetDecision(strict, 0, 3).budgetLimits?.costLimit).toBe(0.333333); // floored, not rounded
    expect((childBudgetDecision(strict, 0, 3).budgetLimits?.costLimit ?? 0) * 3).toBeLessThanOrEqual(1);
    // One spawn, or a batch of one: the whole remainder, as before.
    expect(childBudgetDecision(strict, 0.25)).toEqual({ budgetLimits: { costLimit: 0.75, strict: true } });
    expect(childBudgetDecision(strict, 0.25, 1)).toEqual({ budgetLimits: { costLimit: 0.75, strict: true } });
  });

  it("a share that floors to 0 refuses the spawn", () => {
    const d = childBudgetDecision({ costLimit: 1, strict: true }, 0.999999, 3);
    expect(d.budgetLimits).toBeUndefined();
    expect(d.refusal).toContain("split across 3 sub-agents");
  });

  it("no strict ceiling: a batch is untouched", () => {
    expect(childBudgetDecision({ costLimit: 1 }, 0.5, 4)).toEqual({});
    expect(childBudgetDecision(null, 0, 4)).toEqual({});
  });

  it("the batch handler stamps the batch size on every task; a single spawn stamps none", async () => {
    const seen: Array<number | undefined> = [];
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (a) => {
        seen.push(a.batchSize);
        return Effect.succeed({ subAgentName: a.name, success: true, summary: "", tokensUsed: 0 });
      },
    });
    await Effect.runPromise(
      handlers.spawnAgentsHandler({
        tasks: [
          { task: "a", name: "t1" },
          { task: "b", name: "t2" },
          { task: "c", name: "t3" },
        ],
      }),
    );
    await Effect.runPromise(handlers.spawnHandler({ task: "solo", name: "solo" }));
    expect(seen).toEqual([3, 3, 3, undefined]);
  });
});

describe("a child controller carries no durable hooks", () => {
  it("the parent's onCheckpoint and onToolEffect* are not the child's", () => {
    const parent: RunControllerLike = {
      drainSteering: () => [],
      checkpoint: async () => undefined,
      signal: new AbortController().signal,
      onCheckpoint: () => undefined,
      onToolEffectStart: async () => undefined,
      onToolEffectEnd: async () => undefined,
    };
    const { controller } = makeChildController(parent);
    expect(controller.onCheckpoint).toBeUndefined();
    expect(controller.onToolEffectStart).toBeUndefined();
    expect(controller.onToolEffectEnd).toBeUndefined();
  });
});
