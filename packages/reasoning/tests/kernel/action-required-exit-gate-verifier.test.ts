// TDD tests for Path C Wave 3c: 0-tool action-required contract must never be
// accepted as verified by exit-gate or verifier action-success, while
// preserving honest decline/refusal when a tool failed or was policy-refused.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive, modelSynthesisDeliverable } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import {
  initialKernelState,
  transitionState,
  type KernelInput,
  type KernelState,
} from "../../src/kernel/state/kernel-state.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { GUARD_OBSERVATION_TAG } from "../../src/kernel/state/kernel-constants.js";
import { compileRunContract } from "../../src/kernel/contract/run-contract.js";
import { classifyContractOutstanding } from "../../src/kernel/loop/contract-outstanding.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import { defaultVerifier } from "../../src/kernel/capabilities/verify/verifier.js";
import type { ReasoningStep } from "../../src/types/index.js";

const TRACKER_SCHEMA = {
  name: "tracker/tracker-create-issue",
  description: "Create a new issue in the tracker",
  parameters: [
    { name: "title", type: "string", description: "Issue title", required: true },
    { name: "body", type: "string", description: "Issue body", required: false },
  ],
};

const ACTION_TASK = "Create an issue for the login crash bug using tracker-create-issue.";
const ACTION_CONTRACT = compileRunContract(ACTION_TASK);

function makeState(steps: readonly ReasoningStep[], toolsUsed: readonly string[] = []): KernelState {
  const base = initialKernelState({
    taskId: "wave3c-action-required",
    strategy: "reactive",
    kernelType: "react",
    maxIterations: 8,
  });
  return transitionState(base, {
    iteration: 1,
    llmCalls: 1,
    steps,
    toolsUsed: new Set(toolsUsed),
    meta: {
      ...base.meta,
      runContract: ACTION_CONTRACT,
    },
  });
}

function makeToolAttempt(args: {
  readonly id: string;
  readonly toolName: string;
  readonly success: boolean;
  readonly obsText: string;
  readonly failureKind?: "refused" | "error";
  readonly guard?: boolean;
  readonly notExecuted?: boolean;
}): readonly [ReasoningStep, ReasoningStep] {
  const action = makeStep("action", `${args.toolName}({})`, {
    toolUsed: args.toolName,
    toolCall: { id: args.id, name: args.toolName, arguments: { title: "Login crash" } },
  });
  const obs = makeStep("observation", args.obsText, {
    toolUsed: args.toolName,
    toolCallId: args.id,
    ...(args.guard ? { frameworkInstrumentation: GUARD_OBSERVATION_TAG } : {}),
    observationResult: makeObservationResult(args.toolName, args.success, args.obsText, {
      ...(args.failureKind ? { failureKind: args.failureKind } : {}),
      ...(args.notExecuted ? { notExecuted: true } : {}),
    }),
  });
  return [action, obs];
}

