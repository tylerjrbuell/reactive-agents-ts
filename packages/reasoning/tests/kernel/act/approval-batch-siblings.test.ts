// Run: bun test packages/reasoning/tests/kernel/act/approval-batch-siblings.test.ts --timeout 20000
/**
 * approval-batch-siblings.test.ts — a detach-mode pause keeps the rest of its
 * tool batch.
 *
 * QA round 6 (trace 01MAPX16KTQBK9K1F171ZNV64N): the model emitted
 * [load_mcp_server, cortex(gated)], the run paused for `cortex`, and
 * `load_mcp_server` never ran, before or after the approval.
 *
 * Every case drives the whole kernel loop across legs. The checkpoints go
 * through the codec into a map keyed like the run store (same key overwrites,
 * the highest key wins), so a resume sees exactly what a durable run restores.
 *
 * Calls named "gated*" go to the gated tool, the others to a free one.
 *
 * RED-ON-CUT: return `runnable: []` from the no-judge path of `gateDetachRound`
 * and the calls ahead are lost; drop `held` in `awaitingApprovalState` and the
 * calls behind are lost; make `boundedIteration`
 * (loop/budget-answer-turn.ts) return `state.iteration` and the iteration-cap
 * cases go red; make `withoutFinalAnswer` the identity and the final-answer
 * cases go red.
 */
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import {
  EventBusLive,
  HarnessPipeline,
  RegistrationHarness,
  rootContext,
  type RunControllerLike,
} from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import { resolveHarnessConfig } from "../../../src/harness-config.js";
import type { ResolvedApprovalPolicy } from "../../../src/kernel/capabilities/act/approval-gate.js";
import { reactKernel } from "../../../src/kernel/loop/react-kernel.js";
import { runApprovalResumeReentry } from "../../../src/kernel/loop/runner-resume-reentry.js";
import { runKernel } from "../../../src/kernel/loop/runner.js";
import { deserializeKernelState } from "../../../src/kernel/state/kernel-codec.js";
import type { KernelInput, KernelState } from "../../../src/kernel/state/kernel-state.js";
import {
  makeKernelContext,
  makeKernelInput,
  makeKernelRunOptions,
  makeKernelState,
} from "../../../src/testing/kernel-fixtures.js";
import { mockToolServiceLayer } from "../../../src/testing/tool-service-mock.js";

const TASK_ID = "batch-siblings";
const GATED = "risky-tool";
const FREE = "plain-tool";
const FINAL_ANSWER = "final-answer";

type Status = "approved" | "denied";

const parameters = [{ name: "input", type: "string", description: "input", required: true }];
const toolNameOf = (label: string) => (label.startsWith("gated") ? GATED : FREE);
const batch = (...labels: string[]): TestTurn => ({
  toolCalls: labels.map((label) =>
    label === FINAL_ANSWER
      ? { id: "id-final", name: FINAL_ANSWER, args: { output: "written before the decision", format: "text", summary: "early" } }
      : { id: `id-${label}`, name: toolNameOf(label), args: { input: label } },
  ),
});
const ANSWER: TestTurn = { text: "FINAL ANSWER: finished after the decision." };

const detach = (extra: Partial<ResolvedApprovalPolicy> = {}): ResolvedApprovalPolicy => ({
  mode: "detach",
  tools: new Set([GATED]),
  ...extra,
});

