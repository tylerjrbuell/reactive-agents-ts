/**
 * approval-gate-pause.test.ts — Durable HITL (Phase D) gate-fire proof.
 *
 * Drives `handleActing` directly (the seam used by act-symmetry.test.ts) with a
 * detach-mode approval policy + a pending tool call, and asserts the run PAUSES
 * (terminatedBy="awaiting-approval" + meta.awaitingApprovalFor) instead of
 * executing the tool. Also asserts the one-shot `approvalBypass` flag lets an
 * already-approved call execute without re-pausing.
 */
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { EventBusLive, TrustGrantStore, makeTrustGrantStore } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { runApprovalResumeReentry } from "../../../src/kernel/loop/runner-resume-reentry.js";
import { TextParseDriver, ToolService, ToolServiceLive, makeToolPolicyGateLayer } from "@reactive-agents/tools";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { StepId } from "../../../src/types/step.js";
import { RunEnvelope, buildRunEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import type { ResolvedApprovalPolicy } from "../../../src/kernel/capabilities/act/approval-gate.js";

function successToolService(): Option.Option<ToolServiceInstance> {
  return Option.some({
      execute: (req) => Effect.succeed({ success: true, result: { ok: req.toolName } }),
      getTool: () => Effect.fail(new Error("no schema")),
      listTools: () => Effect.succeed([]),
    });
}

function baseState(
  pendingCalls: { id: string; name: string; arguments: Record<string, unknown> }[],
  metaExtra: Record<string, unknown> = {},
): KernelState {
  return {
    ...initialKernelState({
      maxIterations: 3,
      strategy: "react-kernel",
      kernelType: "react",
      taskId: "gate-task",
    }),
    status: "acting",
    steps: [{ id: "thought-1" as StepId, type: "thought", content: "go", timestamp: new Date() }],
    meta: {
      pendingNativeToolCalls: pendingCalls,
      lastThought: "go",
      lastThinking: null,
      ...metaExtra,
    },
  };
}

/** A tool service that records every tool it actually executed. */
function countingToolService(executed: string[]): Option.Option<ToolServiceInstance> {
  const base = Option.getOrThrow(successToolService());
  return Option.some({
    ...base,
    execute: (req) => Effect.sync(() => { executed.push(req.toolName); return { success: true, result: { ok: req.toolName } }; }),
  });
}

function ctxWithPolicy(
  policy: KernelContext["input"]["approvalPolicy"],
  toolService: Option.Option<ToolServiceInstance> = successToolService(),
): KernelContext {
  const profile = CONTEXT_PROFILES["mid"];
  return {
    input: {
      task: "do the risky thing",
      availableToolSchemas: [
        { name: "risky-tool", description: "risky", parameters: [] },
        { name: "git-cli", description: "git", parameters: [] },
      ],
      approvalPolicy: policy,
    } as KernelContext["input"],
    profile,
    compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService,
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
  };
}

const pending = [{ id: "c1", name: "risky-tool", arguments: { input: "go" } }];
const gitPush = [{ id: "c2", name: "git-cli", arguments: { command: "git push origin main" } }];

describe("durable HITL gate — handleActing", () => {
  it("detach mode pauses a gated call (terminatedBy=awaiting-approval, no execution)", async () => {
    const result = await Effect.runPromise(
      handleActing(
        baseState(pending),
        ctxWithPolicy({ mode: "detach", tools: new Set(["risky-tool"]) }),
      ).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    expect(result.meta.terminatedBy).toBe("awaiting-approval");
    expect(result.meta.awaitingApprovalFor?.toolName).toBe("risky-tool");
    expect(result.meta.awaitingApprovalFor?.gateId).toBeTruthy();
    // The tool did NOT execute — no observation step was appended.
    expect(result.steps.some((s) => s.type === "observation")).toBe(false);
  });

  it("does NOT pause a non-gated call (tool executes normally)", async () => {
    const result = await Effect.runPromise(
      handleActing(
        baseState(pending),
        ctxWithPolicy({ mode: "detach", tools: new Set(["some-other-tool"]) }),
      ).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    expect(result.meta.terminatedBy).not.toBe("awaiting-approval");
    expect(result.meta.awaitingApprovalFor).toBeUndefined();
    expect(result.steps.some((s) => s.type === "observation")).toBe(true);
  });

  it("block mode never pauses (handled in-process, not durable)", async () => {
    const result = await Effect.runPromise(
      handleActing(
        baseState(pending),
        ctxWithPolicy({ mode: "block", tools: new Set(["risky-tool"]) }),
      ).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    expect(result.meta.terminatedBy).not.toBe("awaiting-approval");
    expect(result.steps.some((s) => s.type === "observation")).toBe(true);
  });

  it("detach mode pauses a shell call whose command matches a command rule", async () => {
    const result = await Effect.runPromise(
      handleActing(
        baseState(gitPush),
        ctxWithPolicy({ mode: "detach", tools: new Set<string>(), commands: ["git push"] }),
      ).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    expect(result.meta.terminatedBy).toBe("awaiting-approval");
    expect(result.meta.awaitingApprovalFor?.toolName).toBe("git-cli");
    expect(result.meta.awaitingApprovalFor?.args).toEqual({ command: "git push origin main" });
    expect(result.steps.some((s) => s.type === "observation")).toBe(false);
  });

  it("approvalBypass lets an already-approved call execute without re-pausing", async () => {
    const result = await Effect.runPromise(
      handleActing(
        baseState(pending, { approvalBypass: true }),
        ctxWithPolicy({ mode: "detach", tools: new Set(["risky-tool"]) }),
      ).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    expect(result.meta.terminatedBy).not.toBe("awaiting-approval");
    expect(result.steps.some((s) => s.type === "observation")).toBe(true);
  });
});

// Block mode decides per call in process (tool-observe §1c), reading the
// ambient RunEnvelope. A command rule gates exactly the shell calls it names.
describe("block-mode approval — shell command rules (handleActing)", () => {
  const runBlock = (
    calls: typeof pending,
    policy: ResolvedApprovalPolicy,
    executed: string[],
  ) =>
    Effect.runPromise(
      handleActing(baseState(calls), ctxWithPolicy(policy, countingToolService(executed))).pipe(
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: policy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

  it("refuses a matched command when no decider is configured (deny-by-default, not executed)", async () => {
    const executed: string[] = [];
    const result = await runBlock(gitPush, { mode: "block", tools: new Set<string>(), commands: ["git push"] }, executed);
    expect(executed).toEqual([]);
    const obs = result.steps.filter((s) => s.type === "observation").map((s) => s.content).join("\n");
    expect(obs).toContain("no approval handler is configured");
  });

  it("runs a matched command once the decider approves", async () => {
    const executed: string[] = [];
    const seen: unknown[] = [];
    await runBlock(
      gitPush,
      {
        mode: "block",
        tools: new Set<string>(),
        commands: ["git push"],
        decide: ({ args }) => Effect.sync(() => { seen.push(args); return { approve: true }; }),
      },
      executed,
    );
    expect(seen).toEqual([{ command: "git push origin main" }]);
    expect(executed).toEqual(["git-cli"]);
  });

  it("runs a command no rule names without asking", async () => {
    const executed: string[] = [];
    const gitStatus = [{ id: "c3", name: "git-cli", arguments: { command: "git status" } }];
    await runBlock(gitStatus, { mode: "block", tools: new Set<string>(), commands: ["git push"] }, executed);
    expect(executed).toEqual(["git-cli"]);
  });

  it("leaves a non-shell tool unaffected", async () => {
    const executed: string[] = [];
    await runBlock(pending, { mode: "block", tools: new Set<string>(), commands: ["git push"] }, executed);
    expect(executed).toEqual(["risky-tool"]);
  });
});

// Item 289 / B1: Detach-mode approval resume must grant PreApprovedToolCallGrant
// so ToolService.execute with ToolPolicyGate and zero ToolApprovalGate succeeds.
describe("detach-mode approval resume — PreApprovedToolCallGrant (Item 289 / B1)", () => {
  const makeRealToolsLayer = () =>
    ToolServiceLive.pipe(
      Layer.provide(EventBusLive),
      Layer.provideMerge(makeToolPolicyGateLayer({ posture: "require-approval" })),
    );

  const toKernelToolService = (ts: Effect.Effect.Success<typeof ToolService>): ToolServiceInstance => ({
    execute: (req) => ts.execute(req),
    getTool: (name) => ts.getTool(name),
    listTools: (filter) => ts.listTools(filter),
  });

  const buildDetachCtx = (
    ts: Effect.Effect.Success<typeof ToolService>,
    policy: KernelContext["input"]["approvalPolicy"],
  ): KernelContext => ({
    input: {
      task: "run the policy-gated tool",
      availableToolSchemas: [
        {
          name: "code-execute",
          description: "Execute code",
          parameters: [{ name: "code", type: "string", description: "code", required: true }],
        },
      ],
      approvalPolicy: policy,
    } as KernelContext["input"],
    profile: CONTEXT_PROFILES["mid"],
    compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService: Option.some(toKernelToolService(ts)),
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
  });

  it("detach pause -> approve -> resume executes a policy-gated tool with ToolService.execute and zero ToolApprovalGate", async () => {
    const executedArgs: unknown[] = [];
    const detachPolicy = { mode: "detach" as const, tools: new Set(["code-execute"]) };

    const resumed = await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        yield* ts.register(
          {
            name: "code-execute",
            description: "Execute code",
            parameters: [{ name: "code", type: "string", description: "code", required: true }],
            riskLevel: "high",
            timeoutMs: 5000,
            requiresApproval: true,
            source: "function",
          },
          (args) => Effect.sync(() => { executedArgs.push(args); return { stdout: "42" }; }),
        );
        const ctx = buildDetachCtx(ts, detachPolicy);
        const paused = yield* handleActing(
          baseState([{ id: "call-1", name: "code-execute", arguments: { code: "console.log(42)" } }]),
          ctx,
        );
        expect(paused.meta.terminatedBy).toBe("awaiting-approval");
        expect(executedArgs).toHaveLength(0);
        return yield* runApprovalResumeReentry({
          state: paused,
          effectiveInput: {
            ...ctx.input,
            approvalDecision: { gateId: paused.meta.awaitingApprovalFor!.gateId, status: "approved" },
          },
          currentContext: ctx,
        });
      }).pipe(
        Effect.provide(makeRealToolsLayer()),
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: detachPolicy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    expect(executedArgs).toEqual([{ code: "console.log(42)" }]);
    const obs = resumed.steps.find((s) => s.type === "observation");
    expect(obs?.metadata?.observationResult?.success).toBe(true);
    expect(obs?.content).toContain("42");
    expect(resumed.meta.approvalBypass).toBeUndefined();
  });

  it("denied resume does NOT execute the tool or grant pre-approval", async () => {
    const executedArgs: unknown[] = [];
    const detachPolicy = { mode: "detach" as const, tools: new Set(["code-execute"]) };

    const resumed = await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        yield* ts.register(
          {
            name: "code-execute",
            description: "Execute code",
            parameters: [{ name: "code", type: "string", description: "code", required: true }],
            riskLevel: "high",
            timeoutMs: 5000,
            requiresApproval: true,
            source: "function",
          },
          (args) => Effect.sync(() => { executedArgs.push(args); return { stdout: "nope" }; }),
        );
        const ctx = buildDetachCtx(ts, detachPolicy);
        const paused = yield* handleActing(
          baseState([{ id: "call-1", name: "code-execute", arguments: { code: "rm -rf" } }]),
          ctx,
        );
        return yield* runApprovalResumeReentry({
          state: paused,
          effectiveInput: {
            ...ctx.input,
            approvalDecision: { gateId: paused.meta.awaitingApprovalFor!.gateId, status: "denied", reason: "user denied" },
          },
          currentContext: ctx,
        });
      }).pipe(
        Effect.provide(makeRealToolsLayer()),
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: detachPolicy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    expect(executedArgs).toHaveLength(0);
    const obs = resumed.steps.find((s) => s.type === "observation");
    expect(obs?.content).toContain("denied");
  });

  it("unapproved call (no approvalBypass) still fails closed without ToolApprovalGate", async () => {
    const executedArgs: unknown[] = [];

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        yield* ts.register(
          {
            name: "code-execute",
            description: "Execute code",
            parameters: [{ name: "code", type: "string", description: "code", required: true }],
            riskLevel: "high",
            timeoutMs: 5000,
            requiresApproval: true,
            source: "function",
          },
          (args) => Effect.sync(() => { executedArgs.push(args); return { stdout: "nope" }; }),
        );
        return yield* handleActing(
          baseState([{ id: "call-1", name: "code-execute", arguments: { code: "1+1" } }]),
          buildDetachCtx(ts, undefined),
        );
      }).pipe(
        Effect.provide(makeRealToolsLayer()),
        Effect.provideService(RunEnvelope, buildRunEnvelope({})),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    expect(executedArgs).toHaveLength(0);
    const obs = result.steps.find((s) => s.type === "observation");
    expect(obs?.metadata?.observationResult?.success).toBe(false);
    expect(obs?.content).toContain("no ToolApprovalGate is provided");
  });

  it("P1-1: runApprovalResumeReentry does not fabricate workspaceRoot on session/global grants", async () => {
    const store = await Effect.runPromise(makeTrustGrantStore());
    const detachPolicy = { mode: "detach" as const, tools: new Set(["demo-write"]) };

    await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        yield* ts.register(
          {
            name: "demo-write",
            description: "Write demo",
            parameters: [{ name: "path", type: "string", description: "path", required: true }],
            riskLevel: "medium",
            timeoutMs: 5000,
            requiresApproval: true,
            source: "function",
          },
          () => Effect.succeed({ ok: true }),
        );
        const ctx = buildDetachCtx(ts, detachPolicy);
        const paused = yield* handleActing(
          baseState([{ id: "call-1", name: "demo-write", arguments: { path: "a.txt" } }]),
          ctx,
        );
        return yield* runApprovalResumeReentry({
          state: paused,
          effectiveInput: {
            ...ctx.input,
            agentId: "agent-1",
            sessionId: "sess-1",
            approvalDecision: {
              gateId: paused.meta.awaitingApprovalFor!.gateId,
              status: "approved",
              sessionId: "sess-1",
              grant: {
                scope: "session",
                scopeOwnerId: "sess-1",
                target: "tool:demo-write",
                effectCeiling: "write",
              },
            },
          },
          currentContext: ctx,
        });
      }).pipe(
        Effect.provide(makeRealToolsLayer()),
        Effect.provideService(TrustGrantStore, store),
        Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: detachPolicy })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );

    const grants = await Effect.runPromise(store.list());
    expect(grants).toHaveLength(1);
    expect(grants[0]?.scope).toBe("session");
    expect(grants[0]?.scopeOwnerId).toBe("sess-1");
    expect(grants[0]?.workspaceRoot).toBeUndefined();
  });
});
