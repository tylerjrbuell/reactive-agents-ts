// Run: bun run repo test packages/runtime/tests/terminal-outcome-single-read.test.ts
//
// Step 2 slice S3 — one terminal outcome, read everywhere (09 §6.2; spec
// wiki/Architecture/Design-Specs/2026-12-17-one-terminal-outcome.md §3.1 & §4):
//
//   T6 — Seeded contract differs from task-text recompile: run(), runStream(),
//        and AgentCompleted.outcome (plus AgentCompleted.deliverables) all read
//        the kernel's TerminalOutcome.deliverables, never a task-text recompile.
//   T7 — Stripping reasoningSteps after finalization leaves receipt toolCalls,
//        interventions, deliverables, and goalAchieved unchanged.
//   T9 — Post-kernel output change (verification onReject:"block" withholding
//        output to "", or output sanitization removing an answer section) on a
//        run declaring an answer-section deliverable re-evaluates only the
//        answer-section deliverable against the shipped output without
//        recompiling the contract or scanning steps; file deliverables stay.
//
// RED-ON-CUT:
//   - Restore compileRunContract / deriveReceiptDeliverables in derive-outcome.ts
//     or run-finalize.ts -> T6 fails (reports task-text file instead of seeded).
//   - Restore reasoningSteps scan in derive-outcome.ts -> T7 fails (stripped
//     steps yield empty toolCalls / interventions).
//   - Drop reconcileDeliverablesForOutput in run-finalize.ts -> T9 fails
//     (withheld "" output still reports answer-section produced: true).

import { describe, expect, it } from "bun:test";
import { Context, Effect, Layer, ManagedRuntime, Stream } from "effect";
import {
  EventBus,
  EventBusLive,
  type AgentEvent,
  type DeliverableReceipt,
  type InterventionReceipt,
  type Task,
  type TaskResult,
} from "@reactive-agents/core";
import {
  buildRunEnvelope,
  compileRunContract,
  finalizeStrategyResult,
  provideTestEnvelope,
  type ReasoningStep,
  type RunLedger,
  type StepId,
} from "@reactive-agents/reasoning";
import { ExecutionEngine, ExecutionEngineLive, LifecycleHookRegistryLive } from "../src/index.js";
import { defaultReactiveAgentsConfig } from "../src/types.js";
import { buildRunTaskEffect } from "../src/agent/run-task-effect.js";
import { deriveTaskOutcome } from "../src/engine/finalize/derive-outcome.js";
import { finalizeRun } from "../src/engine/finalize/run-finalize.js";
import {
  attachReconciledOutcome,
  mergePriorPassOutcome,
  readReconciledOutcome,
  readTerminalOutcome,
  reconcileDeliverablesForOutput,
} from "../src/engine/finalize/terminal-outcome-read.js";
import { applyVerificationOutcome } from "../src/engine/finalize/verification-outcome.js";
import type { AgentStreamEvent } from "../src/stream-types.js";

type StreamCompleted = Extract<AgentStreamEvent, { _tag: "StreamCompleted" }>;
import { makeExecutionContext, makeTask, makeTaskResult } from "../src/testing/index.js";
import type { EbLike } from "../src/engine/runtime-context.js";

const ReasoningServiceTag = Context.GenericTag<{
  readonly execute: (params: unknown) => Effect.Effect<unknown, never>;
}>("ReasoningService");

const SEEDED_FILE = "./seeded-s3-only-7f2a.md";
const TASK_TEXT_FILE = "./task-text-only-7f2a.md";

const intervention: InterventionReceipt = {
  actor: "exit-gate",
  authorityClass: "deterministic",
  evidence: "required tool pending",
  whatChanged: "redirected to tool",
  iter: 1,
};

const sampleSteps: readonly ReasoningStep[] = [
  {
    id: "s1" as StepId,
    type: "action",
    content: "read input",
    timestamp: new Date(1000),
    metadata: { toolCall: { id: "c1", name: "file-read", arguments: { path: "./in.txt" } } },
  },
  {
    id: "s2" as StepId,
    type: "observation",
    content: "ok",
    timestamp: new Date(1001),
    metadata: { toolCallId: "c1", observationResult: { toolName: "file-read", success: true, displayText: "ok", category: "file-read" as const, resultKind: "side-effect" as const, preserveOnCompaction: false, trustLevel: "trusted" as const } },
  },
  {
    id: "s3" as StepId,
    type: "thought",
    content: "redirected",
    timestamp: new Date(1002),
    metadata: { intervention },
  },
  {
    id: "s4" as StepId,
    type: "action",
    content: "write seeded file",
    timestamp: new Date(1003),
    metadata: { toolCall: { id: "c2", name: "file-write", arguments: { path: SEEDED_FILE, content: "hello" } } },
  },
  {
    id: "s5" as StepId,
    type: "observation",
    content: "wrote",
    timestamp: new Date(1004),
    metadata: { toolCallId: "c2", observationResult: { toolName: "file-write", success: true, displayText: "wrote", category: "file-write" as const, resultKind: "side-effect" as const, preserveOnCompaction: false, trustLevel: "trusted" as const } },
  },
];