/** One durable run: every leg shares the executed list and the checkpoint rows. */
function durableRun(options: { maxIterations?: number; policy?: ResolvedApprovalPolicy } = {}) {
  const executed: string[] = [];
  const rows = new Map<number, string>();
  const controller: RunControllerLike = {
    checkpoint: () => Promise.resolve(undefined),
    onCheckpoint: (serialized: string, iteration: number) => { rows.set(iteration, serialized); },
  };
  const tools = mockToolServiceLayer({
    execute: (req: { toolName: string; arguments?: { input?: string } }) =>
      Effect.sync(() => { executed.push(String(req.arguments?.input)); return { success: true, result: "done" }; }),
    getTool: (name: string) => Effect.succeed({ name, description: name, parameters }),
  });
  const latest = (): KernelState => deserializeKernelState(rows.get(Math.max(...rows.keys()))!);
  const leg = (turns: TestTurn[], overrides: Partial<KernelInput> = {}): Promise<KernelState> =>
    Effect.runPromise(
      runKernel(
        reactKernel,
        makeKernelInput({
          task: "Do the listed things.",
          availableToolSchemas: [
            { name: GATED, description: "risky", parameters },
            { name: FREE, description: "plain", parameters },
          ],
          approvalPolicy: options.policy ?? detach(),
          ...overrides,
        }),
        makeKernelRunOptions({ maxIterations: options.maxIterations ?? 8, taskId: TASK_ID }),
      ).pipe(
        withRunScope(rootContext(TASK_ID, "agent"), bindRun(runControllerSlot, controller)),
        Effect.provide(Layer.mergeAll(TestLLMServiceLayer(turns), tools, EventBusLive)),
      ),
    );
  const decide = (status: Status, turns: TestTurn[], overrides: Partial<KernelInput> = {}) => {
    const resumeState = latest();
    return leg(turns, {
      resumeState,
      approvalDecision: { gateId: resumeState.meta.awaitingApprovalFor!.gateId, status },
      ...overrides,
    });
  };
  return { executed, latest, leg, decide };
}

const pausedOn = (state: KernelState): unknown => {
  expect(state.meta.terminatedBy).toBe("awaiting-approval");
  return state.meta.awaitingApprovalFor?.args;
};

const expectFinished = (state: KernelState) => {
  expect(state.status).toBe("done");
  expect(state.meta.terminatedBy).not.toBe("awaiting-approval");
  expect(state.meta.pendingNativeToolCalls ?? []).toEqual([]);
};

/** The tool calls of the thread, in order; each one has exactly one result, right after its turn. */
const pairedCalls = (state: KernelState): string[] => {
  const labels: string[] = [];
  const resultIds = state.messages.flatMap((m) => (m.role === "tool_result" ? [m.toolCallId] : []));
  const callIds: string[] = [];
  for (const m of state.messages) {
    if (m.role !== "assistant") continue;
    for (const c of m.toolCalls ?? []) {
      callIds.push(c.id);
      labels.push(String((c.arguments as { input?: string }).input ?? c.name));
    }
  }
  expect(new Set(callIds).size).toBe(callIds.length);
  expect(resultIds).toEqual(callIds);
  return labels;
};

