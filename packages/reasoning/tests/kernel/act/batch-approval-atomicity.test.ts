// Run: bun run repo test packages/reasoning/tests/kernel/act/batch-approval-atomicity.test.ts
//
// Arc 2 boundary hardening (GH #327):
//   1. Multi-tool batch approval atomicity at the ToolService.execute boundary
//      (parallel batches AND mixed serial rounds — no sibling executes while
//      approval is pending or after a gated sibling is denied).
//   2. Fail-closed policy & approval hooks (shouldGate.requireFor throws,
//      resolveBlockApproval defect/timeout, runPhaseHooks/runBeforeActHooks
//      throw/reject/timeout with onFailure:"block").
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { HarnessPipeline, RegistrationHarness, type Phase, type PhaseHookFn } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { TextParseDriver } from "@reactive-agents/tools";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { executeToolAndObserveBatch } from "../../../src/kernel/capabilities/act/tool-observe.js";
import {
  resolveBlockApproval,
  type ResolvedApprovalPolicy,
} from "../../../src/kernel/capabilities/act/approval-gate.js";
import { shouldGate } from "../../../src/kernel/capabilities/decide/tool-gating.js";
import { runPhaseHooks } from "../../../src/kernel/loop/phase-hooks.js";
import { runBeforeActHooks } from "../../../src/kernel/capabilities/act/before-act-gate.js";
import { RunEnvelope, buildRunEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import {
  asKernelStateLike,
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { StepId } from "../../../src/types/step.js";

type PendingCall = { id: string; name: string; arguments: Record<string, unknown> };

function recordingToolService(events: string[]): Option.Option<ToolServiceInstance> {
  return Option.some({
    execute: (req) =>
      Effect.sync(() => {
        events.push(`execute:${req.toolName}`);
        return { success: true, result: { ok: req.toolName } };
      }),
    getTool: () => Effect.fail(new Error("no schema")),
    listTools: () => Effect.succeed([]),
  });
}

function actingState(pendingCalls: PendingCall[]): KernelState {
  return {
    ...initialKernelState({
      maxIterations: 3,
      strategy: "react-kernel",
      kernelType: "react",
      taskId: "batch-atomicity-task",
    }),
    status: "acting",
    steps: [{ id: "thought-1" as StepId, type: "thought", content: "execute batch", timestamp: new Date() }],
    meta: {
      pendingNativeToolCalls: pendingCalls,
      lastThought: "execute batch",
      lastThinking: null,
    },
  };
}

function actingContext(opts: {
  policy?: ResolvedApprovalPolicy;
  toolService: Option.Option<ToolServiceInstance>;
  parallelBatching?: boolean;
  pipeline?: HarnessPipeline;
}): KernelContext {
  const profile = CONTEXT_PROFILES["mid"];
  return {
    input: {
      task: "Run multiple tools safely",
      availableToolSchemas: [
        { name: "http-get", description: "fetch a url", parameters: [] },
        { name: "web-search", description: "search web", parameters: [] },
        { name: "shell-execute", description: "run shell command", parameters: [] },
        { name: "file-write", description: "write file", parameters: [] },
      ],
      ...(opts.policy ? { approvalPolicy: opts.policy } : {}),
      ...(opts.pipeline ? { harnessPipeline: opts.pipeline } : {}),
      ...(opts.parallelBatching
        ? { nextMovesPlanning: { enabled: true, allowParallelBatching: true, maxBatchSize: 4 } }
        : {}),
    } as KernelContext["input"],
    profile,
    compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService: opts.toolService,
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
  };
}

describe("Arc 2 #327 — Multi-tool batch approval atomicity", () => {
  it("parallel batch [safe, risky] with async approval: ZERO ToolService.execute calls before approval resolves, exact order on approve", async () => {
    const events: string[] = [];
    let approvalCalls = 0;

    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["shell-execute"]),
      decide: ({ toolName }) =>
        Effect.gen(function* () {
          approvalCalls += 1;
          events.push(`approve-start:${toolName}`);
          yield* Effect.sleep("40 millis");
          events.push(`approve-done:${toolName}`);
          return { approve: true };
        }),
    };

    const calls: PendingCall[] = [
      { id: "c1", name: "http-get", arguments: { url: "https://example.com" } },
      { id: "c2", name: "shell-execute", arguments: { command: "echo hi" } },
      { id: "c3", name: "web-search", arguments: { query: "status" } },
    ];

    const out = await Effect.runPromise(
      handleActing(
        actingState(calls),
        actingContext({ policy, toolService: recordingToolService(events), parallelBatching: true }),
      ).pipe(
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: policy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    // Approval handler invoked exactly once (never double-asked).
    expect(approvalCalls).toBe(1);
    // Approval MUST start AND finish strictly before ANY ToolService.execute call starts.
    const approveDoneIdx = events.indexOf("approve-done:shell-execute");
    const firstExecuteIdx = events.findIndex((e) => e.startsWith("execute:"));
    expect(approveDoneIdx).toBeGreaterThanOrEqual(0);
    expect(firstExecuteIdx).toBeGreaterThan(approveDoneIdx);
    // All 3 tools executed after approval resolved.
    expect(events.filter((e) => e.startsWith("execute:")).sort()).toEqual([
      "execute:http-get",
      "execute:shell-execute",
      "execute:web-search",
    ]);
    expect(out.steps.filter((s) => s.type === "observation").length).toBe(3);
  }, 15_000);

  it("parallel batch [safe, risky] with denial: ZERO sibling ToolService.execute calls run (atomic batch abort)", async () => {
    const events: string[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["shell-execute"]),
      decide: () => Effect.succeed({ approve: false, reason: "user rejected shell command" }),
    };

    const calls: PendingCall[] = [
      { id: "c1", name: "http-get", arguments: { url: "https://example.com" } },
      { id: "c2", name: "shell-execute", arguments: { command: "rm -rf /tmp/x" } },
      { id: "c3", name: "web-search", arguments: { query: "status" } },
    ];

    const out = await Effect.runPromise(
      handleActing(
        actingState(calls),
        actingContext({ policy, toolService: recordingToolService(events), parallelBatching: true }),
      ).pipe(
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: policy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    // Neither the denied call nor ANY sibling in the same batch executed.
    expect(events).toEqual([]);
    // All 3 calls received paired failed observations (preserving FC thread validity).
    const obs = out.steps.filter((s) => s.type === "observation");
    expect(obs.length).toBe(3);
    expect(obs.every((o) => o.metadata?.observationResult?.success === false)).toBe(true);
    expect(obs.some((o) => o.content.includes("user rejected shell command"))).toBe(true);
    expect(obs.some((o) => o.content.includes("Batch aborted"))).toBe(true);
  }, 15_000);

  it("serial/mixed turn [safe_read, risky_write]: safe sibling does NOT execute before risky_write approval resolves, and aborts on deny", async () => {
    const events: string[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["file-write"]),
      decide: ({ toolName }) =>
        Effect.gen(function* () {
          events.push(`approve:${toolName}`);
          yield* Effect.sleep("25 millis");
          return { approve: false, reason: "no writes allowed" };
        }),
    };

    // file-write is NOT parallel-safe, so planNextMoveBatches splits this into 2 serial batches.
    const calls: PendingCall[] = [
      { id: "c1", name: "http-get", arguments: { url: "https://example.com" } },
      { id: "c2", name: "file-write", arguments: { path: "out.txt", content: "hi" } },
    ];

    await Effect.runPromise(
      handleActing(
        actingState(calls),
        actingContext({ policy, toolService: recordingToolService(events), parallelBatching: true }),
      ).pipe(
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: policy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    // Even across split batches in one assistant turn, http-get MUST NOT execute!
    expect(events).toEqual(["approve:file-write"]);
  }, 15_000);

  it("multi-gated batch [risky1, risky2, safe] where risky1 is denied: short-circuits before prompting risky2 and executes zero tools", async () => {
    const events: string[] = [];
    const prompted: string[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["shell-execute", "file-write"]),
      decide: ({ toolName }) =>
        Effect.sync(() => {
          prompted.push(toolName);
          return { approve: false, reason: "denied first" };
        }),
    };

    const calls: PendingCall[] = [
      { id: "c1", name: "shell-execute", arguments: { command: "ls" } },
      { id: "c2", name: "file-write", arguments: { path: "a.txt", content: "x" } },
      { id: "c3", name: "http-get", arguments: { url: "https://example.com" } },
    ];

    await Effect.runPromise(
      handleActing(
        actingState(calls),
        actingContext({ policy, toolService: recordingToolService(events), parallelBatching: true }),
      ).pipe(
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: policy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    expect(prompted).toEqual(["shell-execute"]);
    expect(events).toEqual([]);
  }, 15_000);

  it("direct executeToolAndObserveBatch(..., concurrency: 4) enforces atomic pre-approval before ToolService.execute", async () => {
    const events: string[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["shell-execute"]),
      decide: ({ toolName }) =>
        Effect.gen(function* () {
          events.push(`approve-start:${toolName}`);
          yield* Effect.sleep("30 millis");
          events.push(`approve-done:${toolName}`);
          return { approve: true };
        }),
    };

    const st = actingState([]);
    const results = await Effect.runPromise(
      executeToolAndObserveBatch(
        recordingToolService(events),
        [
          { callId: "b1", toolName: "http-get", args: { url: "https://example.com" } },
          { callId: "b2", toolName: "shell-execute", args: { command: "echo ok" } },
        ],
        { iteration: 0, phase: "act", strategy: "react", state: asKernelStateLike(st) },
        {},
        4,
      ).pipe(
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: policy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    expect(results.length).toBe(2);
    expect(results.every((r) => r.success)).toBe(true);
    expect(events.indexOf("approve-done:shell-execute")).toBeLessThan(
      events.findIndex((e) => e.startsWith("execute:")),
    );
  }, 15_000);
});

describe("Arc 2 #327 — Fail-closed policy & approval hooks (kernel)", () => {
  it("shouldGate fails closed (returns true) when requireFor predicate throws", () => {
    const gated = shouldGate(
      "custom-tool",
      {
        tools: new Set<string>(),
        requireFor: () => {
          throw new Error("predicate blew up");
        },
      },
      { iteration: 0, args: {} },
    );
    expect(gated).toBe(true);
  }, 15_000);

  it("resolveBlockApproval fails closed when custom decide exceeds policy.timeoutMs", async () => {
    const outcome = await Effect.runPromise(
      resolveBlockApproval(
        "shell-execute",
        { command: "echo hi" },
        {
          mode: "block",
          tools: new Set(["shell-execute"]),
          timeoutMs: 30,
          decide: () => Effect.sleep("500 millis").pipe(Effect.as({ approve: true })),
        },
        { iteration: 0 },
      ),
    );
    expect(outcome.gated).toBe(true);
    expect(outcome.gated && outcome.approved).toBe(false);
    expect(outcome.gated && !outcome.approved && outcome.message).toContain("30ms");
  }, 15_000);

  it("resolveBlockApproval fails closed when custom decide dies with a defect", async () => {
    const outcome = await Effect.runPromise(
      resolveBlockApproval(
        "shell-execute",
        {},
        {
          mode: "block",
          tools: new Set(["shell-execute"]),
          decide: () => Effect.die(new Error("decider crashed")),
        },
        { iteration: 0 },
      ),
    );
    expect(outcome.gated).toBe(true);
    expect(outcome.gated && outcome.approved).toBe(false);
    expect(outcome.gated && !outcome.approved && outcome.message).toContain("fail-closed");
  }, 15_000);

  it("runPhaseHooks with onFailure:'block' converts sync throw, async rejection, and timeout into abort", async () => {
    const st = initialKernelState({ maxIterations: 1, strategy: "reactive", kernelType: "react", taskId: "hook-fc" });
    const makePipe = (hook: PhaseHookFn<Phase>): HarnessPipeline => {
      const reg = new RegistrationHarness();
      reg.before("act", hook);
      return new HarnessPipeline(reg._collected as ConstructorParameters<typeof HarnessPipeline>[0]);
    };

    const syncAbort = await runPhaseHooks(
      makePipe(() => {
        throw new Error("sync boom");
      }),
      "before",
      "act",
      0,
      st,
      { onFailure: "block" },
    );
    expect(syncAbort?.abort).toBe("stop");
    expect(syncAbort?.reason).toContain("sync boom");

    const asyncAbort = await runPhaseHooks(
      makePipe(async () => {
        throw new Error("async boom");
      }),
      "before",
      "act",
      0,
      st,
      { onFailure: "block" },
    );
    expect(asyncAbort?.abort).toBe("stop");
    expect(asyncAbort?.reason).toContain("async boom");

    const timeoutAbort = await runPhaseHooks(
      makePipe(async () => {
        await new Promise((r) => setTimeout(r, 300));
      }),
      "before",
      "act",
      0,
      st,
      { onFailure: "block", timeoutMs: 25 },
    );
    expect(timeoutAbort?.abort).toBe("stop");
    expect(timeoutAbort?.reason).toContain("timed out");
  }, 15_000);

  it("runBeforeActHooks fails closed when a before-act policy hook throws, preventing any ToolService.execute call", async () => {
    const events: string[] = [];
    const reg = new RegistrationHarness();
    reg.before("act", () => {
      throw new Error("policy hook crashed");
    });
    const pipeline = new HarnessPipeline(reg._collected);

    const calls: PendingCall[] = [
      { id: "c1", name: "http-get", arguments: { url: "https://example.com" } },
      { id: "c2", name: "web-search", arguments: { query: "test" } },
    ];

    const abort = await Effect.runPromise(runBeforeActHooks(pipeline, actingState(calls), calls));
    expect(abort?.abort).toBe("stop");
    expect(abort?.reason).toContain("policy hook crashed");

    const out = await Effect.runPromise(
      handleActing(
        actingState(calls),
        actingContext({ pipeline, toolService: recordingToolService(events), parallelBatching: true }),
      ).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    expect(events).toEqual([]);
    expect(out.meta.terminatedBy).toContain("policy hook crashed");
  }, 15_000);
});
