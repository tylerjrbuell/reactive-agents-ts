/**
 * approval-prejudge.test.ts — detach mode asks `preJudge` before pausing.
 *
 * Drives `handleActing` with a detach-mode policy carrying a scripted
 * `preJudge` (no model calls). `approve` runs the call with no pause,
 * `deny` refuses it with the judge's reason, `escalate`/defect/timeout pause
 * for the human card, and a policy deny never reaches the judge.
 */
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { TextParseDriver, makeToolPolicyGateLayer, type ApprovalJudgedFact } from "@reactive-agents/tools";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { StepId } from "../../../src/types/step.js";
import type {
  PendingApproval,
  PreJudgeVerdict,
  ResolvedApprovalPolicy,
} from "../../../src/kernel/capabilities/act/approval-gate.js";

const judgment: ApprovalJudgedFact = {
  toolName: "risky-tool",
  effect: "write",
  tier: "system1",
  decision: "approve",
  rationale: "scripted",
  latencyMs: 1,
};

const call = (id: string, name: string) => ({ id, name, arguments: { input: id } });

function countingService(executed: string[]): Option.Option<ToolServiceInstance> {
  return Option.some({
    execute: (req) => Effect.sync(() => { executed.push(req.toolName); return { success: true, result: { ok: req.toolName } }; }),
    getTool: () => Effect.fail(new Error("no schema")),
    listTools: () => Effect.succeed([]),
  });
}

const stateWith = (calls: ReturnType<typeof call>[], meta: Record<string, unknown> = {}): KernelState => ({
  ...initialKernelState({ maxIterations: 3, strategy: "react-kernel", kernelType: "react", taskId: "prejudge" }),
  status: "acting",
  steps: [{ id: "t1" as StepId, type: "thought", content: "go", timestamp: new Date() }],
  meta: { pendingNativeToolCalls: calls, lastThought: "go", lastThinking: null, ...meta },
});

const ctxOf = (policy: ResolvedApprovalPolicy, executed: string[]): KernelContext => ({
  input: {
    task: "do the risky thing",
    availableToolSchemas: ["risky-tool", "other-tool", "plain"].map((name) => ({ name, description: name, parameters: [] })),
    approvalPolicy: policy,
  } as KernelContext["input"],
  profile: CONTEXT_PROFILES["mid"],
  compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
  toolService: countingService(executed),
  hooks: noopHooks,
  toolCallingDriver: new TextParseDriver(),
});

/** A judge that records who it was asked about and answers per tool name. */
const judgeOf = (asked: string[], answer: (p: PendingApproval) => Effect.Effect<PreJudgeVerdict, never>) =>
  (p: PendingApproval) => Effect.suspend(() => { asked.push(p.toolName); return answer(p); });

const run = (calls: ReturnType<typeof call>[], policy: ResolvedApprovalPolicy, meta: Record<string, unknown> = {}) => {
  const executed: string[] = [];
  return Effect.runPromise(
    handleActing(stateWith(calls, meta), ctxOf(policy, executed)).pipe(Effect.provide(TestLLMServiceLayer())),
  ).then((state) => ({ state, executed }));
};

const detach = (preJudge?: ResolvedApprovalPolicy["preJudge"], extra: Partial<ResolvedApprovalPolicy> = {}): ResolvedApprovalPolicy => ({
  mode: "detach",
  tools: new Set(["risky-tool"]),
  ...(preJudge ? { preJudge } : {}),
  ...extra,
});

const observations = (s: KernelState) => s.steps.filter((x) => x.type === "observation");

