/**
 * approval-prejudge.test.ts — detach mode asks `preJudge` before pausing.
 *
 * Drives `handleActing` with a detach-mode policy carrying a scripted
 * `preJudge` (no model calls). `approve` runs the call with no pause,
 * `deny` refuses it with the judge's reason, `escalate`/defect/timeout pause
 * for the human card, and a policy deny never reaches the judge.
 *
 * The last block runs the whole kernel loop with a durable run controller and
 * the real `answer-for-me` cascade over a stubbed judge service: the judge's
 * answer on a pause is one `approval-judged` run-ledger entry, in the paused
 * checkpoint, on the live event, and still there once after a resume.
 */
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { EventBus, EventBusLive, rootContext, type RunControllerLike } from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { makeJudgmentServiceLive, type JudgmentBackend } from "@reactive-agents/judgment";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import {
  REQUEST_USER_INPUT_TOOL_NAME,
  TextParseDriver,
  evaluateAnswerForMe,
  makeToolPolicyGateLayer,
  type AnswerForMeOptions,
  type ApprovalJudgedFact,
} from "@reactive-agents/tools";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { reactKernel } from "../../../src/kernel/loop/react-kernel.js";
import { runKernel } from "../../../src/kernel/loop/runner.js";
import { deserializeKernelState } from "../../../src/kernel/state/kernel-codec.js";
import { makeKernelInput, makeKernelRunOptions } from "../../../src/testing/kernel-fixtures.js";
import { mockToolServiceLayer } from "../../../src/testing/tool-service-mock.js";
import type { ApprovalJudgedEntry } from "../../../src/kernel/ledger/run-ledger.js";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelInput,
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