describe("a detach-mode pause keeps the other calls of its batch", () => {
  for (const status of ["approved", "denied"] as const) {
    it(`[ok, gated, ok2], ${status}: ok runs before the pause, ok2 after the decision`, async () => {
      const run = durableRun();
      const paused = await run.leg([batch("ok", "gated", "ok2")]);
      expect(pausedOn(paused)).toEqual({ input: "gated" });
      expect(run.executed).toEqual(["ok"]);

      const done = await run.decide(status, [ANSWER]);
      expect(run.executed).toEqual(status === "approved" ? ["ok", "gated", "ok2"] : ["ok", "ok2"]);
      expectFinished(done);
      expect(pairedCalls(done)).toEqual(["ok", "gated", "ok2"]);
    });
  }

  for (const second of ["approved", "denied"] as const) {
    it(`[gated1, ok, gated2]: approving gated1 does not run gated2, which pauses again and is ${second}`, async () => {
      const run = durableRun();
      const first = await run.leg([batch("gated1", "ok", "gated2")]);
      expect(pausedOn(first)).toEqual({ input: "gated1" });
      expect(run.executed).toEqual([]);

      const again = await run.decide("approved", [ANSWER]);
      expect(pausedOn(again)).toEqual({ input: "gated2" });
      expect(run.executed).toEqual(["gated1", "ok"]);
      const stored = run.latest().meta.awaitingApprovalFor;
      expect(stored).toEqual(again.meta.awaitingApprovalFor);
      expect(stored?.gateId).not.toBe(first.meta.awaitingApprovalFor?.gateId);

      const done = await run.decide(second, [ANSWER]);
      expect(run.executed).toEqual(second === "approved" ? ["gated1", "ok", "gated2"] : ["gated1", "ok"]);
      expectFinished(done);
      expect(pairedCalls(done)).toEqual(["gated1", "ok", "gated2"]);
    });

    it(`[gated1, gated2]: denying gated1 pauses on gated2 with a new gate, which is ${second}`, async () => {
      const run = durableRun();
      const first = await run.leg([batch("gated1", "gated2")]);
      const again = await run.decide("denied", [ANSWER]);
      expect(pausedOn(again)).toEqual({ input: "gated2" });
      // A deny spends no iteration, so both pauses share one checkpoint key: the newest wins.
      expect(again.iteration).toBe(first.iteration);
      expect(run.latest().meta.awaitingApprovalFor).toEqual(again.meta.awaitingApprovalFor);
      expect(again.meta.awaitingApprovalFor?.gateId).not.toBe(first.meta.awaitingApprovalFor?.gateId);

      const done = await run.decide(second, [ANSWER]);
      expect(run.executed).toEqual(second === "approved" ? ["gated2"] : []);
      expectFinished(done);
      expect(pairedCalls(done)).toEqual(["gated1", "gated2"]);
    });
  }

  it("[gated1, ok, gated2]: denying gated1 runs ok, then pauses on gated2", async () => {
    const run = durableRun();
    await run.leg([batch("gated1", "ok", "gated2")]);
    const again = await run.decide("denied", [ANSWER]);
    expect(pausedOn(again)).toEqual({ input: "gated2" });
    expect(run.latest().meta.awaitingApprovalFor).toEqual(again.meta.awaitingApprovalFor);
    const done = await run.decide("approved", [ANSWER]);
    expect(run.executed).toEqual(["ok", "gated2"]);
    expect(pairedCalls(done)).toEqual(["gated1", "ok", "gated2"]);
  });

  it("with a judge: the call behind the paused one is judged only once the run resumes", async () => {
    const asked: string[] = [];
    const policy = detach({
      preJudge: (p) =>
        Effect.sync(() => {
          const { input } = p.args as { input: string };
          asked.push(input);
          return { verdict: input === "gated1" ? ("escalate" as const) : ("approve" as const) };
        }),
    });
    const run = durableRun({ policy });
    const paused = await run.leg([batch("ok", "gated1", "gated2")]);
    expect(pausedOn(paused)).toEqual({ input: "gated1" });
    expect(asked).toEqual(["gated1"]);
    const done = await run.decide("approved", [ANSWER]);
    expect(asked).toEqual(["gated1", "gated2"]);
    expect(run.executed).toEqual(["ok", "gated1", "gated2"]);
    expect(pairedCalls(done)).toEqual(["ok", "gated1", "gated2"]);
  });
});

