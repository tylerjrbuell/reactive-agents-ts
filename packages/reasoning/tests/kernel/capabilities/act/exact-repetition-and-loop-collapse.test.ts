/**
 * Catalyst 2.0 B1 Slice 2 — Deterministic exact-(tool, canonicalArgs) /
 * zero-yield stall detection, bounded soft-nudge, and clean runaway termination.
 */
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import type { ToolCallSpec } from "@reactive-agents/tools";
import {
  checkToolCall,
  defaultGuards,
  repetitionGuard,
} from "../../../../src/kernel/capabilities/act/guard.js";
import { detectLoopPattern } from "../../../../src/kernel/capabilities/reflect/loop-detector.js";
import {
  applyLoopGuidance,
  loopGuidanceBudget,
  loopGuidanceCycles,
  resolveDetectedLoop,
} from "../../../../src/kernel/loop/runner-helpers/loop-resolution.js";
import { makeStep } from "../../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../../../src/testing/kernel-fixtures.js";
import type { ReasoningStep } from "../../../../src/types/index.js";

let seq = 0;
function call(name: string, args: Record<string, unknown>): ToolCallSpec {
  seq += 1;
  return { id: `c-${seq}`, name, arguments: args };
}

function ran(tc: ToolCallSpec, content: string, success = true): ReasoningStep[] {
  return [
    makeStep("action", JSON.stringify({ tool: tc.name, arguments: tc.arguments }), { toolCall: tc }),
    makeStep("observation", content, {
      toolCallId: tc.id,
      observationResult: makeObservationResult(tc.name, success, content),
    }),
  ];
}

const TOOLS = ["shell-execute", "file-read", "file-edit", "file-write", "web-search"].map((name) => ({
  name,
  description: name,
  parameters: [],
}));

const input = makeKernelInput({
  task: "Inspect, edit, and verify the workspace.",
  availableToolSchemas: TOOLS,
  allToolSchemas: TOOLS,
  maxIterations: 20,
});

describe("B1 Slice 2 — distinct commands and multi-file edits are never blocked", () => {
  it("never blocks 10 sequential distinct shell-execute commands (even sharing cd prefix or failing)", () => {
    const commands = [
      "cd /repo && ls -la",
      "cd /repo && git status",
      "cd /repo && cat package.json",
      "cd /repo && bun test a.test.ts",
      "cd /repo && bun test b.test.ts",
      "cd /repo && bunx tsc --noEmit",
      "cd /repo && rg TODO src/",
      "cd /repo && bun run lint",
      "cd /repo && bun run build",
      "cd /repo && bun test",
    ];
    const steps: ReasoningStep[] = [];
    for (let i = 0; i < commands.length; i++) {
      const tc = call("shell-execute", { command: commands[i]! });
      const state = makeKernelState({ steps });
      expect(checkToolCall(defaultGuards)(tc, state, input).pass).toBe(true);
      expect(repetitionGuard(tc, state, input).pass).toBe(true);
      // Even consecutive failures on distinct commands must not trip loop detector.
      steps.push(...ran(tc, `out-${i}`, i % 3 !== 0));
      expect(detectLoopPattern(steps, 3, 3, 4)).toBeNull();
    }
  });

  it("never blocks distinct multi-file reads, multi-region file-edits, or multi-file writes", () => {
    const steps: ReasoningStep[] = [];
    for (let i = 1; i <= 8; i++) {
      const r = call("file-read", { path: `src/mod-${i}.ts` });
      expect(checkToolCall(defaultGuards)(r, makeKernelState({ steps }), input).pass).toBe(true);
      steps.push(...ran(r, `export const v${i} = ${i};`));

      const e = call("file-edit", { path: "src/shared.ts", oldText: `old-${i}`, newText: `new-${i}` });
      expect(checkToolCall(defaultGuards)(e, makeKernelState({ steps }), input).pass).toBe(true);
      steps.push(...ran(e, "edited"));

      const w = call("file-write", { path: `out/file-${i}.txt`, content: `payload-${i}` });
      expect(checkToolCall(defaultGuards)(w, makeKernelState({ steps }), input).pass).toBe(true);
      steps.push(...ran(w, "written"));
    }
    expect(detectLoopPattern(steps, 3, 3, 4)).toBeNull();
  });

  it("preserves verificationRerun after a file write and approvalBypass", () => {
    const typecheck = call("shell-execute", { command: "bunx tsc --noEmit" });
    const edit = call("file-edit", { path: "src/a.ts", oldText: "a", newText: "b" });
    const steps = [...ran(typecheck, "error TS2322", false), ...ran(edit, "edited", true)];
    expect(repetitionGuard(call("shell-execute", { command: "bunx tsc --noEmit" }), makeKernelState({ steps }), input).pass).toBe(true);

    const repeatWrite = call("file-write", { path: "x.txt", content: "same" });
    const writeSteps = ran(repeatWrite, "written", true);
    const bypassed = makeKernelState({ steps: writeSteps, meta: { approvalBypass: true } });
    expect(repetitionGuard(call("file-write", { path: "x.txt", content: "same" }), bypassed, input).pass).toBe(true);
  });
});

