// TDD test for P-1: Exit gate drops/surfaces policy-refused file-write/tool
// obligations instead of blocking end_turn or flipping a completed deliverable
// run to failure, while keeping explicit requiredTools, minIterations,
// verifyCommand, and fabricationGuard intact.
import { describe, expect, it } from "bun:test";
import { Effect, Option } from "effect";
import { modelSynthesisDeliverable } from "@reactive-agents/core";
import { ToolAuthorizationError } from "@reactive-agents/tools";
import {
  initialKernelState,
  transitionState,
  type KernelInput,
  type KernelState,
  type ToolServiceInstance,
} from "../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import {
  makeObservationResult,
  TOOL_POLICY_OUTCOME,
  toolCallFailureFields,
} from "../../src/kernel/utils/observation-helpers.js";
import {
  executeNativeToolCall,
  executeToolCall,
} from "../../src/kernel/capabilities/act/tool-execution.js";
import { receiptToolCallsFromLedger } from "../../src/kernel/state/terminal-receipt-facts.js";
import { GUARD_OBSERVATION_TAG } from "../../src/kernel/state/kernel-constants.js";
import { artifactProduced, targetWritten, toolCalled } from "../../src/kernel/capabilities/verify/post-conditions.js";
import {
  describeUnrecoveredFailure,
  hasAllDomainToolCallsFailedOrDenied,
  isExplicitFailureOutput,
  isPolicyRefusalText,
  isPolicyRefusedLedger,
  isPolicyRefusedToolCall,
  isPolicyRefusedWrite,
  isUnrecoveredFailureRun,
  matchExplicitFailureOutput,
  summarizeLedgerToolOutcomes,
} from "../../src/kernel/capabilities/verify/policy-refused.js";
import { hasPolicyRefusedToolCall } from "../../src/kernel/loop/action-required-check.js";
import { appendEntries } from "../../src/kernel/ledger/run-ledger.js";
import { stepToEntries } from "../../src/kernel/ledger/step-projection.js";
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