describe("detach gate asks preJudge before pausing", () => {
  it("approve: the call runs this round with no pause, and the observation carries the judgment", async () => {
    const asked: string[] = [];
    const { state, executed } = await run(
      [call("a", "risky-tool")],
      detach(judgeOf(asked, () => Effect.succeed({ verdict: "approve", judgment }))),
    );
    expect(asked).toEqual(["risky-tool"]);
    expect(executed).toEqual(["risky-tool"]);
    expect(state.meta.terminatedBy).not.toBe("awaiting-approval");
    expect(state.meta.awaitingApprovalFor).toBeUndefined();
    expect(observations(state).some((o) => o.metadata?.approvalJudged?.rationale === "scripted")).toBe(true);
  });

  it("deny: the call is refused with the judge's reason and nothing pauses", async () => {
    const { state, executed } = await run(
      [call("a", "risky-tool")],
      detach(judgeOf([], () => Effect.succeed({ verdict: "deny", reason: "writes outside workspace", judgment: { ...judgment, decision: "deny" } }))),
    );
    expect(executed).toEqual([]);
    expect(state.meta.awaitingApprovalFor).toBeUndefined();
    const obs = observations(state).map((o) => o.content).join("\n");
    expect(obs).toContain('Tool "risky-tool" was denied by the approval handler. Reason: writes outside workspace');
    expect(observations(state)[0]?.metadata?.approvalJudged?.decision).toBe("deny");
  });

  it("escalate: pauses for the human card, nothing executes", async () => {
    const { state, executed } = await run([call("a", "risky-tool")], detach(judgeOf([], () => Effect.succeed({ verdict: "escalate" }))));
    expect(executed).toEqual([]);
    expect(state.meta.terminatedBy).toBe("awaiting-approval");
    expect(state.meta.awaitingApprovalFor?.toolName).toBe("risky-tool");
    expect(observations(state)).toHaveLength(0);
  });

  it("judge defect pauses (fail-closed, never an auto-approve)", async () => {
    const { state, executed } = await run([call("a", "risky-tool")], detach(judgeOf([], () => Effect.die("judge crashed"))));
    expect(executed).toEqual([]);
    expect(state.meta.awaitingApprovalFor?.toolName).toBe("risky-tool");
  });

  it("judge slower than policy timeoutMs pauses", async () => {
    const { state, executed } = await run(
      [call("a", "risky-tool")],
      detach(judgeOf([], () => Effect.never), { timeoutMs: 20 }),
    );
    expect(executed).toEqual([]);
    expect(state.meta.awaitingApprovalFor?.toolName).toBe("risky-tool");
  });

  it("no preJudge: the first gated call pauses exactly as before", async () => {
    const { state, executed } = await run([call("a", "risky-tool")], detach());
    expect(executed).toEqual([]);
    expect(state.meta.terminatedBy).toBe("awaiting-approval");
    expect(state.meta.awaitingApprovalFor?.toolName).toBe("risky-tool");
  });

  it("approvalBypass (resume): the judge is not asked again and the call runs", async () => {
    const asked: string[] = [];
    const { state, executed } = await run(
      [call("a", "risky-tool")],
      detach(judgeOf(asked, () => Effect.succeed({ verdict: "escalate" }))),
      { approvalBypass: true },
    );
    expect(asked).toEqual([]);
    expect(executed).toEqual(["risky-tool"]);
    expect(state.meta.terminatedBy).not.toBe("awaiting-approval");
  });

  it("an ungated call never reaches the judge", async () => {
    const asked: string[] = [];
    const { executed } = await run([call("a", "other-tool")], detach(judgeOf(asked, () => Effect.succeed({ verdict: "escalate" }))));
    expect(asked).toEqual([]);
    expect(executed).toEqual(["other-tool"]);
  });

  it("a policy deny never reaches the judge (it flows on and is refused by dispatch)", async () => {
    const asked: string[] = [];
    const executed: string[] = [];
    const policy = detach(judgeOf(asked, () => Effect.succeed({ verdict: "approve" })), { tools: new Set<string>() });
    const state = await Effect.runPromise(
      handleActing(stateWith([call("a", "plain")]), ctxOf(policy, executed)).pipe(
        Effect.provide(makeToolPolicyGateLayer({ rules: { plain: { action: "deny", reason: "no plain today" } } })),
        Effect.provide(TestLLMServiceLayer()),
      ),
    );
    expect(asked).toEqual([]);
    expect(state.meta.awaitingApprovalFor).toBeUndefined();
  });

  describe("batch ordering", () => {
    const byTool = (answers: Record<string, PreJudgeVerdict>) => (p: PendingApproval) =>
      Effect.succeed(answers[`${(p.args as { input: string }).input}`] ?? { verdict: "escalate" as const });

    it("a judge-approved call ahead of an escalated one runs; then the run pauses on the escalated call", async () => {
      const asked: string[] = [];
      const policy = detach(judgeOf(asked, byTool({ a: { verdict: "approve", judgment }, b: { verdict: "escalate" } })));
      const { state, executed } = await run([call("a", "risky-tool"), call("b", "risky-tool"), call("c", "risky-tool")], policy);
      expect(asked).toEqual(["risky-tool", "risky-tool"]);
      expect(executed).toEqual(["risky-tool"]);
      expect(state.meta.terminatedBy).toBe("awaiting-approval");
      expect(state.meta.awaitingApprovalFor?.args).toEqual({ input: "b" });
      expect(observations(state)).toHaveLength(1);
    });

    it("a judge-denied call ahead of an escalated one is refused this round, not re-run on resume", async () => {
      const policy = detach(judgeOf([], byTool({ a: { verdict: "deny", reason: "nope" }, b: { verdict: "escalate" } })));
      const { state, executed } = await run([call("a", "risky-tool"), call("b", "risky-tool")], policy);
      expect(executed).toEqual([]);
      expect(observations(state).map((o) => o.content).join("\n")).toContain("Reason: nope");
      expect(state.meta.awaitingApprovalFor?.args).toEqual({ input: "b" });
    });

    it("all approved: every call runs, no pause", async () => {
      const policy = detach(judgeOf([], () => Effect.succeed({ verdict: "approve" })));
      const { state, executed } = await run([call("a", "risky-tool"), call("b", "risky-tool")], policy);
      expect(executed).toEqual(["risky-tool", "risky-tool"]);
      expect(state.meta.awaitingApprovalFor).toBeUndefined();
    });
  });
});
