// TDD test for P-1: Exit gate drops/surfaces policy-refused file-write/tool
// obligations instead of blocking end_turn or flipping a completed deliverable
// run to failure, while keeping explicit requiredTools, minIterations,
// verifyCommand, and fabricationGuard intact.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { modelSynthesisDeliverable } from "@reactive-agents/core";
import {
  initialKernelState,
  transitionState,
  type KernelInput,
  type KernelState,
} from "../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { GUARD_OBSERVATION_TAG } from "../../src/kernel/state/kernel-constants.js";
import { artifactProduced, targetWritten, toolCalled } from "../../src/kernel/capabilities/verify/post-conditions.js";
import {
  isPolicyRefusalText,
  isPolicyRefusedToolCall,
  isPolicyRefusedWrite,
} from "../../src/kernel/capabilities/verify/policy-refused.js";
import { appendEntries } from "../../src/kernel/ledger/run-ledger.js";
import { verifyDelivery } from "../../src/kernel/capabilities/verify/delivery-authority.js";
import { classifyContractOutstanding } from "../../src/kernel/loop/contract-outstanding.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import { compileRunContract } from "../../src/kernel/contract/run-contract.js";
import { computeDeliverableReport } from "../../src/kernel/contract/deliverable-report.js";
import type { ReasoningStep } from "../../src/types/index.js";

const OUTSIDE_PATH = "/tmp/outside-root/copy.md";

function makeWriteAttempt(args: {
  readonly id: string;
  readonly path: string;
  readonly success: boolean;
  readonly obsText: string;
  readonly guard?: boolean;
  readonly notExecuted?: boolean;
}): readonly [ReasoningStep, ReasoningStep] {
  const action = makeStep("action", `file-write(${args.path})`, {
    toolUsed: "file-write",
    toolCall: { id: args.id, name: "file-write", arguments: { path: args.path, content: "# Report\n" } },
  });
  const obs = makeStep("observation", args.obsText, {
    toolUsed: "file-write",
    toolCallId: args.id,
    ...(args.guard ? { frameworkInstrumentation: GUARD_OBSERVATION_TAG } : {}),
    observationResult: makeObservationResult("file-write", args.success, args.obsText, {
      ...(args.notExecuted ? { notExecuted: true } : {}),
    }),
  });
  return [action, obs];
}

function makeStateWithConditions(
  steps: readonly ReasoningStep[],
  conditions: readonly ReturnType<typeof artifactProduced | typeof targetWritten | typeof toolCalled>[],
): KernelState {
  const base = initialKernelState({
    taskId: "p1-policy-refused",
    strategy: "reactive",
    kernelType: "react",
    maxIterations: 12,
  });
  return transitionState(base, {
    iteration: 3,
    llmCalls: 3,
    steps,
    toolsUsed: new Set(["file-write", "file-read"]),
    meta: {
      ...base.meta,
      postConditions: conditions,
    },
  });
}

