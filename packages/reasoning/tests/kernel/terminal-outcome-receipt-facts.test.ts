// Run: bun test packages/reasoning/tests/kernel/terminal-outcome-receipt-facts.test.ts --timeout 20000
//
// One terminal outcome (spec wiki/Architecture/Design-Specs/2026-12-17-one-terminal-outcome.md
// §3.1): every TerminalOutcome the strategy mint (`finalizeStrategyResult`)
// writes carries the receipt facts — tool calls from the run ledger, the
// harness interventions recorded on the steps, and the deliverables graded
// against the contract the pass RAN with — so the runtime reads them instead
// of rebuilding them from steps and a task-text recompile of the contract.
//
// RED-ON-CUT: drop the receipt-facts spread where the mint builds
// `terminalOutcome` and every test below fails.

import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import type { TaskContract } from "@reactive-agents/core";
import { finalizeStrategyResult, type JudgedReasoningResult } from "../../src/kernel/capabilities/sense/finalize-result.js";
import { buildRunEnvelope, provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { compileRunContract } from "../../src/kernel/contract/run-contract.js";
import { projectStepsToLedger } from "../../src/kernel/ledger/step-projection.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import type { RunLedger } from "../../src/kernel/ledger/run-ledger.js";
import type { TerminalOutcome } from "../../src/kernel/state/terminal-outcome.js";
import type { ReasoningStep } from "../../src/types/index.js";

const outcomeOf = (r: JudgedReasoningResult): TerminalOutcome =>
  (r.metadata.extensions as { terminalOutcome: TerminalOutcome }).terminalOutcome;

const ledgerOf = (steps: readonly ReasoningStep[]): RunLedger => projectStepsToLedger([], steps, 0);

// A path no test run creates, so the disk ground-truth check stays negative.
const SEEDED = "seeded-out-9c1e.md";
const TASK_FILE = "task-out-9c1e.md";

const intervention = {
  actor: "exit-gate",
  authorityClass: "deterministic" as const,
  evidence: "required tool not yet called",
  whatChanged: "redirected the final answer",
  iter: 2,
};

/** One substantive read, one meta-tool final answer, one harness intervention, one write of SEEDED. */
const steps: readonly ReasoningStep[] = [
  makeStep("action", "read", { toolCall: { id: "r1", name: "file-read", arguments: { path: "./in.txt" } } }),
  makeStep("observation", "read ok", {
    toolCallId: "r1",
    observationResult: makeObservationResult("file-read", true, "contents"),
  }),
  makeStep("thought", "the exit gate redirected", { intervention }),
  makeStep("action", "write", {
    toolCall: { id: "w1", name: "file-write", arguments: { path: `./${SEEDED}`, content: "x" } },
  }),
  makeStep("observation", "written", {
    toolCallId: "w1",
    observationResult: makeObservationResult("file-write", true, "wrote file"),
  }),
  makeStep("action", "answer", { toolCall: { id: "f1", name: "final-answer", arguments: { output: "done" } } }),
];

const baseParams = {
  strategy: "reactive" as const,
  steps,
  output: "I read the input and wrote the summary.",
  status: "completed" as const,
  start: 0,
  totalTokens: 10,
  totalCost: 0,
  taskId: "receipt-facts",
  requiredTools: [] as readonly string[],
  runLedger: ledgerOf(steps),
  repairCapabilities: { perIteration: true },
};

const expectedToolCalls = [
  { name: "file-read", ok: true, target: JSON.stringify([["path", "./in.txt"]]) },
  { name: "file-write", ok: true, target: JSON.stringify([["content", "x"], ["path", `./${SEEDED}`]]) },
];

describe("finalizeStrategyResult mints the receipt facts on the terminal outcome", () => {
  it("kernel-meta result: toolCalls from the ledger, interventions from steps, deliverables from the pass's contract", async () => {
    const runContract = compileRunContract(`Summarise the input and write the summary to ${SEEDED}`);
    const r = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult({ ...baseParams, kernelMeta: { runContract } })),
    );
    const o = outcomeOf(r);
    expect(o.toolCalls).toEqual(expectedToolCalls);
    expect(o.interventions).toEqual([intervention]);
    expect(o.deliverables).toEqual([{ spec: expect.stringContaining(SEEDED), produced: true }]);
  });

  it("strategy-delivery result (no kernel meta): the delivery contract is graded", async () => {
    const runContract = compileRunContract(`Summarise the input and write the summary to ${SEEDED}`);
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({ ...baseParams, strategy: "plan-execute-reflect", delivery: { runContract } }),
      ),
    );
    const o = outcomeOf(r);
    expect(o.toolCalls).toEqual(expectedToolCalls);
    expect(o.interventions).toEqual([intervention]);
    expect(o.deliverables).toEqual([{ spec: expect.stringContaining(SEEDED), produced: true }]);
  });

  it("a declared deliverable the run did not produce grades as missing", async () => {
    const runContract = compileRunContract(`Write the summary to ${TASK_FILE}`);
    const r = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult({ ...baseParams, kernelMeta: { runContract } })),
    );
    expect(outcomeOf(r).deliverables).toEqual([{ spec: expect.stringContaining(TASK_FILE), produced: false }]);
  });

  it("no contract: deliverables ABSENT (the kernel did not grade), the other facts still minted", async () => {
    const r = await Effect.runPromise(provideTestEnvelope(finalizeStrategyResult(baseParams)));
    const o = outcomeOf(r);
    expect("deliverables" in o).toBe(false);
    expect(o.toolCalls).toEqual(expectedToolCalls);
    expect(o.interventions).toEqual([intervention]);
  });

  it("a contract with no declared deliverable: deliverables null", async () => {
    const runContract = compileRunContract("What is the capital of France?");
    const r = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult({ ...baseParams, output: "Paris.", kernelMeta: { runContract } })),
    );
    expect(outcomeOf(r).deliverables).toBeNull();
  });

  it("no tool work, no interventions: empty lists, not absent", async () => {
    const r = await Effect.runPromise(
      provideTestEnvelope(finalizeStrategyResult({ ...baseParams, steps: [], runLedger: [] })),
    );
    const o = outcomeOf(r);
    expect(o.toolCalls).toEqual([]);
    expect(o.interventions).toEqual([]);
  });

  it("a seeded run contract is the one graded, not a recompile of the task text", async () => {
    // The task text names TASK_FILE; the pass ran on a seeded contract naming
    // SEEDED (runner.ts: `seedRunContract ?? compileRunContract(task)`). The
    // runtime's recompile of the task text would grade TASK_FILE (missing).
    const taskText = `Write the summary to ${TASK_FILE}`;
    const taskContract: TaskContract = { prompt: taskText } as TaskContract;
    expect(compileRunContract(taskText).deliverables.map((d) => d.id).join()).toContain(TASK_FILE);
    const seeded = compileRunContract(`Summarise the input and write the summary to ${SEEDED}`);
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({ ...baseParams, kernelMeta: { runContract: seeded } }),
        buildRunEnvelope({ taskContract }),
      ),
    );
    const o = outcomeOf(r);
    expect(o.deliverables).toEqual([{ spec: expect.stringContaining(SEEDED), produced: true }]);
    expect(JSON.stringify(o.deliverables)).not.toContain(TASK_FILE);
  });

  it("kernel meta wins over a strategy delivery contract", async () => {
    const kernelContract = compileRunContract(`Write the summary to ${SEEDED}`);
    const deliveryContract = compileRunContract(`Write the summary to ${TASK_FILE}`);
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          kernelMeta: { runContract: kernelContract },
          delivery: { runContract: deliveryContract },
        }),
      ),
    );
    expect(outcomeOf(r).deliverables).toEqual([{ spec: expect.stringContaining(SEEDED), produced: true }]);
    expect(outcomeOf(r).outputDeliverableChecks).toBeUndefined();
  });

  it("answer-section deliverables record outputDeliverableChecks on the minted TerminalOutcome", async () => {
    const runContract = compileRunContract("Answer the question.", {
      taskContract: { prompt: "Answer the question.", outputShape: { mustInclude: ["## Summary"] } },
    });
    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          ...baseParams,
          output: "## Summary\nDone.",
          kernelMeta: { runContract },
        }),
      ),
    );
    const o = outcomeOf(r);
    expect(o.deliverables).toEqual([{ spec: expect.stringContaining("## Summary"), produced: true }]);
    expect(o.outputDeliverableChecks).toEqual([{ index: 0, pattern: "## Summary" }]);
  });
});