const sampleLedger: RunLedger = [
  { kind: "tool-invocation", seq: 0, iteration: 0, toolCallId: "c1", toolName: "file-read", args: { path: "./in.txt" } },
  { kind: "tool-result", seq: 1, iteration: 0, toolCallId: "c1", toolName: "file-read", success: true, preview: "ok" },
  { kind: "tool-invocation", seq: 2, iteration: 1, toolCallId: "c2", toolName: "file-write", args: { path: SEEDED_FILE, content: "hello" } },
  { kind: "tool-result", seq: 3, iteration: 1, toolCallId: "c2", toolName: "file-write", success: true, preview: "wrote" },
  { kind: "artifact", seq: 4, iteration: 1, path: SEEDED_FILE, op: "write", toolCallId: "c2" },
];

/** Mint a real kernel strategy result on a seeded contract that disagrees with `TASK_TEXT_FILE`. */
async function mintSeededStrategyResult() {
  const seededContract = compileRunContract(`Write the summary to ${SEEDED_FILE}`);
  return Effect.runPromise(
    provideTestEnvelope(
      finalizeStrategyResult({
        strategy: "reactive",
        steps: sampleSteps,
        output: "Done writing the summary.",
        status: "completed",
        start: 0,
        totalTokens: 20,
        totalCost: 0,
        taskId: "t6-seeded",
        requiredTools: [],
        runLedger: sampleLedger,
        repairCapabilities: { perIteration: true },
        kernelMeta: { runContract: seededContract, terminatedBy: "final_answer" },
        extraMetadata: { terminatedBy: "final_answer", runLedger: sampleLedger },
      }),
      buildRunEnvelope({ taskContract: { prompt: `Write the report to ${TASK_TEXT_FILE}`, tools: [], success: { type: "predicate", fn: () => true } } }),
    ),
  );
}