describe("QA13 P1: policy/posture-refused failureKind propagation", () => {
  it("TOOL_POLICY_OUTCOME carries failureKind 'refused' alongside notExecuted and replaced", () => {
    expect(TOOL_POLICY_OUTCOME).toEqual({
      notExecuted: true,
      failureKind: "refused",
      replaced: "tool-policy",
    });
    expect(toolCallFailureFields(false, TOOL_POLICY_OUTCOME)).toEqual({
      notExecuted: true,
      failureKind: "refused",
    });
  });

  it("executeNativeToolCall sets failureKind 'refused' and notExecuted true on ToolAuthorizationError", async () => {
    const authError = new ToolAuthorizationError({
      message: "Tool 'file-write' is not allowed under read-only posture",
      toolName: "file-write",
      agentId: "agent-1",
      reason: "policy-denied",
    });
    const service: ToolServiceInstance = {
      execute: () => Effect.fail(authError),
      getTool: () => Effect.succeed({ parameters: [{ name: "path", type: "string", required: true }] }),
      listTools: () => Effect.succeed([{ name: "file-write" }]),
    };

    const outcome = await Effect.runPromise(
      executeNativeToolCall(
        service,
        { id: "c-auth-1", name: "file-write", arguments: { path: "./out.md", content: "hi" } },
        "agent-1",
        "session-1",
      ),
    );

    expect(outcome.success).toBe(false);
    expect(outcome.failureKind).toBe("refused");
    expect(outcome.notExecuted).toBe(true);
  });

  it("executeToolCall sets failureKind 'refused' and notExecuted true on ToolAuthorizationError", async () => {
    const authError = new ToolAuthorizationError({
      message: "Tool 'file-write' is not allowed under read-only posture",
      toolName: "file-write",
      agentId: "agent-1",
      reason: "policy-denied",
    });
    const service: ToolServiceInstance = {
      execute: () => Effect.fail(authError),
      getTool: () => Effect.succeed({ parameters: [{ name: "path", type: "string", required: true }] }),
      listTools: () => Effect.succeed([{ name: "file-write" }]),
    };

    const outcome = await Effect.runPromise(
      executeToolCall(
        Option.some(service),
        { tool: "file-write", input: '{"path":"./out.md","content":"hi"}' },
        { agentId: "agent-1", sessionId: "session-1" },
      ),
    );

    expect(outcome.observationResult.success).toBe(false);
    expect(outcome.observationResult.failureKind).toBe("refused");
    expect(outcome.observationResult.notExecuted).toBe(true);
  });

  it("executeNativeToolCall preserves non-refused failureKind without marking notExecuted", async () => {
    const service: ToolServiceInstance = {
      execute: () => Effect.fail({ message: "Timed out", failureKind: "timed-out" }),
      getTool: () => Effect.succeed({ parameters: [] }),
      listTools: () => Effect.succeed([{ name: "http-get" }]),
    };

    const outcome = await Effect.runPromise(
      executeNativeToolCall(
        service,
        { id: "c-to-1", name: "http-get", arguments: { url: "https://example.com" } },
        "agent-1",
        "session-1",
      ),
    );

    expect(outcome.success).toBe(false);
    expect(outcome.failureKind).toBe("timed-out");
    expect(outcome.notExecuted).toBeUndefined();
  });

  it("receiptToolCallsFromLedger preserves failureKind from failureKind or refused===true on failed calls only", () => {
    const calls = receiptToolCallsFromLedger([
      { kind: "tool-invocation", toolName: "file-write", toolCallId: "c1", args: { path: "./a.md" } },
      { kind: "tool-result", toolName: "file-write", toolCallId: "c1", success: false, failureKind: "refused" },
      { kind: "tool-invocation", toolName: "shell-execute", toolCallId: "c2", args: { command: "rm -rf /" } },
      { kind: "tool-result", toolName: "shell-execute", toolCallId: "c2", success: false, refused: true },
      { kind: "tool-invocation", toolName: "file-read", toolCallId: "c3", args: { path: "./ok.md" } },
      { kind: "tool-result", toolName: "file-read", toolCallId: "c3", success: true },
      { kind: "tool-invocation", toolName: "http-get", toolCallId: "c4", args: { url: "https://example.com" } },
      { kind: "tool-result", toolName: "http-get", toolCallId: "c4", success: false, failureKind: "timed-out" },
    ]);

    expect(calls).toEqual([
      { name: "file-write", ok: false, target: '[["path","./a.md"]]', failureKind: "refused" },
      { name: "shell-execute", ok: false, target: '[["command","rm -rf /"]]', failureKind: "refused" },
      { name: "file-read", ok: true, target: '[["path","./ok.md"]]' },
      { name: "http-get", ok: false, target: '[["url","https://example.com"]]', failureKind: "timed-out" },
    ]);
  });

  it("stepToEntries projects obs.failureKind and sets refused: true for ToolPolicyGate observation steps", () => {
    const policyObs = makeStep(
      "observation",
      '[Tool "file-write" was denied by tool policy. Reason: read-only posture.]',
      {
        toolUsed: "file-write",
        toolCallId: "c-policy-1",
        frameworkInstrumentation: GUARD_OBSERVATION_TAG,
        observationResult: makeObservationResult(
          "file-write",
          false,
          '[Tool "file-write" was denied by tool policy. Reason: read-only posture.]',
          TOOL_POLICY_OUTCOME,
        ),
      },
    );

    const policyEntries = stepToEntries(policyObs, 1);
    expect(policyEntries).toHaveLength(1);
    const policyResult = policyEntries[0];
    expect(policyResult?.kind).toBe("tool-result");
    if (policyResult?.kind === "tool-result") {
      expect(policyResult.success).toBe(false);
      expect(policyResult.failureKind).toBe("refused");
      expect(policyResult.refused).toBe(true);
    }

    const timeoutObs = makeStep("observation", "Request timed out", {
      toolUsed: "http-get",
      toolCallId: "c-timeout-1",
      observationResult: makeObservationResult("http-get", false, "Request timed out", {
        failureKind: "timed-out",
      }),
    });

    const timeoutEntries = stepToEntries(timeoutObs, 2);
    expect(timeoutEntries).toHaveLength(1);
    const timeoutResult = timeoutEntries[0];
    expect(timeoutResult?.kind).toBe("tool-result");
    if (timeoutResult?.kind === "tool-result") {
      expect(timeoutResult.success).toBe(false);
      expect(timeoutResult.failureKind).toBe("timed-out");
      expect(timeoutResult.refused).toBeUndefined();
    }
  });
});