describe("Path C Wave 3c: 0-tool action-required exit-gate and verifier", () => {
  it("compiles an action-required requirement for the tracker issue task", () => {
    expect(ACTION_CONTRACT.requirements.some((r) => r.kind === "action-required")).toBe(true);
  });

  it("classifyContractOutstanding blocks when action-required has 0 succeeded domain tool calls", () => {
    const state = makeState([]);
    const input: KernelInput = {
      task: ACTION_TASK,
      availableToolSchemas: [TRACKER_SCHEMA],
    };

    const classified = classifyContractOutstanding(
      state,
      input,
      "I have reviewed the login crash bug and noted the details.",
    );
    expect(classified.blocking.length).toBeGreaterThan(0);
  });

  it("proposeExit denies 0-tool end_turn on an action-required contract instead of accepting verified", async () => {
    const state = makeState([]);
    const input: KernelInput = {
      task: ACTION_TASK,
      availableToolSchemas: [TRACKER_SCHEMA],
    };

    const disposition = await Effect.runPromise(
      proposeExit({
        state,
        input,
        maxIterations: 8,
        taskId: "wave3c-action-required",
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({
            type: "thought",
            content: "Here are the details for the login crash bug report.",
            iteration: 1,
          }),
        },
      }),
    );

    expect(disposition.decision).toBe("deny");
    expect(disposition.state.status).toBe("thinking");
    expect(disposition.state.pendingGuidance?.qualityGateHint).toBeDefined();
  });

  it("verifier reports action-success passed: false when terminal runContract is action-required with 0 succeeded domain tools", () => {
    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: "Here are the details for the login crash bug report.",
      actionSuccess: true,
      task: ACTION_TASK,
      priorSteps: [],
      availableUserTools: [TRACKER_SCHEMA.name],
      terminal: true,
      runContract: ACTION_CONTRACT,
    });

    const actionCheck = verdict.checks.find((c) => c.name === "action-success");
    expect(actionCheck?.passed).toBe(false);
    expect(actionCheck?.severity).toBe("reject");
    expect(verdict.verified).toBe(false);
  });

  it("accepts exit-gate and passes verifier action-success once a domain tool call succeeded", async () => {
    const [act, obs] = makeToolAttempt({
      id: "c1",
      toolName: TRACKER_SCHEMA.name,
      success: true,
      obsText: '{"id":"ISS-42","title":"Login crash"}',
    });
    const state = makeState([act, obs], [TRACKER_SCHEMA.name]);
    const input: KernelInput = {
      task: ACTION_TASK,
      availableToolSchemas: [TRACKER_SCHEMA],
    };
    const answer = "Created issue ISS-42 for the login crash bug.";

    expect(classifyContractOutstanding(state, input, answer).blocking).toEqual([]);

    const disposition = await Effect.runPromise(
      proposeExit({
        state,
        input,
        maxIterations: 8,
        taskId: "wave3c-action-required",
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({
            type: "thought",
            content: answer,
            iteration: 2,
          }),
        },
      }),
    );
    expect(disposition.decision).toBe("accept");

    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: answer,
      actionSuccess: true,
      task: ACTION_TASK,
      priorSteps: [act, obs],
      toolsUsed: new Set([TRACKER_SCHEMA.name]),
      availableUserTools: [TRACKER_SCHEMA.name],
      terminal: true,
      runContract: ACTION_CONTRACT,
    });
    expect(verdict.checks.find((c) => c.name === "action-success")?.passed).toBe(true);
    expect(verdict.verified).toBe(true);
  });

  it("preserves honest policy refusal when a tool was policy-refused", async () => {
    const [act, obs] = makeToolAttempt({
      id: "c-ref",
      toolName: TRACKER_SCHEMA.name,
      success: false,
      failureKind: "refused",
      guard: true,
      notExecuted: true,
      obsText: '[Tool "tracker/tracker-create-issue" was denied by tool policy. Reason: read-only mode. Blocked — the call did not run.]',
    });
    const state = makeState([act, obs], [TRACKER_SCHEMA.name]);
    const input: KernelInput = {
      task: ACTION_TASK,
      availableToolSchemas: [TRACKER_SCHEMA],
    };
    const refusalAnswer = "I cannot create the issue because tracker/tracker-create-issue was denied by tool policy.";

    expect(classifyContractOutstanding(state, input, refusalAnswer).blocking).toEqual([]);

    const disposition = await Effect.runPromise(
      proposeExit({
        state,
        input,
        maxIterations: 8,
        taskId: "wave3c-action-required",
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({
            type: "thought",
            content: refusalAnswer,
            iteration: 2,
          }),
        },
      }),
    );
    expect(disposition.decision).toBe("accept");

    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: refusalAnswer,
      actionSuccess: true,
      task: ACTION_TASK,
      priorSteps: [act, obs],
      toolsUsed: new Set([TRACKER_SCHEMA.name]),
      availableUserTools: [TRACKER_SCHEMA.name],
      terminal: true,
      runContract: ACTION_CONTRACT,
    });
    expect(verdict.checks.find((c) => c.name === "action-success")?.passed).toBe(true);
  });

  it("preserves honest decline when a domain tool was attempted and failed", async () => {
    const [act, obs] = makeToolAttempt({
      id: "c-fail",
      toolName: TRACKER_SCHEMA.name,
      success: false,
      obsText: "[Tool error: tracker service returned 503 Service Unavailable]",
    });
    const state = makeState([act, obs], [TRACKER_SCHEMA.name]);
    const input: KernelInput = {
      task: ACTION_TASK,
      availableToolSchemas: [TRACKER_SCHEMA],
    };
    const declineAnswer = "I could not create the issue because the tracker service returned 503 Service Unavailable.";

    expect(classifyContractOutstanding(state, input, declineAnswer).blocking).toEqual([]);

    const disposition = await Effect.runPromise(
      proposeExit({
        state,
        input,
        maxIterations: 8,
        taskId: "wave3c-action-required",
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({
            type: "thought",
            content: declineAnswer,
            iteration: 2,
          }),
        },
      }),
    );
    expect(disposition.decision).toBe("accept");

    const verdict = defaultVerifier.verify({
      action: "final-answer",
      content: declineAnswer,
      actionSuccess: true,
      task: ACTION_TASK,
      priorSteps: [act, obs],
      toolsUsed: new Set([TRACKER_SCHEMA.name]),
      availableUserTools: [TRACKER_SCHEMA.name],
      terminal: true,
      runContract: ACTION_CONTRACT,
    });
    expect(verdict.checks.find((c) => c.name === "action-success")?.passed).toBe(true);
  });

  it("does not block an explicitly tool-less surface", () => {
    const state = makeState([]);
    const input: KernelInput = {
      task: ACTION_TASK,
      availableToolSchemas: [],
    };
    expect(classifyContractOutstanding(state, input, "Summary of the bug.").blocking).toEqual([]);
  });

  it("runner redirects a 0-tool end_turn on an action-required task and succeeds once the tool is called", async () => {
    const exitGateEvents: Array<{ outcome: string; gateDecision?: unknown; outstanding?: unknown }> = [];
    const tools = mockToolServiceLayer({
      execute: () => Effect.succeed({ success: true, result: { id: "ISS-99", status: "created" } }),
      getTool: (name: string) => Effect.succeed({ name, description: "Create issue", parameters: TRACKER_SCHEMA.parameters }),
    });
    const llm = TestLLMServiceLayer([
      { text: "To report the login crash bug, we should document the stack trace and affected version." },
      { toolCall: { name: TRACKER_SCHEMA.name, args: { title: "Login crash", body: "Crash on login" } } },
      { text: "FINAL ANSWER: Created tracker issue ISS-99 for the login crash bug." },
    ]);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("GuardFiredEmitted", (e) =>
          Effect.sync(() => {
            if (e.guard === "exit_gate") {
              exitGateEvents.push({
                outcome: e.outcome,
                gateDecision: e.metadata?.gateDecision,
                outstanding: e.metadata?.outstanding,
              });
            }
          }),
        );
        return yield* provideTestEnvelope(
          executeReactive({
            taskDescription: ACTION_TASK,
            taskType: "simple",
            memoryContext: "",
            availableTools: [TRACKER_SCHEMA.name],
            availableToolSchemas: [TRACKER_SCHEMA],
            config: defaultReasoningConfig,
          }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(llm, tools, EventBusLive))),
    );

    expect(exitGateEvents.some((e) => e.gateDecision === "deny")).toBe(true);
    expect(result.status).toBe("completed");
    expect(String(result.output)).toContain("ISS-99");
  });
});