describe("T6: run(), runStream(), and AgentCompleted all read the kernel's TerminalOutcome.deliverables (seeded contract)", () => {
  it("all three surfaces report the kernel-graded seeded deliverable, never a task-text recompile", async () => {
    const minted = await mintSeededStrategyResult();
    const taskPrompt = `Write the report to ${TASK_TEXT_FILE}`;
    // Vacuity guard: a task-text recompile WOULD produce TASK_TEXT_FILE (missing), not SEEDED_FILE.
    expect(compileRunContract(taskPrompt).deliverables.map((d) => d.id).join()).toContain("task-text-only-7f2a.md");

    const config = defaultReactiveAgentsConfig("agent-s3-t6", { logging: { live: true } });
    const hookLayer = LifecycleHookRegistryLive;
    const ebLayer = EventBusLive;
    const stubReasoning = Layer.succeed(ReasoningServiceTag, {
      execute: () => Effect.succeed(minted),
    });
    const engineLayer = ExecutionEngineLive(config).pipe(
      Layer.provide(Layer.mergeAll(hookLayer, ebLayer, stubReasoning)),
    );
    const fullLayer = Layer.mergeAll(hookLayer, ebLayer, stubReasoning, engineLayer);
    const rt = ManagedRuntime.make(fullLayer);

    const completedEvents: Array<Extract<AgentEvent, { _tag: "AgentCompleted" }>> = [];
    try {
      await rt.runPromise(
        Effect.gen(function* () {
          const eb = yield* EventBus;
          yield* eb.on("AgentCompleted", (ev) =>
            Effect.sync(() => {
              completedEvents.push(ev);
            }),
          );
        }),
      );

      // 1. run() surface (buildRunTaskEffect)
      const engine = await rt.runPromise(ExecutionEngine);
      const runResult = await rt.runPromise(
        buildRunTaskEffect(
          {
            agentId: "agent-s3-t6",
            engine: { execute: (t) => engine.execute(t) },
            runtime: rt as never,
            config: { provider: "test", model: "test-model" },
            enableTools: false,
            pendingDebriefs: new Set(),
            setLastDebrief: () => {},
            setLastRunObservations: () => {},
            setLastReasoningSteps: () => {},
            buildSchemaSteering: () => "",
          },
          taskPrompt,
          { taskId: "t6-run" },
        ),
      );

      // 2. runStream() surface (engine.executeStream)
      const streamTask: Task = makeTask({ id: "t6-stream", agentId: "agent-s3-t6", input: { question: taskPrompt } });
      const streamEvents = await rt.runPromise(
        Effect.gen(function* () {
          const eng = yield* ExecutionEngine;
          const stream = yield* eng.executeStream(streamTask);
          return yield* Stream.runCollect(stream);
        }),
      );
      const streamCompleted = [...streamEvents].find(
        (e): e is StreamCompleted => e._tag === "StreamCompleted",
      );

      const expectedDeliverables: readonly DeliverableReceipt[] = [
        { spec: `produce the file ${SEEDED_FILE}`, produced: true },
      ];

      // run() receipt reads the kernel's seeded deliverable, not the task-text file.
      expect(runResult.receipt?.deliverables).toEqual(expectedDeliverables);
      expect(JSON.stringify(runResult.receipt?.deliverables)).not.toContain("task-text-only-7f2a.md");
      expect(runResult.goalAchieved).toBe(true);

      // runStream() receipt reads the exact same kernel deliverable.
      expect(streamCompleted).toBeDefined();
      expect(streamCompleted!.receipt?.deliverables).toEqual(expectedDeliverables);
      expect(JSON.stringify(streamCompleted!.receipt?.deliverables)).not.toContain("task-text-only-7f2a.md");
      expect(streamCompleted!.goalAchieved).toBe(true);

      // AgentCompleted (both runs) carries the exact same deliverables on `outcome` and top-level.
      expect(completedEvents.length).toBeGreaterThanOrEqual(2);
      for (const ev of completedEvents) {
        expect(ev.outcome?.deliverables).toEqual(expectedDeliverables);
        expect(ev.deliverables).toEqual(expectedDeliverables);
        expect(ev.outcome?.toolCalls?.map((t) => t.name)).toEqual(["file-read", "file-write"]);
        expect(ev.outcome?.interventions).toEqual([intervention]);
      }
    } finally {
      await rt.dispose();
    }
  }, 20000);
});

describe("T7: stripping reasoningSteps after finalization leaves receipt toolCalls, interventions, deliverables, and goalAchieved unchanged", () => {
  it("receipt facts come from TerminalOutcome, never from scanning reasoningSteps", async () => {
    const minted = await mintSeededStrategyResult();
    const baseResult: TaskResult = makeTaskResult({
      taskId: "t7-strip",
      terminatedBy: "final_answer",
      success: true,
      output: String(minted.output),
      metadata: {
        reasoningSteps: sampleSteps as never,
        runLedger: sampleLedger as never,
        extensions: minted.metadata.extensions,
      },
    });
    const ctx = { task: `Write the report to ${TASK_TEXT_FILE}`, modelId: "test-model", now: 1_700_000_000_000 };

    const withSteps = deriveTaskOutcome(baseResult, ctx);

    // Strip reasoningSteps (and runLedger) completely after finalization.
    const strippedResult: TaskResult = makeTaskResult({
      taskId: "t7-strip",
      terminatedBy: "final_answer",
      success: true,
      output: String(minted.output),
      metadata: {
        reasoningSteps: [],
        runLedger: undefined,
        extensions: minted.metadata.extensions,
      },
    });
    const withoutSteps = deriveTaskOutcome(strippedResult, ctx);

    // Vacuity guards: the facts are non-empty so equality is not vacuous.
    expect(withSteps.toolCalls.map((t) => t.name)).toEqual(["file-read", "file-write"]);
    expect(withSteps.receipt.interventions).toEqual([intervention]);
    expect(withSteps.deliverables).toEqual([{ spec: `produce the file ${SEEDED_FILE}`, produced: true }]);
    expect(withSteps.goalAchieved).toBe(true);

    // Stripped result produces the exact same outcome & receipt.
    expect(withoutSteps.toolCalls).toEqual(withSteps.toolCalls);
    expect(withoutSteps.deliverables).toEqual(withSteps.deliverables);
    expect(withoutSteps.goalAchieved).toBe(withSteps.goalAchieved);
    expect(withoutSteps.receipt).toEqual(withSteps.receipt);
  }, 15000);
});