describe("a paused batch near the iteration cap", () => {
  for (const status of ["approved", "denied"] as const) {
    it(`cap 2, ${status}: every held call runs and the model still answers`, async () => {
      const run = durableRun({ maxIterations: 2 });
      await run.leg([batch("ok", "gated", "ok2")]);
      const done = await run.decide(status, [ANSWER]);
      expect(run.executed).toEqual(status === "approved" ? ["ok", "gated", "ok2"] : ["ok", "ok2"]);
      expectFinished(done);
      expect(done.output).toContain("finished after the decision");
      expect(done.llmCalls).toBe(2);
    });
  }

  it("cap 2, two gated calls with a free one behind each: four act rounds for one model turn, none lost", async () => {
    const run = durableRun({ maxIterations: 2 });
    const labels = ["gated1", "ok1", "gated2", "ok2"];
    let state = await run.leg([batch(...labels)]);
    for (const label of ["gated1", "gated2"]) {
      expect(pausedOn(state)).toEqual({ input: label });
      state = await run.decide("approved", [ANSWER]);
    }
    expect(run.executed).toEqual(labels);
    expectFinished(state);
    expect(state.output).toContain("finished after the decision");
  });

  it("cap 3: the split does not turn the second model call into the tool-less answer turn", async () => {
    const run = durableRun({ maxIterations: 3 });
    const harness = resolveHarnessConfig({ budgetAnswerTurn: true });
    await run.leg([batch("gated", "ok")], { harness });
    const done = await run.decide("approved", [batch("more"), ANSWER], { harness });
    expect(run.executed).toEqual(["gated", "ok", "more"]);
    expectFinished(done);
    expect(done.output).toContain("finished after the decision");
    expect(done.llmCalls).toBe(3);
    // The third call is the last one the cap allows: that one is reserved.
    expect(done.steps.flatMap((s) => s.metadata?.exitGate?.answerTurnAt ?? [])).toEqual([2]);
  });

  it("a resumed leg still stops at the cap's number of model calls", async () => {
    const run = durableRun({ maxIterations: 3 });
    await run.leg([batch("ok", "gated", "ok2")]);
    const done = await run.decide("approved", [batch("more1"), batch("more2"), batch("more3"), batch("more4")]);
    expect(done.llmCalls).toBeLessThanOrEqual(3);
    expect(done.meta.terminatedBy).not.toBe("awaiting-approval");
  });
});

describe("a final answer written in a batch that pauses is not used", () => {
  const escalate = detach({ preJudge: () => Effect.succeed({ verdict: "escalate" }) });
  for (const [path, policy] of [["no judge", detach()], ["judge", escalate]] as const) {
    for (const order of [[FINAL_ANSWER, "gated"], ["gated", FINAL_ANSWER]] as const) {
      it(`${path}, [${order.join(", ")}] denied: the model answers again after the decision`, async () => {
        const run = durableRun({ policy });
        // The final-answer tool is offered only once a tool has run: hence the first turn.
        const paused = await run.leg([batch("ok"), batch(...order)]);
        expect(pausedOn(paused)).toEqual({ input: "gated" });

        const done = await run.decide("denied", [ANSWER]);
        expect(run.executed).toEqual(["ok"]);
        expectFinished(done);
        expect(done.output).toContain("finished after the decision");
        expect(done.llmCalls).toBe(3);
        expect(pairedCalls(done)).toEqual(["ok", "gated"]);
      });
    }
  }
});

describe("resume re-entry: which calls are handed on", () => {
  const call = (id: string, name: string) => ({ id, name, arguments: { input: id } });
  const reenter = (pending: ReturnType<typeof call>[] | undefined, status: Status, input: Partial<KernelInput> = {}) => {
    const effectiveInput = makeKernelInput({
      availableToolSchemas: [{ name: GATED, description: "risky", parameters: [] }],
      approvalPolicy: detach(),
      approvalDecision: { gateId: "gate", status },
      ...input,
    });
    const base = makeKernelState();
    return Effect.runPromise(
      runApprovalResumeReentry({
        state: {
          ...base,
          status: "done",
          output: "Run paused",
          meta: {
            ...base.meta,
            terminatedBy: "awaiting-approval",
            awaitingApprovalFor: { gateId: "gate", toolName: GATED, args: { input: "g" } },
            ...(pending ? { pendingNativeToolCalls: pending } : {}),
          },
        },
        effectiveInput,
        currentContext: makeKernelContext({ input: effectiveInput }),
      }).pipe(Effect.provide(TestLLMServiceLayer())),
    );
  };

  for (const status of ["approved", "denied"] as const) {
    it(`${status}, an older checkpoint with the whole batch: only the tail behind the paused call, without its final answer`, async () => {
      const state = await reenter([call("a", FREE), call("g", GATED), call("b", FREE), call("f", FINAL_ANSWER)], status);
      expect(state.status).toBe("acting");
      expect(state.meta.pendingNativeToolCalls).toEqual([call("b", FREE)]);
    });

    it(`${status}, no stored batch or no match: nothing is held and the model thinks next`, async () => {
      for (const pending of [undefined, [call("x", GATED), call("b", FREE)]]) {
        const state = await reenter(pending, status);
        expect(state.status).toBe("thinking");
        expect(state.meta.pendingNativeToolCalls).toBeUndefined();
      }
    });
  }

  it("the approved call's round ends the run: the held calls do not run", async () => {
    const reg = new RegistrationHarness();
    reg.before("act", () => ({ abort: "stop", reason: "kill" }));
    const state = await reenter([call("g", GATED), call("b", FREE)], "approved", {
      harnessPipeline: new HarnessPipeline(reg._collected),
    });
    expect(state.status).toBe("done");
    expect(state.meta.terminatedBy).toBe("kill");
  });
});