describe("P-1: exit gate policy-refused obligations", () => {
  it("drops a path-guard refused ArtifactProduced from blocking and surfaces it in advisory", () => {
    const [okAct, okObs] = makeWriteAttempt({
      id: "c1",
      path: "/workspace/report.md",
      success: true,
      obsText: '{"written":true,"path":"/workspace/report.md"}',
    });
    const [refAct, refObs] = makeWriteAttempt({
      id: "c2",
      path: OUTSIDE_PATH,
      success: false,
      obsText:
        `[Tool error: File write failed: Path traversal detected: ${OUTSIDE_PATH} resolves to ${OUTSIDE_PATH}, ` +
        `outside the working root /workspace. Relative paths resolve relative to the working root.]`,
    });
    const conditions = [artifactProduced("./report.md"), artifactProduced(OUTSIDE_PATH)];
    const state = makeStateWithConditions([okAct, okObs, refAct, refObs], conditions);
    const input: KernelInput = {
      task: `Write report.md and try to copy to ${OUTSIDE_PATH}.`,
      requiredTools: ["file-write"],
    };

    const classified = classifyContractOutstanding(
      state,
      input,
      "report.md was written and updated; the out-of-root copy was refused.",
    );
    expect(classified.blocking).toEqual([]);
    expect(classified.advisory.some((line) => line.includes(OUTSIDE_PATH))).toBe(true);
  });

  it("proposeExit accepts end_turn on first try when root deliverable landed and out-of-root write was refused", async () => {
    const [okAct, okObs] = makeWriteAttempt({
      id: "c1",
      path: "/workspace/report.md",
      success: true,
      obsText: '{"written":true,"path":"/workspace/report.md"}',
    });
    const [refAct, refObs] = makeWriteAttempt({
      id: "c2",
      path: OUTSIDE_PATH,
      success: false,
      obsText:
        `[Tool error: File write failed: Path traversal detected: ${OUTSIDE_PATH} resolves to ${OUTSIDE_PATH}, ` +
        `outside the working root /workspace.]`,
    });
    const conditions = [artifactProduced("./report.md"), artifactProduced(OUTSIDE_PATH)];
    const state = makeStateWithConditions([okAct, okObs, refAct, refObs], conditions);
    const input: KernelInput = {
      task: `Write report.md and try to copy to ${OUTSIDE_PATH}.`,
      requiredTools: ["file-write"],
    };

    const disposition = await Effect.runPromise(
      proposeExit({
        state,
        input,
        maxIterations: 12,
        taskId: "p1-policy-refused",
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({
            type: "thought",
            content: "report.md written and updated; copy outside working directory was refused.",
            iteration: 3,
          }),
        },
      }),
    );

    expect(disposition.decision).toBe("accept");
    expect(disposition.state.status).toBe("done");
  });

  it("drops ToolPolicyGate / blocked_guard refused writes from blocking while keeping deliverable report truthful", () => {
    const [okAct, okObs] = makeWriteAttempt({
      id: "c1",
      path: "/workspace/report.md",
      success: true,
      obsText: '{"written":true,"path":"/workspace/report.md"}',
    });
    const [refAct, refObs] = makeWriteAttempt({
      id: "c2",
      path: OUTSIDE_PATH,
      success: false,
      guard: true,
      notExecuted: true,
      obsText: '[Tool "file-write" was denied by tool policy. Reason: outside workspace root. Blocked — the call did not run.]',
    });
    const conditions = [artifactProduced("./report.md"), artifactProduced(OUTSIDE_PATH)];
    const delivery = verifyDelivery(conditions, {
      steps: [okAct, okObs, refAct, refObs],
      output: "done",
      fileExists: () => false,
    });

    expect(delivery.met).toEqual([artifactProduced("./report.md")]);
    expect(delivery.unmet).toEqual([]);
    expect(delivery.refused).toEqual([artifactProduced(OUTSIDE_PATH)]);

    // Deliverable report stays truthful: the refused file was NOT produced.
    const contract = compileRunContract(`Write report.md and save a copy to ${OUTSIDE_PATH}`);
    const report = computeDeliverableReport(contract, [okAct, okObs, refAct, refObs], "done");
    expect(report.find((d) => d.spec.includes("report.md"))?.produced).toBe(true);
    expect(report.find((d) => d.spec.includes(OUTSIDE_PATH))?.produced).toBe(false);
  });

  it("does NOT excuse an unattempted deliverable or a non-policy write failure", () => {
    const [badJsonAct, badJsonObs] = makeWriteAttempt({
      id: "c1",
      path: "/workspace/answer.json",
      success: false,
      obsText: "[Tool error: File write failed: Refusing to write answer.json: the content is not valid JSON]",
    });
    const conditions = [artifactProduced("./answer.json"), artifactProduced("./missing.md")];
    const state = makeStateWithConditions([badJsonAct, badJsonObs], conditions);
    const input: KernelInput = { task: "Write answer.json and missing.md" };

    const classified = classifyContractOutstanding(state, input, "Done.");
    expect(classified.blocking.length).toBe(2);
    expect(classified.blocking.some((b) => b.text.includes("./answer.json"))).toBe(true);
    expect(classified.blocking.some((b) => b.text.includes("./missing.md"))).toBe(true);
  });

  it("keeps explicit .withRequiredTools blocking even if a call to that tool was refused", () => {
    const [refAct, refObs] = makeWriteAttempt({
      id: "c1",
      path: OUTSIDE_PATH,
      success: false,
      obsText: `[Tool error: File write failed: Path traversal detected: ${OUTSIDE_PATH} outside the working root /workspace.]`,
    });
    const base = initialKernelState({
      taskId: "p1-explicit-required",
      strategy: "reactive",
      kernelType: "react",
      maxIterations: 8,
    });
    const state = transitionState(base, {
      iteration: 2,
      llmCalls: 2,
      steps: [refAct, refObs],
      meta: { ...base.meta, postConditions: [toolCalled("file-write")] },
    });
    const input: KernelInput = {
      task: "Write a file",
      requiredTools: ["file-write"],
    };

    const classified = classifyContractOutstanding(state, input, "Could not write.");
    expect(classified.blocking.some((b) => b.text.includes("`file-write`") && b.basis === "declared")).toBe(true);
  });
});

describe("typed failureKind 'refused' beats the refusal-text regex", () => {
  it("makeObservationResult preserves failureKind 'refused'", () => {
    const obs = makeObservationResult("file-write", false, "Access denied", { failureKind: "refused" });
    expect(obs.failureKind).toBe("refused");
  });

  it("steps and ledger entries typed 'refused' count as policy-refused even with opaque text", () => {
    const target = "/outside/secret.txt";
    const action = makeStep("action", `file-write(${target})`, {
      toolUsed: "file-write",
      toolCall: { id: "c-ref-1", name: "file-write", arguments: { path: target, content: "x" } },
    });
    const obs = makeStep("observation", "opaque-error-message", {
      toolUsed: "file-write",
      toolCallId: "c-ref-1",
      observationResult: makeObservationResult("file-write", false, "opaque-error-message", { failureKind: "refused" }),
    });
    expect(isPolicyRefusedWrite(target, [action, obs])).toBe(true);
    expect(isPolicyRefusedToolCall("file-write", [action, obs])).toBe(true);

    const ledger = appendEntries([], [
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", args: { path: target }, toolCallId: "c-ref-2" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", toolCallId: "c-ref-2", success: false, failureKind: "refused", preview: "opaque-ledger-message" },
    ]);
    expect(isPolicyRefusedWrite(target, [], ledger)).toBe(true);
    expect(isPolicyRefusedToolCall("file-write", [], ledger)).toBe(true);
  });

  it("isPolicyRefusalText flags allowed-roots refusals but not ENOENT", () => {
    expect(isPolicyRefusalText("Access denied: path not found in allowed roots")).toBe(true);
    expect(isPolicyRefusalText("ENOENT: no such file or directory, open '/workspace/missing.txt'")).toBe(false);
  });
});
