// Run: bun test packages/reasoning/src/kernel/capabilities/act/approval-validate-first.test.ts --timeout 15000
//
// Tool input validation must run BEFORE approval gating and ToolPolicyGate so
// empty `{}` or schema-invalid calls return a crisp 1-line validation refusal
// instead of pausing or denying at ToolPolicyGate, while valid calls still
// enforce Safe Floor and genuine policy deny / require-approval.
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { makeTrustGrantStoreLayer } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import {
  TextParseDriver,
  ToolPolicyGate,
  makeToolPolicyGateLayer,
  resolvePosturePolicyConfig,
  shellExecuteTool,
  type ToolDefinition,
  type ToolPolicyConfig,
} from "@reactive-agents/tools";
import { handleActing } from "./act.js";
import {
  firstDetachGatedCall,
  preflightGatedCall,
  resolveBlockApproval,
  type PendingApproval,
  type ResolvedApprovalPolicy,
} from "./approval-gate.js";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../context/context-profile.js";
import { RunEnvelope, buildRunEnvelope } from "../../envelope/run-envelope.js";
import type { StepId } from "../../../types/step.js";

const shellDef: ToolDefinition = {
  ...shellExecuteTool,
  requiresApproval: true,
};

const unrestrictedShellDef: ToolDefinition = {
  ...shellDef,
  preflight: undefined,
};

function makeToolService(
  executed: string[] = [],
  def: ToolDefinition = shellDef,
): Option.Option<ToolServiceInstance> {
  return Option.some({
    execute: (req) =>
      Effect.sync(() => {
        executed.push(`${req.toolName}:${JSON.stringify(req.arguments)}`);
        return { success: true, result: "ok" };
      }),
    getTool: (name) =>
      name === "shell-execute"
        ? Effect.succeed({ ...def, parameters: [...def.parameters] })
        : Effect.fail(new Error(`unknown tool: ${name}`)),
    listTools: () => Effect.succeed([{ name: "shell-execute" }]),
  });
}

/** Wraps a real ToolPolicyGate layer to count every `inspect` / `evaluate` call. */
function makeSpyPolicyGateLayer(
  config: ToolPolicyConfig,
  spy: { inspectCalls: number; evaluateCalls: number },
): Layer.Layer<ToolPolicyGate> {
  return Layer.effect(
    ToolPolicyGate,
    Effect.gen(function* () {
      const inner = yield* ToolPolicyGate;
      const wrapped: typeof inner = {
        ...inner,
        evaluate: (req) =>
          Effect.sync(() => {
            spy.evaluateCalls += 1;
          }).pipe(Effect.andThen(inner.evaluate(req))),
        inspect: inner.inspect
          ? (req) =>
              Effect.sync(() => {
                spy.inspectCalls += 1;
              }).pipe(Effect.andThen(inner.inspect!(req)))
          : undefined,
      };
      return wrapped;
    }),
  ).pipe(Layer.provide(makeToolPolicyGateLayer(config)));
}

const makeKernelState = (
  calls: readonly { id: string; name: string; arguments: Record<string, unknown> }[],
): KernelState => ({
  ...initialKernelState({ maxIterations: 3, strategy: "react-kernel", kernelType: "react", taskId: "val-first" }),
  status: "acting",
  steps: [{ id: "thought-1" as StepId, type: "thought", content: "go", timestamp: new Date() }],
  meta: { pendingNativeToolCalls: calls, lastThought: "go", lastThinking: null },
});

const runActing = (
  calls: readonly { id: string; name: string; arguments: Record<string, unknown> }[],
  policy: ResolvedApprovalPolicy,
  ts: Option.Option<ToolServiceInstance>,
  gateLayer: Layer.Layer<ToolPolicyGate>,
) =>
  Effect.runPromise(
    handleActing(makeKernelState(calls), {
      input: {
        task: "t",
        availableToolSchemas: [
          {
            name: shellDef.name,
            description: shellDef.description,
            parameters: [...shellDef.parameters],
          },
        ],
        approvalPolicy: policy,
      } as KernelContext["input"],
      profile: CONTEXT_PROFILES["mid"],
      compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
      toolService: ts,
      memoryService: Option.none(),
      hooks: noopHooks,
      toolCallingDriver: new TextParseDriver(),
    }).pipe(
      Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: policy })),
      Effect.provide(gateLayer),
      Effect.provide(TestLLMServiceLayer()),
    ),
  );