describe("T9: post-kernel output change re-evaluates answer-section deliverables against shipped output", () => {
  const recordingBus = (sink: AgentEvent[]): EbLike => ({
    publish: (ev) =>
      Effect.sync(() => {
        sink.push(ev);
      }),
    on: () => Effect.succeed(() => {}),
  });

  it("verification onReject:'block' withholding output to '' flips answer-section deliverable to produced:false while keeping landed file deliverables produced:true", async () => {
    const mixedContract = compileRunContract(`Write the file ${SEEDED_FILE} and include a summary`, {
      taskContract: {
        prompt: `Write the file ${SEEDED_FILE} and include a summary`,
        tools: [],
        success: { type: "predicate", fn: () => true },
        outputShape: { mustInclude: ["## Summary"] },
      },
    });
    const kernelOutput = "## Summary\nAll calculations complete.";
    const minted = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps: sampleSteps,
          output: kernelOutput,
          status: "completed",
          start: 0,
          totalTokens: 15,
          totalCost: 0,
          taskId: "t9-block",
          requiredTools: [],
          runLedger: sampleLedger,
          repairCapabilities: { perIteration: true },
          kernelMeta: { runContract: mixedContract, terminatedBy: "final_answer" },
          extraMetadata: { terminatedBy: "final_answer", runLedger: sampleLedger },
        }),
      ),
    );

    // Vacuity guard: the kernel graded BOTH deliverables produced against its own output.
    const rawKernelOutcome = readTerminalOutcome(minted.metadata);
    expect(rawKernelOutcome?.deliverables?.every((d) => d.produced)).toBe(true);
    expect(rawKernelOutcome?.deliverables?.length).toBe(2);

    // Runtime verification gate blocks and withholds output -> "".
    const verificationOutcome = applyVerificationOutcome(kernelOutput, true, {
      verificationBlocked: { reason: "failed factuality check" },
    });
    expect(verificationOutcome.output).toBe("");
    expect(verificationOutcome.success).toBe(false);

    const taskResult = makeTaskResult({
      taskId: "t9-block",
      terminatedBy: "final_answer",
      success: verificationOutcome.success,
      output: String(verificationOutcome.output),
      error: verificationOutcome.error,
      metadata: {
        extensions: minted.metadata.extensions,
      },
    });

    const sink: AgentEvent[] = [];
    const ctx = makeExecutionContext({
      taskId: "t9-block",
      agentId: "a1",
      metadata: {
        verificationBlocked: { reason: "failed factuality check" },
        reasoningResult: {
          output: kernelOutput,
          status: "completed",
          metadata: { cost: 0, tokensUsed: 15, stepsCount: 5, extensions: minted.metadata.extensions },
        },
      },
    });

    await Effect.runPromise(
      finalizeRun({
        ctx,
        task: makeTask({ id: "t9-block", input: { question: "ignored" } }),
        config: { ...defaultReactiveAgentsConfig("a1"), logging: { live: true } },
        eb: recordingBus(sink),
        result: taskResult,
        executionStartMs: Date.now(),
        entropyLog: [],
        executionSucceeded: true,
      }),
    );

    const completed = sink.find((e): e is Extract<AgentEvent, { _tag: "AgentCompleted" }> => e._tag === "AgentCompleted");
    const derived = deriveTaskOutcome(taskResult, { task: "ignored", modelId: "test-model", now: 1_700_000_000_000 });

    const expected: readonly DeliverableReceipt[] = [
      { spec: `produce the file ${SEEDED_FILE}`, produced: true },
      { spec: 'include "## Summary" in the answer', produced: false },
    ];

    expect(completed?.outcome?.deliverables).toEqual(expected);
    expect(completed?.deliverables).toEqual(expected);
    expect(derived.deliverables).toEqual(expected);
    expect(derived.receipt.deliverables).toEqual(expected);
    expect(derived.goalAchieved).toBe(false);
  }, 15000);

  it("reconcileDeliverablesForOutput flips answer-section false when output sanitization removes the required marker", async () => {
    const contract = compileRunContract("Answer with section", {
      taskContract: { prompt: "Answer with section", tools: [], success: { type: "predicate", fn: () => true }, outputShape: { mustInclude: ["## Findings"] } },
    });
    const kernelOutput = "<thought>## Findings</thought>Plain reply.";
    const minted = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps: [],
          output: kernelOutput,
          status: "completed",
          start: 0,
          totalTokens: 5,
          totalCost: 0,
          taskId: "t9-sanitize",
          requiredTools: [],
          runLedger: [],
          repairCapabilities: { perIteration: true },
          kernelMeta: { runContract: contract, terminatedBy: "final_answer" },
        }),
      ),
    );
    const kernelOutcome = readTerminalOutcome(minted.metadata)!;
    expect(kernelOutcome.deliverables).toEqual([{ spec: 'include "## Findings" in the answer', produced: true }]);

    const reconciled = reconcileDeliverablesForOutput(kernelOutcome, minted.metadata, kernelOutput, "Plain reply.");
    expect(reconciled.deliverables).toEqual([{ spec: 'include "## Findings" in the answer', produced: false }]);
  }, 15000);
});