describe("PendingApprovalBatch atomic checklist resume (P1-2)", () => {
  const targetedBatch = (...labels: string[]): TestTurn => ({
    toolCalls: labels.map((label) => ({
      id: `id-${label}`,
      name: GATED,
      args: { id: label, input: label },
    })),
  });

  it("5 parallel gated calls resumed with batchItemDecisions (4 approved, 1 denied, no TrustGrant): all 4 execute in one resume with zero re-pauses, 1 denied, and a new gated call on the next iteration still pauses", async () => {
    const run = durableRun({ maxIterations: 8 });
    const paused = await run.leg([targetedBatch("gated1", "gated2", "gated3", "gated4", "gated5")]);
    expect(pausedOn(paused)).toEqual({ id: "gated1", input: "gated1" });
    const items = paused.meta.awaitingApprovalFor?.batch?.items ?? [];
    expect(items.length).toBe(5);
    expect(run.executed).toEqual([]);

    const batchItemDecisions: Record<string, { readonly approve: boolean; readonly reason?: string }> = {
      [items[0]!.gateId]: { approve: true },
      [items[1]!.gateId]: { approve: true },
      [items[2]!.gateId]: { approve: false, reason: "skip gated3" },
      [items[3]!.gateId]: { approve: true },
      [items[4]!.gateId]: { approve: true },
    };

    const resumeState = run.latest();
    const afterResume = await run.leg([targetedBatch("gated_next"), ANSWER], {
      resumeState,
      approvalDecision: {
        gateId: resumeState.meta.awaitingApprovalFor!.gateId,
        status: "approved",
        batchItemDecisions,
      },
    });

    // All 4 approved calls executed in one single resume without re-pausing on gated2/gated4/gated5.
    expect(run.executed).toEqual(["gated1", "gated2", "gated4", "gated5"]);
    // The denied call received a paired denial observation.
    const denialObs = afterResume.messages.find(
      (m) => m.role === "tool_result" && m.content.includes("skip gated3"),
    );
    expect(denialObs).toBeDefined();
    // A brand-new gated call emitted on the next iteration still pauses (approvalBypass was cleared).
    expect(pausedOn(afterResume)).toEqual({ id: "gated_next", input: "gated_next" });
  });

  it("item #1 denied in batchItemDecisions while items #2..#3 approved: executes #2 and #3 in one resume and denies #1", async () => {
    const run = durableRun({ maxIterations: 6 });
    const paused = await run.leg([batch("gated1", "gated2", "gated3")]);
    const items = paused.meta.awaitingApprovalFor?.batch?.items ?? [];
    expect(items.length).toBe(3);

    const resumeState = run.latest();
    const done = await run.leg([ANSWER], {
      resumeState,
      approvalDecision: {
        gateId: resumeState.meta.awaitingApprovalFor!.gateId,
        status: "approved",
        batchItemDecisions: {
          [items[0]!.gateId]: { approve: false, reason: "skip first" },
          [items[1]!.gateId]: { approve: true },
          [items[2]!.gateId]: { approve: true },
        },
      },
    });

    expect(run.executed).toEqual(["gated2", "gated3"]);
    expectFinished(done);
    expect(done.messages.some((m) => m.role === "tool_result" && m.content.includes("skip first"))).toBe(true);
    expect(pairedCalls(done)).toEqual(["gated1", "gated2", "gated3"]);
  });
});