describe("approval-gate validate-first — empty {} and schema-invalid calls", () => {
  it("resolveBlockApproval: {} empty args returns crisp 1-line validation refusal without invoking ToolPolicyGate or onApprove", async () => {
    const spy = { inspectCalls: 0, evaluateCalls: 0 };
    const asked: PendingApproval[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["shell-execute"]),
      decide: (p) =>
        Effect.sync(() => {
          asked.push(p);
          return { approve: true };
        }),
    };

    const out = await Effect.runPromise(
      resolveBlockApproval("shell-execute", {}, policy, {
        iteration: 0,
        toolService: makeToolService(),
      }).pipe(
        Effect.provide(
          makeSpyPolicyGateLayer({ rules: { "shell-execute": { action: "deny", reason: "blocked" } } }, spy),
        ),
      ),
    );

    expect(out.gated).toBe(true);
    expect(out.gated && out.approved).toBe(false);
    if (out.gated && !out.approved) {
      expect(out.message).toContain('Missing required parameter "command"');
      expect(out.message).not.toContain("\n");
      expect(out.verdict).toBeUndefined();
    }
    expect(spy.inspectCalls).toBe(0);
    expect(spy.evaluateCalls).toBe(0);
    expect(asked).toEqual([]);
  });

  it("resolveBlockApproval: schema-invalid args (wrong type) returns crisp 1-line validation refusal without invoking ToolPolicyGate or onApprove", async () => {
    const spy = { inspectCalls: 0, evaluateCalls: 0 };
    const asked: PendingApproval[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["shell-execute"]),
      decide: (p) =>
        Effect.sync(() => {
          asked.push(p);
          return { approve: true };
        }),
    };

    const out = await Effect.runPromise(
      resolveBlockApproval("shell-execute", { command: 12345 }, policy, {
        iteration: 0,
        toolService: makeToolService(),
      }).pipe(
        Effect.provide(
          makeSpyPolicyGateLayer({ rules: { "shell-execute": { action: "require-approval" } } }, spy),
        ),
      ),
    );

    expect(out.gated).toBe(true);
    expect(out.gated && out.approved).toBe(false);
    if (out.gated && !out.approved) {
      expect(out.message).toContain('Parameter "command" expected string, got number');
      expect(out.message).not.toContain("\n");
    }
    expect(spy.inspectCalls).toBe(0);
    expect(asked).toEqual([]);
  });

  it("preflightGatedCall: {} empty args returns crisp 1-line validation refusal before ToolPolicyGate even under deny policy", async () => {
    const spy = { inspectCalls: 0, evaluateCalls: 0 };
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["shell-execute"]),
    };

    const refusal = await Effect.runPromise(
      preflightGatedCall(makeToolService(), "shell-execute", {}, policy, 0).pipe(
        Effect.provide(
          makeSpyPolicyGateLayer({ rules: { "shell-execute": { action: "deny", reason: "nope" } } }, spy),
        ),
      ),
    );

    expect(refusal).toBeDefined();
    expect(refusal).toContain('Missing required parameter "command"');
    expect(refusal).not.toContain("\n");
    expect(spy.inspectCalls).toBe(0);
  });

  it("firstDetachGatedCall: skips {} empty-arg calls without invoking ToolPolicyGate, pauses on subsequent valid gated call", async () => {
    const spy = { inspectCalls: 0, evaluateCalls: 0 };
    const policy: ResolvedApprovalPolicy = {
      mode: "detach",
      tools: new Set(["shell-execute"]),
    };
    const invalidCall = { name: "shell-execute", arguments: {} };
    const validCall = { name: "shell-execute", arguments: { command: "echo hi" } };

    const onlyInvalid = await Effect.runPromise(
      firstDetachGatedCall([invalidCall], policy, 0, makeToolService()).pipe(
        Effect.provide(makeSpyPolicyGateLayer({ rules: { "shell-execute": { action: "require-approval" } } }, spy)),
      ),
    );
    expect(onlyInvalid).toBeUndefined();
    expect(spy.inspectCalls).toBe(0);

    const mixed = await Effect.runPromise(
      firstDetachGatedCall([invalidCall, validCall], policy, 0, makeToolService()).pipe(
        Effect.provide(makeSpyPolicyGateLayer({ rules: { "shell-execute": { action: "require-approval" } } }, spy)),
      ),
    );
    expect(mixed?.arguments).toEqual({ command: "echo hi" });
    expect(spy.inspectCalls).toBe(1);
  });

  it("handleActing (block mode): {} empty-arg call returns 1-line validation ToolResult without ToolPolicyGate, onApprove, or execution", async () => {
    const spy = { inspectCalls: 0, evaluateCalls: 0 };
    const executed: string[] = [];
    const asked: PendingApproval[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set(["shell-execute"]),
      decide: (p) =>
        Effect.sync(() => {
          asked.push(p);
          return { approve: true };
        }),
    };

    const out = await runActing(
      [{ id: "c1", name: "shell-execute", arguments: {} }],
      policy,
      makeToolService(executed),
      makeSpyPolicyGateLayer({ rules: { "shell-execute": { action: "deny", reason: "policy deny" } } }, spy),
    );

    const obs = out.steps.filter((s) => s.type === "observation");
    expect(obs).toHaveLength(1);
    expect(obs[0]!.content).toContain('Missing required parameter "command"');
    expect(obs[0]!.content).not.toContain("\n");
    expect(obs[0]!.metadata?.observationResult?.success).toBe(false);
    expect(spy.inspectCalls).toBe(0);
    expect(asked).toEqual([]);
    expect(executed).toEqual([]);
  });

  it("handleActing (detach mode): {} empty-arg call does not pause and returns crisp 1-line validation ToolResult", async () => {
    const spy = { inspectCalls: 0, evaluateCalls: 0 };
    const executed: string[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "detach",
      tools: new Set(["shell-execute"]),
    };

    const out = await runActing(
      [{ id: "c1", name: "shell-execute", arguments: {} }],
      policy,
      makeToolService(executed),
      makeSpyPolicyGateLayer({ rules: { "shell-execute": { action: "require-approval" } } }, spy),
    );

    expect(out.meta.terminatedBy).not.toBe("awaiting-approval");
    expect(out.meta.awaitingApprovalFor).toBeUndefined();
    expect(executed).toEqual([]);
    const obs = out.steps.filter((s) => s.type === "observation");
    expect(obs).toHaveLength(1);
    expect(obs[0]!.content).toContain('Missing required parameter "command"');
    expect(obs[0]!.content).not.toContain("\n");
    expect(obs[0]!.metadata?.observationResult?.success).toBe(false);
  });
});

