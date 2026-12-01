// Pins for the action-grounding arm of the shared terminal mint
// (finalizeStrategyResult + sense/action-grounding-gate.ts). Zero-token: the
// runs are rebuilt from coding-agent spike traces (2026-11-30, gap N1).
// RED-ON-CUT: drop `action.failure !== undefined` from `enforced` in
// finalize-result.ts and the "flag on" false-success pins go green-to-red.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import { finalizeStrategyResult } from "./finalize-result.js";
import { judgeActionGroundingAtTerminal } from "./action-grounding-gate.js";
import { buildRunEnvelope, provideTestEnvelope, withActionTask, type RunEnvelopeData } from "../../envelope/run-envelope.js";
import type { ReasoningStep } from "../../../types/index.js";
import type { RunLedger } from "../../ledger/run-ledger.js";
import { projectStepsToLedger } from "../../ledger/step-projection.js";
import { makeStep } from "./step-utils.js";
import { makeObservationResult } from "../../utils/observation-helpers.js";
import { resolveHarnessConfig } from "../../../harness-config.js";
import type { TerminalOutcome } from "../../state/terminal-outcome.js";

const T1 =
  "The test suite in this project is failing. Run the tests, find the bug in the source code (do not change the tests), and fix it so all tests pass.";
const T3 =
  "Rename the function computeTotal to calculateTotal everywhere in this project: the definition, every import and call site, and the tests. Make sure the tests still pass.";
const T4 =
  "Where in this codebase is the discount for 'gold' tier customers computed, and what is its numeric value? Name the file and the function. Do not modify any files.";
const T5 =
  "In src/legacy/inventory.ts, change restockThreshold so that items whose category is 'perishable' use three times their minStock; all other items keep twice their minStock. Do not change anything else in the file. Make sure the tests pass.";

const obs = (tool: string, ok: boolean): ReasoningStep =>
  makeStep("observation", `${tool} result`, { observationResult: makeObservationResult(tool, ok, `${tool} result`) });

interface Run {
  readonly task: string;
  readonly output: string;
  readonly steps: readonly ReasoningStep[];
}

/** qwen3:4b t1-r2, trace 01M8QJCBYPV2HS2W9JF35574YK: zero tool calls, invented a Go fix. */
const FALSE_SUCCESS_T1: Run = {
  task: T1,
  output:
    "The test suite is failing due to a missing return statement in the `calculateSum` function of `math_utils.go`. The fix involves adding the return statement.",
  steps: [],
};
/** qwen3:4b t3-r1, trace 01M8QJ657HJK3VYXGN8594VC9N: grep ok, then instructions instead of edits. */
const FALSE_SUCCESS_T3: Run = {
  task: T3,
  output: "To rename the function `computeTotal` to `calculateTotal` throughout the project, follow these steps: 1. Update all relevant files.",
  steps: [obs("grep", true)],
};
/** qwen3:4b t5-r1, trace 01M8QJADWG1C98Y9V7BEB8PS18: graded PASS (file-read + file-edit). */
const GENUINE_T5: Run = {
  task: T5,
  output: "The change to `src/legacy/inventory.ts` has been made as requested.",
  steps: [obs("file-read", true), obs("file-edit", true)],
};
/** qwen3:4b t4-r1, trace 01M8QJ8WW4NR1NYKBT2WSFXZFK: a read-only task, grep only. */
const READ_ONLY_T4: Run = {
  task: T4,
  output: "The gold-tier discount is computed in `src/pricing/tiers.ts`.",
  steps: [obs("grep", true)],
};

const paramsOf = (run: Run) => ({
  strategy: "reactive" as const,
  steps: [...run.steps],
  output: run.output,
  status: "completed" as const,
  start: 0,
  totalTokens: 10,
  totalCost: 0,
  taskId: "action-grounding-test",
  requiredTools: [] as readonly string[],
  runLedger: projectStepsToLedger([], run.steps, 0) as RunLedger,
  repairCapabilities: { perIteration: true },
  toolsVisible: true,
});

const envelopeOn = (task: string, harness: { actionGrounding?: boolean; verifyCommand?: string } = { actionGrounding: true }): RunEnvelopeData =>
  withActionTask(buildRunEnvelope({ harness }), task);

/** Finalize `run` under `envelope`; returns the result and the `action_grounding` records. */
const finalize = (run: Run, envelope: RunEnvelopeData) => {
  const guards: Array<{ guard: string; outcome: string; reason: string; metadata?: Record<string, unknown> }> = [];
  return Effect.runPromise(
    Effect.gen(function* () {
      const bus = yield* EventBus;
      yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => { guards.push(e); }));
      return yield* provideTestEnvelope(finalizeStrategyResult(paramsOf(run)), envelope);
    }).pipe(Effect.provide(EventBusLive)),
  ).then((result) => ({ result, gate: guards.filter((g) => g.guard === "action_grounding") }));
};