describe("B1 Slice 2 — exact-(tool, canonicalArgs) zero-yield soft-nudge and runaway termination", () => {
  it("emits bounded soft-nudge PendingGuidance until budget is spent, then resolves cleanly via exit gate", async () => {
    const repeatedSteps: ReasoningStep[] = [
      ...ran(call("file-write", { path: "out.txt", content: "same" }), "written"),
      ...ran(call("file-write", { path: "out.txt", content: "same" }), "written"),
      ...ran(call("file-write", { path: "out.txt", content: "same" }), "written"),
    ];
    const detection = detectLoopPattern(repeatedSteps, 3, 3, 4);
    expect(detection).not.toBeNull();
    expect(detection?.pattern.id).toBe("a");

    let state = makeKernelState({ steps: repeatedSteps, iteration: 3, status: "thinking" });
    const budget = loopGuidanceBudget(10, false);
    expect(budget).toBe(2);

    // Bounded soft-nudges: 1..budget emit PendingGuidance and keep status "thinking".
    for (let i = 1; i <= budget; i++) {
      const guided = await Effect.runPromise(
        applyLoopGuidance({
          state,
          detection: detection!,
          maxIterations: 10,
          longHorizon: false,
          taskId: "t-loop",
        }),
      );
      expect(guided).not.toBeNull();
      state = guided!;
      expect(state.status).toBe("thinking");
      expect(loopGuidanceCycles(state.steps)).toBe(i);
    }

    // Once budget is exhausted, applyLoopGuidance returns null so runaway resolution fires.
    const exhausted = await Effect.runPromise(
      applyLoopGuidance({
        state,
        detection: detection!,
        maxIterations: 10,
        longHorizon: false,
        taskId: "t-loop",
      }),
    );
    expect(exhausted).toBeNull();

    // Terminal resolution routes through exit gate cleanly.
    const resolution = await Effect.runPromise(
      resolveDetectedLoop({
        state,
        currentInput: input,
        currentOptions: { maxIterations: 10, strategy: "reactive", kernelType: "react", taskId: "t-loop" },
        loopMsg: detection!.message,
        detection,
        failureRecoveryRedirects: 0,
        requiredToolNudgeCount: 0,
        maxFailureRecoveryRedirects: 0,
        maxRequiredToolNudges: 0,
        emitLog: () => Effect.void,
      }),
    );
    expect(resolution.exit).toBeDefined();
    expect(["next", "break"]).toContain(resolution.outcome);
  });

  it("preserves IC-1 consecutive-thought streak rule: only ACTION steps reset, observations do not", () => {
    const steps: ReasoningStep[] = [
      makeStep("thought", "thinking 1"),
      makeStep("observation", "system note"),
      makeStep("thought", "thinking 2"),
      makeStep("observation", "another note"),
      makeStep("thought", "thinking 3"),
    ];
    const det = detectLoopPattern(steps, 3, 5, 3);
    expect(det?.pattern.id).toBe("c");

    // An intervening ACTION resets the streak.
    const withAction: ReasoningStep[] = [
      makeStep("thought", "thinking 1"),
      makeStep("thought", "thinking 2"),
      ...ran(call("file-read", { path: "a.ts" }), "ok"),
      makeStep("thought", "thinking 3"),
      makeStep("thought", "thinking 4"),
    ];
    expect(detectLoopPattern(withAction, 3, 5, 3)).toBeNull();
  });
});
