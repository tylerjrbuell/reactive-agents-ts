// File: tests/kernel/loop/user-stop-output.test.ts
/**
 * A run ended by a person's stop never ships a raw tool artifact as its output.
 *
 * Cortex audit 2026-12-01 (traces 01M7NQA5B6, 01M7P28FXP): the stop checkpoint
 * ends the run with the output so far (often empty), then the post-loop
 * output-ownership step filled it from the gathered tool results — a wiki file
 * instead of the model's summary, raw price JSON instead of nothing. Both runs
 * had stored, never-recalled evidence, so the §8.7 model-text fallback stood
 * aside for the §8.8 tool-artifact assembly.
 *
 * Zero-token: scripted ThoughtKernels drive the REAL runner with a
 * RunController that stops (the same rail as `RunHandle.stop()`).
 *   1. stop after tool calls, no model text -> empty output, stop reason kept;
 *   2. stop after the model wrote a summary the exit gate blocked -> the summary;
 *   3. control: the same evidence on a non-stop `done` run with empty output
 *      still gets the §8.8 assembly.
 * CUT: drop the `isUserStop` guard in applyOutputOwnershipCluster
 * (runner-post-loop-deliverable.ts) -> 1 and 2 turn red; 3 stays green.
 */
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { rootContext, type RunControllerLike } from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { runKernel } from "../../../src/kernel/loop/runner.js";
import { applyOutputOwnershipCluster } from "../../../src/kernel/loop/runner-post-loop-deliverable.js";
import {
  initialKernelState,
  transitionState,
  type KernelRunOptions,
  type KernelState,
  type ThoughtKernel,
} from "../../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../src/kernel/utils/observation-helpers.js";

const OPTIONS: KernelRunOptions = { maxIterations: 20, strategy: "reactive", kernelType: "react", taskId: "user-stop-output" };

const RAW = '{"prices":[{"symbol":"BTC","name":"Bitcoin","price":64711,"currency":"usd"}]}';
const SUMMARY =
  "AGENTS.md is the contract every agent follows: start with the repo CLI, keep edits in the owning warden's domain, and run the gates before handing off.";

/** One successful tool round whose result is stored under a key the model never recalls. */
const toolRound = (state: KernelState): KernelState => {
  const n = state.iteration + 1;
  const id = `c${n}`;
  const key = `_tool_result_${n}`;
  const scratchpad = new Map(state.scratchpad);
  scratchpad.set(key, RAW);
  return transitionState(state, {
    status: "thinking",
    iteration: n,
    toolsUsed: new Set([...state.toolsUsed, "crypto-price"]),
    scratchpad,
    steps: [
      ...state.steps,
      makeStep("action", JSON.stringify({ tool: "crypto-price", input: '{"coins":["BTC"]}' }), {
        toolCall: { id, name: "crypto-price", arguments: { coins: ["BTC"] } },
      }),
      makeStep("observation", RAW, {
        toolCallId: id,
        storedKey: key,
        observationResult: makeObservationResult("crypto-price", true, RAW),
      }),
    ],
  });
};

/** Tool calls only, never any model text (01M7P28FXP shape). */
const toolOnlyKernel: ThoughtKernel = (state) => Effect.sync(() => toolRound(state));

/** One tool round, then the model's summary every turn, each one blocked by the exit gate (01M7NQA5B6 shape). */
const gatedSummaryKernel: ThoughtKernel = (state) =>
  Effect.sync(() => {
    if (state.iteration === 0) return toolRound(state);
    return transitionState(state, {
      status: "thinking",
      iteration: state.iteration + 1,
      steps: [
        ...state.steps,
        makeStep("thought", SUMMARY, {
          exitGate: { proposedBy: "model", gateDecision: "deny", reason: "end_turn", outstanding: ["write the file ./notes.md"] },
        } as never),
      ],
    });
  });

const runStopped = (kernel: ThoughtKernel, stopAtPoll: number) => {
  let polls = 0;
  const ctl: RunControllerLike = {
    checkpoint: () => Promise.resolve(++polls >= stopAtPoll ? { stop: true as const } : undefined),
  };
  return Effect.runPromise(
    runKernel(kernel, { task: "summarize the prices" }, OPTIONS).pipe(
      withRunScope(rootContext("user-stop-output", "agent"), bindRun(runControllerSlot, ctl)),
      Effect.provide(TestLLMServiceLayer()),
    ) as Effect.Effect<KernelState, never, never>,
  );
};

describe("a user stop never ships a raw tool artifact", () => {
  it("stop after tool calls with no model text: empty output, stop reason kept, never the tool result", async () => {
    const state = await runStopped(toolOnlyKernel, 3);
    expect(state.meta.terminatedBy).toBe("stop_requested");
    expect(state.status).toBe("done");
    expect(state.output ?? "").not.toContain("prices");
    expect(state.output ?? "").toBe("");
  });

  it("stop after the model's summary was blocked by the exit gate: the summary ships", async () => {
    const state = await runStopped(gatedSummaryKernel, 4);
    expect(state.meta.terminatedBy).toBe("stop_requested");
    expect(state.output).toBe(SUMMARY);
  });
});

describe("control: non-stop terminations keep the §8.8 assembly", () => {
  it("a done run with empty output and stored evidence is filled from the tool result", async () => {
    let s = initialKernelState({ strategy: "reactive", kernelType: "react", maxIterations: 5 });
    s = toolRound(toolRound(s));
    const done = transitionState(s, {
      status: "done",
      output: null,
      meta: { ...s.meta, terminatedBy: "controller_early_stop:low_entropy" },
    });
    const out = await Effect.runPromise(applyOutputOwnershipCluster({ state: done, isUserStop: false }));
    expect(out.output ?? "").toContain('"symbol":"BTC"');
  });
});