describe("S3 reader invariants: validation, attachment, fallback, and multi-pass merge", () => {
  const baseRaw = {
    status: "completed",
    terminatedBy: "final_answer",
    provenance: "model-final",
    verdict: null,
    answerSatisfied: true,
    success: true,
  };

  it("readTerminalOutcome drops malformed receipt fields without voiding the outcome", () => {
    const bad = readTerminalOutcome({
      extensions: {
        terminalOutcome: {
          ...baseRaw,
          deliverables: [{ spec: 123, produced: "yes" }],
          toolCalls: [{ name: "file-read" }],
          interventions: [{ actor: "x", authorityClass: "bogus", evidence: "e", whatChanged: "w", iter: 1 }],
        },
      },
    });
    expect(bad?.status).toBe("completed");
    expect(bad?.deliverables).toBeUndefined();
    expect(bad?.toolCalls).toBeUndefined();
    expect(bad?.interventions).toBeUndefined();
  });

  it("absent terminalOutcome (e.g. cache hit) does not scan reasoningSteps and marks replayed", () => {
    const cacheResult = makeTaskResult({
      terminatedBy: "end_turn",
      success: true,
      output: "cached answer",
      metadata: {
        cacheHit: true,
        // Even if stray steps existed, absent terminalOutcome must not scan them.
        reasoningSteps: sampleSteps as never,
      },
    });
    const out = deriveTaskOutcome(cacheResult, { task: `Write to ${TASK_TEXT_FILE}`, now: 1000 });
    expect(out.toolCalls).toEqual([]);
    expect(out.deliverables).toBeUndefined();
    expect(out.goalAchieved).toBeNull();
    expect(out.receipt.replayed).toBe(true);
    expect(out.receipt.interventions).toBeUndefined();
  });

  it("attachReconciledOutcome takes precedence over raw extensions.terminalOutcome", () => {
    const res = makeTaskResult({
      metadata: {
        extensions: {
          terminalOutcome: { ...baseRaw, deliverables: [{ spec: "a", produced: true }] },
        },
      },
    });
    attachReconciledOutcome(res, {
      ...baseRaw,
      status: "completed",
      provenance: "model-final",
      deliverables: [{ spec: "a", produced: false }],
    });
    expect(readReconciledOutcome(res)?.deliverables).toEqual([{ spec: "a", produced: false }]);
  });

  it("mergePriorPassOutcome carries Pass 1 toolCalls, interventions, and landed file deliverables across Pass 2", () => {
    const pass1 = {
      metadata: {
        extensions: {
          terminalOutcome: {
            ...baseRaw,
            toolCalls: [{ name: "echo-tool", ok: true, target: '[["input","a"]]' }],
            interventions: [intervention],
            deliverables: [{ spec: `produce the file ${SEEDED_FILE}`, produced: true }],
          },
        },
      },
    };
    const pass2 = {
      output: "refined",
      metadata: {
        extensions: {
          terminalOutcome: {
            ...baseRaw,
            toolCalls: [],
            interventions: [],
            deliverables: [{ spec: `produce the file ${SEEDED_FILE}`, produced: false }],
          },
        },
      },
    };
    const merged = mergePriorPassOutcome(pass1, pass2);
    const out = readTerminalOutcome(merged.metadata);
    expect(out?.toolCalls).toEqual([{ name: "echo-tool", ok: true, target: '[["input","a"]]' }]);
    expect(out?.interventions).toEqual([intervention]);
    expect(out?.deliverables).toEqual([{ spec: `produce the file ${SEEDED_FILE}`, produced: true }]);
  });
});