// RED-ON-CUT: drop the `recordPausedJudgment` line in act.ts and every pause
// case below goes red (no entry); return the bare `{ verdict: "escalate" }`
// from `askJudge` and the kernel-timeout and defect cases go red.
describe("the judge's answer on a paused call is one run-ledger entry", () => {
  const TASK_ID = "judge-trail";
  type Verdict = "approve" | "deny" | "escalate-to-human";

  const judged = (ledger: KernelState["ledger"]): readonly ApprovalJudgedEntry[] =>
    (ledger ?? []).filter((e): e is ApprovalJudgedEntry => e.kind === "approval-judged");

  /** The runtime's `preJudge` (run-envelope-config.ts) over a stubbed judge backend. */
  const cascade = (evaluate: JudgmentBackend["evaluate"], options: AnswerForMeOptions = {}) => {
    const layer = makeJudgmentServiceLive({ name: "stub-judge", evaluate });
    return (p: PendingApproval): Effect.Effect<PreJudgeVerdict, never> =>
      evaluateAnswerForMe({ toolName: p.toolName, arguments: p.args, resolvedEffect: p.effect ?? "unknown" }, options).pipe(
        Effect.map((o): PreJudgeVerdict => ({
          verdict: o.judgment.decision === "escalate-to-human" ? "escalate" : o.approve ? "approve" : "deny",
          ...(o.reason !== undefined ? { reason: o.reason } : {}),
          judgment: o.judgment,
        })),
        Effect.provide(layer),
      );
  };

  const says = (value: Verdict, confidence = 0.95): JudgmentBackend["evaluate"] => () =>
    Effect.succeed({
      verdict: { kind: "choice", value, probabilities: { [value]: confidence }, confidence, calibrated: true },
    });

  const riskyCall = (id: string) => ({ name: "risky-tool", args: { input: id } });

  /** One whole kernel run with a durable controller; returns what it left behind. */
  const runLoop = async (policy: ResolvedApprovalPolicy, turns: TestTurn[], overrides: Partial<KernelInput> = {}) => {
    const executed: string[] = [];
    const checkpoints: string[] = [];
    const announced: Record<string, unknown>[] = [];
    const controller: RunControllerLike = {
      checkpoint: () => Promise.resolve(undefined),
      onCheckpoint: (serialized: string) => { checkpoints.push(serialized); },
    };
    const parameters = [{ name: "input", type: "string", description: "input", required: true }];
    const tools = mockToolServiceLayer({
      execute: (req: { toolName: string; arguments?: { input?: string } }) =>
        Effect.sync(() => { executed.push(String(req.arguments?.input)); return { success: true, result: "done" }; }),
      getTool: (name: string) => Effect.succeed({ name, description: name, parameters }),
    });
    const state = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("LedgerEntryAppended", (ev) =>
          Effect.sync(() => {
            // A resume republishes the restored ledger once, flagged: not a new fact.
            if (ev.restored !== true) announced.push(...ev.entries.filter((e) => e.kind === "approval-judged"));
          }));
        return yield* runKernel(
          reactKernel,
          makeKernelInput({
            task: "Do the risky thing.",
            availableToolSchemas: [{ name: "risky-tool", description: "risky", parameters }],
            approvalPolicy: policy,
            ...overrides,
          }),
          makeKernelRunOptions({ maxIterations: 5, taskId: TASK_ID }),
        );
      }).pipe(
        withRunScope(rootContext(TASK_ID, "agent"), bindRun(runControllerSlot, controller)),
        Effect.provide(Layer.mergeAll(TestLLMServiceLayer(turns), tools, EventBusLive)),
      ),
    );
    return { state, executed, checkpoints, announced };
  };

  const pauseCases: ReadonlyArray<{
    readonly name: string;
    readonly policy: () => ResolvedApprovalPolicy;
    readonly rationale: RegExp;
    readonly model?: string;
    readonly confidence?: number;
    readonly minLatencyMs?: number;
  }> = [
    {
      name: "the judge escalates",
      policy: () => detach(cascade(says("escalate-to-human"))),
      rationale: /escalated "risky-tool"/, model: "stub-judge", confidence: 0.95,
    },
    {
      name: "the judge is not sure enough",
      policy: () => detach(cascade(says("approve", 0.3))),
      rationale: /low confidence \(0\.30 < 0\.70\)/, model: "stub-judge", confidence: 0.3,
    },
    {
      name: "the judge hits its own deadline",
      policy: () => detach(cascade(() => Effect.never, { timeoutMs: 20 })),
      rationale: /timed out after 20ms/, model: "stub-judge", minLatencyMs: 15,
    },
    {
      name: "the judge service crashes",
      policy: () => detach(cascade(() => Effect.die("backend crashed"))),
      rationale: /judge defect .*backend crashed/s, model: "stub-judge",
    },
    {
      name: "the judge outlasts the policy timeoutMs",
      policy: () => detach(cascade(() => Effect.never), { timeoutMs: 20, answerForMe: { model: "jev-small" } }),
      rationale: /no answer within 20ms/, model: "jev-small", minLatencyMs: 15,
    },
    {
      name: "the pre-pause judge itself crashes",
      policy: () => detach(() => Effect.die("judge crashed")),
      rationale: /failed.*judge crashed/s,
    },
    {
      name: "the judge escalates and says nothing",
      policy: () => detach(() => Effect.succeed({ verdict: "escalate" })),
      rationale: /gave no rationale/,
    },
  ];

  for (const c of pauseCases) {
    it(`${c.name}: paused, one entry in the ledger, the checkpoint and the live event`, async () => {
      const { state, executed, checkpoints, announced } = await runLoop(c.policy(), [{ toolCall: riskyCall("a") }]);
      expect(state.meta.terminatedBy).toBe("awaiting-approval");
      expect(executed).toEqual([]);

      const entries = judged(state.ledger);
      expect(entries).toHaveLength(1);
      const entry = entries[0]!;
      expect(entry).toMatchObject({ toolName: "risky-tool", tier: "system1", decision: "escalate-to-human" });
      expect(entry.rationale).toMatch(c.rationale);
      expect(entry.model).toBe(c.model);
      expect(entry.confidence).toBe(c.confidence);
      expect(entry.latencyMs).toBeGreaterThanOrEqual(c.minLatencyMs ?? 0);

      expect(judged(deserializeKernelState(checkpoints.at(-1)!).ledger)).toEqual([entry]);
      expect(announced).toEqual([{ ...entry }]);
    });
  }

  it("no judge: a pause writes no entry", async () => {
    const { state } = await runLoop(detach(), [{ toolCall: riskyCall("a") }]);
    expect(state.meta.terminatedBy).toBe("awaiting-approval");
    expect(judged(state.ledger)).toEqual([]);
  });

  for (const [verdict, ran] of [["approve", ["a"]], ["deny", []]] as const) {
    it(`${verdict}: no pause, and still one entry`, async () => {
      const { state, executed, announced } = await runLoop(detach(cascade(says(verdict))), [
        { toolCall: riskyCall("a") },
        { text: "FINAL ANSWER: finished." },
      ]);
      expect(state.meta.terminatedBy).not.toBe("awaiting-approval");
      expect(executed).toEqual([...ran]);
      expect(judged(state.ledger).map((e) => e.decision)).toEqual([verdict]);
      expect(announced).toHaveLength(1);
    });
  }

  it("a call approved ahead of the escalated one runs, then the run pauses: one entry per judged call, same iteration", async () => {
    const perCall: JudgmentBackend["evaluate"] = (input) => {
      const id = (input.state as { arguments: { input: string } }).arguments.input;
      return says(id === "a" ? "approve" : "escalate-to-human")(input);
    };
    const { state, executed, checkpoints, announced } = await runLoop(detach(cascade(perCall)), [
      { toolCalls: [riskyCall("a"), riskyCall("b"), riskyCall("c")] },
    ]);
    expect(executed).toEqual(["a"]);
    expect(state.meta.awaitingApprovalFor?.args).toEqual({ input: "b" });
    const entries = judged(state.ledger);
    expect(entries.map((e) => e.decision).sort()).toEqual(["approve", "escalate-to-human"]);
    expect(new Set(entries.map((e) => e.iteration)).size).toBe(1);
    expect(judged(deserializeKernelState(checkpoints.at(-1)!).ledger)).toEqual([...entries]);
    expect(announced).toHaveLength(2);
  });

  it("the round pauses on a user question ahead of the escalated call: the answer is still recorded", async () => {
    const context = ctxOf(detach(cascade(says("escalate-to-human"))), []);
    const ask = {
      id: "q",
      name: REQUEST_USER_INPUT_TOOL_NAME,
      arguments: { kind: "choice", prompt: "Which one?", schema: { options: ["x", "y"] } },
    };
    const start = stateWith([call("b", "risky-tool")]);
    const state = await Effect.runPromise(
      handleActing(
        { ...start, meta: { ...start.meta, pendingNativeToolCalls: [ask, call("b", "risky-tool")] } },
        { ...context, input: { ...context.input, metaTools: { userInteraction: true } } },
      ).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    expect(state.meta.terminatedBy).toBe("awaiting-interaction");
    expect(judged(state.ledger).map((e) => e.decision)).toEqual(["escalate-to-human"]);
  });

  for (const status of ["approved", "denied"] as const) {
    it(`resumed from the checkpoint and ${status}: the entry is still there once, and the judge is not asked again`, async () => {
      let asks = 0;
      const policy = detach(cascade((input) => { asks++; return says("escalate-to-human")(input); }));
      const paused = await runLoop(policy, [{ toolCall: riskyCall("a") }]);
      const restored = deserializeKernelState(paused.checkpoints.at(-1)!);
      const resumed = await runLoop(policy, [{ text: "FINAL ANSWER: finished." }], {
        resumeState: restored,
        approvalDecision: { gateId: restored.meta.awaitingApprovalFor!.gateId, status },
      });
      expect(resumed.state.status).toBe("done");
      expect(resumed.state.meta.terminatedBy).not.toBe("awaiting-approval");
      expect(resumed.executed).toEqual(status === "approved" ? ["a"] : []);
      expect(judged(paused.state.ledger)).toHaveLength(1);
      expect(judged(resumed.state.ledger)).toEqual([...judged(paused.state.ledger)]);
      expect(resumed.announced).toEqual([]);
      expect(asks).toBe(1);
    });
  }
});