describe("approval-gate validate-first — valid calls still enforce Safe Floor and ToolPolicyGate", () => {
  it("valid destructive shell call still enforces Safe Floor in block mode", async () => {
    const asked: PendingApproval[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set<string>(),
      decide: (p) =>
        Effect.sync(() => {
          asked.push(p);
          return { approve: false, reason: "human denied destructive" };
        }),
    };

    const out = await Effect.runPromise(
      resolveBlockApproval("shell-execute", { command: "rm -rf /tmp/foo" }, policy, {
        iteration: 0,
        toolService: makeToolService([], unrestrictedShellDef),
      }).pipe(
        Effect.provide(
          makeToolPolicyGateLayer(resolvePosturePolicyConfig("auto", { allowWorkspaceWrites: true })).pipe(
            Layer.provide(makeTrustGrantStoreLayer()),
          ),
        ),
      ),
    );

    expect(asked).toHaveLength(1);
    expect(asked[0]!.safeFloor).toBe(true);
    expect(out).toMatchObject({
      gated: true,
      approved: false,
      verdict: { action: "require-approval", safeFloor: true },
    });
  });

  it("valid call still enforces genuine ToolPolicyGate deny and require-approval", async () => {
    const asked: PendingApproval[] = [];
    const policy: ResolvedApprovalPolicy = {
      mode: "block",
      tools: new Set<string>(),
      decide: (p) =>
        Effect.sync(() => {
          asked.push(p);
          return { approve: true };
        }),
    };

    const denied = await Effect.runPromise(
      resolveBlockApproval("shell-execute", { command: "ls" }, policy, {
        iteration: 0,
        toolService: makeToolService(),
      }).pipe(
        Effect.provide(
          makeToolPolicyGateLayer({ rules: { "shell-execute": { action: "deny", reason: "forbidden" } } }),
        ),
      ),
    );
    expect(asked).toEqual([]);
    expect(denied).toMatchObject({
      gated: true,
      approved: false,
      verdict: { action: "deny", kind: "policy-denied" },
    });
    expect(denied.gated && !denied.approved && denied.message).toContain("forbidden");

    const approved = await Effect.runPromise(
      resolveBlockApproval("shell-execute", { command: "ls" }, policy, {
        iteration: 0,
        toolService: makeToolService(),
      }).pipe(
        Effect.provide(
          makeToolPolicyGateLayer({ rules: { "shell-execute": { action: "require-approval" } } }),
        ),
      ),
    );
    expect(asked).toHaveLength(1);
    expect(approved).toMatchObject({
      gated: true,
      approved: true,
      verdict: { action: "require-approval", source: "policy-gate" },
    });
  });

  it("handleActing (detach mode): valid destructive shell call still pauses with Safe Floor", async () => {
    const policy: ResolvedApprovalPolicy = {
      mode: "detach",
      tools: new Set<string>(),
    };

    const out = await runActing(
      [{ id: "c1", name: "shell-execute", arguments: { command: "rm -rf /tmp/foo" } }],
      policy,
      makeToolService([], unrestrictedShellDef),
      makeToolPolicyGateLayer(resolvePosturePolicyConfig("auto", { allowWorkspaceWrites: true })).pipe(
        Layer.provide(makeTrustGrantStoreLayer()),
      ),
    );

    expect(out.meta.terminatedBy).toBe("awaiting-approval");
    expect(out.meta.awaitingApprovalFor?.toolName).toBe("shell-execute");
    expect(out.meta.awaitingApprovalFor?.args).toEqual({ command: "rm -rf /tmp/foo" });
  });
});