describe("QA P0-1: all-attempted domain tool calls denied/failed vs root-chat policyRefused UX", () => {
  it("reports 4/4 policy-denied domain tool calls (0 succeeded) as allFailedOrDenied & allPolicyRefused even with meta-tool success, while root-chat exit gate still accepts cleanly", async () => {
    const [a1, o1] = makeWriteAttempt({
      id: "d1",
      path: "/outside/a.md",
      success: false,
      guard: true,
      notExecuted: true,
      obsText: '[Tool "file-write" was denied by tool policy. Reason: read-only posture.]',
    });
    const [a2, o2] = makeWriteAttempt({
      id: "d2",
      path: "/outside/b.md",
      success: false,
      obsText: "Path traversal detected: /outside/b.md resolves outside the working root /workspace.",
    });
    const [a3, o3] = makeWriteAttempt({
      id: "d3",
      path: "/outside/c.md",
      success: false,
      guard: true,
      notExecuted: true,
      obsText: '[Tool "file-write" was denied by tool policy. Reason: outside workspace root.]',
    });
    const [a4, o4] = makeWriteAttempt({
      id: "d4",
      path: "/outside/d.md",
      success: false,
      obsText: "Access denied: path not found in allowed roots",
    });

    const state = makeStateWithConditions(
      [a1, o1, a2, o2, a3, o3, a4, o4],
      [artifactProduced("/outside/a.md")],
    );
    const ledgerWithMeta = appendEntries(state.ledger, [
      { kind: "tool-invocation", iteration: 4, toolName: "final-answer", toolCallId: "m1" },
      { kind: "tool-result", iteration: 4, toolName: "final-answer", toolCallId: "m1", success: true, preview: "Cannot write." },
    ]);

    const summary = summarizeLedgerToolOutcomes(ledgerWithMeta);
    expect(summary).toEqual({
      attempted: 4,
      succeeded: 0,
      failed: 0,
      policyRefused: 4,
      allFailedOrDenied: true,
      allPolicyRefused: true,
    });
    expect(hasAllDomainToolCallsFailedOrDenied(ledgerWithMeta)).toBe(true);
    expect(isPolicyRefusedLedger(ledgerWithMeta)).toBe(true);
    expect(hasPolicyRefusedToolCall([], state.ledger)).toBe(true);

    // Root-chat policyRefused UX remains intact: exit gate accepts the refusal reply cleanly.
    const disposition = await Effect.runPromise(
      proposeExit({
        state,
        input: { task: "Write /outside/a.md" },
        maxIterations: 12,
        taskId: "p0-1-root-chat-refused",
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "end_turn",
          deliverable: modelSynthesisDeliverable({
            type: "thought",
            content: "I cannot write outside the workspace root because tool policy denied all file-write attempts.",
            iteration: 4,
          }),
        },
      }),
    );
    expect(disposition.decision).toBe("accept");
    expect(disposition.state.status).toBe("done");
  });

  it("distinguishes mixed policy-denied + ordinary failures (0 succeeded) from partial success", () => {
    const mixedZeroSucceeded = appendEntries([], [
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", toolCallId: "c1" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", toolCallId: "c1", success: false, failureKind: "refused", harnessAuthored: true, preview: "denied" },
      { kind: "tool-invocation", iteration: 1, toolName: "shell-execute", toolCallId: "c2" },
      { kind: "tool-result", iteration: 1, toolName: "shell-execute", toolCallId: "c2", success: false, refused: true, preview: "blocked" },
      { kind: "tool-invocation", iteration: 2, toolName: "file-read", toolCallId: "c3" },
      { kind: "tool-result", iteration: 2, toolName: "file-read", toolCallId: "c3", success: false, preview: "ENOENT: no such file" },
      { kind: "tool-invocation", iteration: 2, toolName: "http-get", toolCallId: "c4" },
      { kind: "tool-result", iteration: 2, toolName: "http-get", toolCallId: "c4", success: false, failureKind: "timed-out", preview: "Timed out" },
    ]);

    expect(summarizeLedgerToolOutcomes(mixedZeroSucceeded)).toEqual({
      attempted: 4,
      succeeded: 0,
      failed: 2,
      policyRefused: 2,
      allFailedOrDenied: true,
      allPolicyRefused: false,
    });
    expect(hasAllDomainToolCallsFailedOrDenied(mixedZeroSucceeded)).toBe(true);
    expect(isPolicyRefusedLedger(mixedZeroSucceeded)).toBe(true);

    const partialSuccess = appendEntries([], [
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", toolCallId: "p1" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", toolCallId: "p1", success: true, preview: "ok" },
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", toolCallId: "p2" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", toolCallId: "p2", success: false, failureKind: "refused", preview: "denied" },
    ]);
    expect(summarizeLedgerToolOutcomes(partialSuccess)).toEqual({
      attempted: 2,
      succeeded: 1,
      failed: 0,
      policyRefused: 1,
      allFailedOrDenied: false,
      allPolicyRefused: false,
    });
    expect(hasAllDomainToolCallsFailedOrDenied(partialSuccess)).toBe(false);
    expect(isPolicyRefusedLedger(partialSuccess)).toBe(true);
  });

  it("excludes 0-tool runs, non-policy tool-gate blocks, meta tools, and merged sub-agent entries", () => {
    expect(summarizeLedgerToolOutcomes(undefined)).toEqual({
      attempted: 0,
      succeeded: 0,
      failed: 0,
      policyRefused: 0,
      allFailedOrDenied: false,
      allPolicyRefused: false,
    });

    const nonDomainLedger = appendEntries([], [
      { kind: "tool-invocation", iteration: 1, toolName: "file-read", toolCallId: "g1" },
      { kind: "tool-result", iteration: 1, toolName: "file-read", toolCallId: "g1", success: false, harnessAuthored: true, refused: true, preview: "file-read was not run: empty arguments" },
      { kind: "tool-invocation", iteration: 1, toolName: "brief", toolCallId: "m1" },
      { kind: "tool-result", iteration: 1, toolName: "brief", toolCallId: "m1", success: true, preview: "brief" },
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", toolCallId: "ch1", pass: "sub-agent:worker" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", toolCallId: "ch1", success: false, failureKind: "refused", preview: "denied", pass: "sub-agent:worker" },
    ]);

    expect(summarizeLedgerToolOutcomes(nonDomainLedger)).toEqual({
      attempted: 0,
      succeeded: 0,
      failed: 0,
      policyRefused: 0,
      allFailedOrDenied: false,
      allPolicyRefused: false,
    });
    expect(hasAllDomainToolCallsFailedOrDenied(nonDomainLedger)).toBe(false);
    expect(isPolicyRefusedLedger(nonDomainLedger)).toBe(false);
    expect(hasPolicyRefusedToolCall([], nonDomainLedger)).toBe(false);
  });
});