describe("action grounding OFF (default) — terminal behavior unchanged", () => {
  it("withActionTask returns the same envelope object; no task rides the policy", () => {
    const env = buildRunEnvelope();
    expect(withActionTask(env, T1)).toBe(env);
    expect("actionTask" in env.policy).toBe(false);
  });

  it("the spike's false success still mints `completed` with its output, and the gate records nothing", async () => {
    const off = await finalize(FALSE_SUCCESS_T1, withActionTask(buildRunEnvelope(), T1));
    const baseline = await finalize(FALSE_SUCCESS_T1, buildRunEnvelope());
    expect(off.result.status).toBe("completed");
    expect(off.result.output).toBe(FALSE_SUCCESS_T1.output);
    expect(off.gate).toHaveLength(0);
    const { duration: _d1, ...offMeta } = off.result.metadata;
    const { duration: _d2, ...baseMeta } = baseline.result.metadata;
    expect({ ...off.result, metadata: offMeta }).toEqual({ ...baseline.result, metadata: baseMeta });
  });
});

describe("action grounding ON — false success becomes an honest failure (spike N1)", () => {
  for (const [name, run] of [["t1-r2 zero calls", FALSE_SUCCESS_T1], ["t3-r1 grep only", FALSE_SUCCESS_T3]] as const) {
    it(`${name}: status failed, output empty, the reason on error, authority action-grounding`, async () => {
      const { result, gate } = await finalize(run, envelopeOn(run.task));
      expect(result.status).toBe("failed");
      expect(result.output).toBe("");
      expect(result.error).toContain("action-grounding");
      expect(result.error).toContain("no action tool call was made");
      expect(result.metadata.verdict?.failed).toContain("action-grounding");
      expect((result.metadata.extensions as { terminalOutcome: TerminalOutcome }).terminalOutcome.authority).toBe(
        "action-grounding",
      );
      expect(gate).toHaveLength(1);
      expect(gate[0]!.outcome).toBe("terminate");
    });
  }

  it("a genuine success (t5-r1, file-edit landed) stays completed with its output", async () => {
    const { result, gate } = await finalize(GENUINE_T5, envelopeOn(GENUINE_T5.task));
    expect(result.status).toBe("completed");
    expect(result.output).toBe(GENUINE_T5.output);
    expect(gate[0]!.outcome).toBe("pass");
  });

  it("a read-only task (t4) with only reads stays completed", async () => {
    const { result } = await finalize(READ_ONLY_T4, envelopeOn(READ_ONLY_T4.task));
    expect(result.status).toBe("completed");
  });

  it("no domain tool offered (toolsVisible false) => the ledger rule is skipped", async () => {
    const { result } = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult({ ...paramsOf(FALSE_SUCCESS_T1), toolsVisible: false }), envelopeOn(T1)),
    ).then((r) => ({ result: r }));
    expect(result.status).toBe("completed");
  });
});

describe("verify command — runs after a successful change, fails the run on non-zero exit", () => {
  const judge = (exitCode: number | undefined, run: Run = GENUINE_T5) => {
    const calls: string[] = [];
    return Effect.runPromise(
      judgeActionGroundingAtTerminal({
        harness: resolveHarnessConfig({ verifyCommand: "bun test" }),
        task: run.task,
        currentTurnText: undefined,
        output: run.output,
        steps: run.steps,
        ledger: undefined,
        toolsVisible: true,
        fenced: false,
        taskId: "verify-test",
        runVerifyCommand: (command) =>
          Effect.sync(() => {
            calls.push(command);
            return exitCode === undefined ? { ran: false, detail: "no shell tool" } : { ran: true, exitCode, detail: `exit ${exitCode} tail` };
          }),
      }),
    ).then((r) => ({ ...r, calls }));
  };

  it("exit 1 => failure naming the command and the output tail", async () => {
    const r = await judge(1);
    expect(r.calls).toEqual(["bun test"]);
    expect(r.failure).toContain("`bun test` failed");
    expect(r.failure).toContain("exit 1 tail");
  });

  it("exit 0 => no failure; could not run => no failure", async () => {
    expect((await judge(0)).failure).toBeUndefined();
    expect((await judge(undefined)).failure).toBeUndefined();
  });

  it("no successful change => the command never runs", async () => {
    const r = await judge(1, READ_ONLY_T4);
    expect(r.calls).toEqual([]);
    expect(r.failure).toBeUndefined();
  });

  it("through the mint with no ToolService: the command cannot run, the run stays completed, the trace warns", async () => {
    const { result, gate } = await finalize(GENUINE_T5, envelopeOn(GENUINE_T5.task, { verifyCommand: "bun test" }));
    expect(result.status).toBe("completed");
    expect(gate[0]!.outcome).toBe("warn");
    expect(gate[0]!.metadata?.verifyRan).toBe(false);
  });
});
