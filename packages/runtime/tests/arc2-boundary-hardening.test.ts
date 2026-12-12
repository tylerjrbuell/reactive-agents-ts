// Run: bun run repo test packages/runtime/tests/arc2-boundary-hardening.test.ts
//
// Arc 2 boundary hardening (GH #327) — end-to-end runtime integration tests:
//   1. Multi-tool batch approval atomicity at the real ToolService.execute
//      boundary via ReactiveAgents (async approval ordering + atomic denial).
//   2. Fail-closed `.withHook({ onFailure: "block", timeoutMs })` on throw,
//      async rejection, and timeout, plus `LifecycleHookRegistry` timeout.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/builder.js";
import { LifecycleHookRegistry, LifecycleHookRegistryLive } from "../src/hooks.js";
import { makeExecutionContext } from "../src/testing/index.js";

const makeTool = (name: string, requiresApproval: boolean, onExecute: () => void) => ({
  definition: {
    name,
    description: `test tool ${name}`,
    parameters: [],
    riskLevel: requiresApproval ? ("high" as const) : ("low" as const),
    timeoutMs: 5_000,
    requiresApproval,
    source: "function" as const,
  },
  handler: () => {
    onExecute();
    return Effect.succeed({ ok: name });
  },
});

describe("Arc 2 #327 — runtime boundary hardening", () => {
  it("multi-tool batch approval atomicity (ToolService.execute boundary): no sibling executes while approval is pending", async () => {
    const timeline: string[] = [];

    const agent = await ReactiveAgents.create()
      .withName("arc2-batch-approve-order")
      .withTestScenario([
        {
          toolCalls: [
            { name: "read_metrics", args: {} },
            { name: "delete_records", args: {} },
          ],
        },
        { text: "Both tools completed." },
      ])
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(4)
      .withTools({
        tools: [
          makeTool("read_metrics", false, () => timeline.push("exec:read_metrics")),
          makeTool("delete_records", true, () => timeline.push("exec:delete_records")),
        ],
      })
      .withApprovalPolicy({
        mode: "block",
        tools: ["delete_records"],
        onApprove: async ({ toolName }) => {
          timeline.push(`approve-start:${toolName}`);
          await new Promise((r) => setTimeout(r, 40));
          timeline.push(`approve-done:${toolName}`);
          return true;
        },
      })
      .build();

    try {
      const result = await agent.run("Read metrics and delete stale records");
      expect(result.success).toBe(true);
      const approveDoneIdx = timeline.indexOf("approve-done:delete_records");
      const firstExecIdx = timeline.findIndex((e) => e.startsWith("exec:"));
      expect(approveDoneIdx).toBeGreaterThanOrEqual(0);
      expect(firstExecIdx).toBeGreaterThan(approveDoneIdx);
      expect(timeline).toContain("exec:read_metrics");
      expect(timeline).toContain("exec:delete_records");
    } finally {
      await agent.dispose();
    }
  }, 30_000);

  it("multi-tool batch approval atomicity: denied / timing-out / throwing approval aborts sibling ToolService.execute calls", async () => {
    for (const mode of ["deny", "throw", "timeout"] as const) {
      const executed: string[] = [];

      const agent = await ReactiveAgents.create()
        .withName(`arc2-batch-abort-${mode}`)
        .withTestScenario([
          {
            toolCalls: [
              { name: "read_metrics", args: {} },
              { name: "delete_records", args: {} },
            ],
          },
          { text: "Stopped safely." },
        ])
        .withReasoning({ defaultStrategy: "reactive" })
        .withMaxIterations(3)
        .withTools({
          tools: [
            makeTool("read_metrics", false, () => executed.push("read_metrics")),
            makeTool("delete_records", true, () => executed.push("delete_records")),
          ],
        })
        .withApprovalPolicy({
          mode: "block",
          tools: ["delete_records"],
          ...(mode === "timeout" ? { timeoutMs: 30 } : {}),
          onApprove: async () => {
            if (mode === "deny") return { approve: false, reason: "denied by reviewer" };
            if (mode === "throw") throw new Error("approval backend unreachable");
            await new Promise((r) => setTimeout(r, 400));
            return true;
          },
        })
        .build();

      try {
        await agent.run("Read metrics and delete stale records");
        // ZERO partial execution: neither read_metrics nor delete_records executed.
        expect(executed).toEqual([]);
      } finally {
        await agent.dispose();
      }
    }
  }, 30_000);

  it("fail-closed .withHook({ phase: 'act', timing: 'before', onFailure: 'block' }) blocks tool execution on throw, rejection, and timeout", async () => {
    for (const failureKind of ["throw", "reject", "timeout"] as const) {
      const executed: string[] = [];
      let errorReported = false;

      const agent = await ReactiveAgents.create()
        .withName(`arc2-hook-block-${failureKind}`)
        .withTestScenario([
          { toolCalls: [{ name: "read_metrics", args: {} }] },
          { text: "done" },
        ])
        .withReasoning({ defaultStrategy: "reactive" })
        .withMaxIterations(3)
        .withErrorHandler(() => {
          errorReported = true;
        })
        .withHook({
          phase: "act",
          timing: "before",
          onFailure: "block",
          ...(failureKind === "timeout" ? { timeoutMs: 30 } : {}),
          handler: () => {
            if (failureKind === "throw") throw new Error("policy hook crashed");
            if (failureKind === "reject") return Promise.reject(new Error("policy service 503"));
            return new Promise<void>((r) => setTimeout(r, 400));
          },
        })
        .withTools({
          tools: [makeTool("read_metrics", false, () => executed.push("read_metrics"))],
        })
        .build();

      try {
        const result = await agent.run("Read metrics");
        expect(executed).toEqual([]);
        expect(errorReported).toBe(true);
        expect(result.success).toBe(false);
        expect(result.terminatedBy).toBe("guard_stop");
      } finally {
        await agent.dispose();
      }
    }
  }, 30_000);

  it("LifecycleHookRegistry.run fails closed with HookError when an engine hook exceeds timeoutMs", async () => {
    const fakeCtx = makeExecutionContext({ phase: "guardrail", iteration: 0 });

    const err = await Effect.gen(function* () {
      const registry = yield* LifecycleHookRegistry;
      yield* registry.register({
        phase: "guardrail",
        timing: "before",
        onFailure: "block",
        timeoutMs: 25,
        handler: () => new Promise<void>((r) => setTimeout(r, 400)),
      });
      return yield* registry.run("guardrail", "before", fakeCtx);
    }).pipe(
      Effect.provide(LifecycleHookRegistryLive),
      Effect.flip,
      Effect.runPromise,
    );

    expect(err._tag).toBe("HookError");
    expect(err.message).toContain("timed out");
  }, 15_000);
});