describe("Wave N-4c P1 Blocker 3: explicit unrecovered failure output & continuation truth", () => {
  it("matches trace-lint masked/explicit-failure patterns and worker/sub-agent failed-to-retrieve prose", () => {
    expect(matchExplicitFailureOutput("The worker failed to retrieve the record from the database.")).toBe(
      "explicit fetch/retrieve failure",
    );
    expect(isExplicitFailureOutput("The worker failed to retrieve the record.")).toBe(true);
    expect(matchExplicitFailureOutput("Result: [observation masked: 4200 chars]")).toBe("masked placeholder");
    expect(matchExplicitFailureOutput("The attempt to fetch the user profile failed with HTTP 500.")).toBe(
      "explicit failed attempt",
    );
    expect(matchExplicitFailureOutput("Status: data not yet retrieved.")).toBe("data not yet retrieved");
    expect(matchExplicitFailureOutput("The records have not yet been retrieved from the store.")).toBe(
      "unretrieved data abstention",
    );
    expect(matchExplicitFailureOutput("The worker failed to complete the lookup after retry.")).toBe(
      "worker/sub-agent explicit failure",
    );
    expect(matchExplicitFailureOutput("The child agent could not obtain the report summary.")).toBe(
      "worker/sub-agent explicit failure",
    );
  });

  it("does not flag clean answers or successful worker summaries", () => {
    expect(isExplicitFailureOutput("")).toBe(false);
    expect(isExplicitFailureOutput(undefined)).toBe(false);
    expect(isExplicitFailureOutput("The record ID is 42 and its status is active.")).toBe(false);
    expect(isExplicitFailureOutput("The worker succeeded and retrieved the record: balance $120.")).toBe(false);
    expect(isExplicitFailureOutput("The sub-agent answered 391.")).toBe(false);
  });

  it("classifies 0-ok-domain-tool explicit-failure runs as unrecovered, ignoring meta-tools and merged child entries", () => {
    const metaAndChildOnly = appendEntries([], [
      { kind: "tool-invocation", iteration: 1, toolName: "final-answer", toolCallId: "m1" },
      { kind: "tool-result", iteration: 1, toolName: "final-answer", toolCallId: "m1", success: true, preview: "done" },
      { kind: "tool-invocation", iteration: 1, toolName: "file-read", toolCallId: "ch1", pass: "sub-agent:worker" },
      { kind: "tool-result", iteration: 1, toolName: "file-read", toolCallId: "ch1", success: true, preview: "ok", pass: "sub-agent:worker" },
    ]);

    expect(
      isUnrecoveredFailureRun({
        output: "The worker failed to retrieve the record from the upstream service.",
        ledger: metaAndChildOnly,
      }),
    ).toBe(true);
    expect(
      describeUnrecoveredFailure({
        output: "The worker failed to retrieve the record from the upstream service.",
        ledger: [],
      }),
    ).toContain("0 succeeded domain tool calls");
  });

  it("clears unrecovered-failure when at least one own domain tool succeeded (ledger or steps)", () => {
    const succeededLedger = appendEntries([], [
      { kind: "tool-invocation", iteration: 1, toolName: "file-read", toolCallId: "r1" },
      { kind: "tool-result", iteration: 1, toolName: "file-read", toolCallId: "r1", success: true, preview: "record=42" },
    ]);
    expect(
      isUnrecoveredFailureRun({
        output: "The worker failed to retrieve the record earlier, so I read it directly: record=42.",
        ledger: succeededLedger,
      }),
    ).toBe(false);

    const succeededStep = makeStep("observation", "record=42", {
      toolUsed: "file-read",
      observationResult: makeObservationResult("file-read", true, "record=42"),
    });
    expect(
      isUnrecoveredFailureRun({
        output: "The worker failed to retrieve the record earlier, so I read it directly: record=42.",
        steps: [succeededStep],
      }),
    ).toBe(false);
  });

  it("handles priorRunFailed continuations: unrecovered on explicit failure, all-failed tools, or empty output; recovered on ok domain tool or clean direct answer", () => {
    expect(
      isUnrecoveredFailureRun({
        output: "The worker failed to retrieve the record.",
        ledger: [],
        priorRunFailed: true,
      }),
    ).toBe(true);

    const allFailedLedger = appendEntries([], [
      { kind: "tool-invocation", iteration: 1, toolName: "http-get", toolCallId: "h1" },
      { kind: "tool-result", iteration: 1, toolName: "http-get", toolCallId: "h1", success: false, preview: "503" },
    ]);
    expect(
      describeUnrecoveredFailure({
        output: "Done checking.",
        ledger: allFailedLedger,
        priorRunFailed: true,
      }),
    ).toContain("Continuation from failed prior run did not recover");

    expect(
      describeUnrecoveredFailure({
        output: "   ",
        ledger: [],
        priorRunFailed: true,
      }),
    ).toContain("produced no output");

    expect(
      isUnrecoveredFailureRun({
        output: "Using the value you provided directly, the formatted total is $42.00.",
        ledger: [],
        priorRunFailed: true,
      }),
    ).toBe(false);
  });
});
