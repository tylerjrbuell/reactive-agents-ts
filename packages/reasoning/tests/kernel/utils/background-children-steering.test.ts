// Run: bun run repo test packages/reasoning/tests/kernel/utils/background-children-steering.test.ts
import { describe, expect, it } from "bun:test";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { rootContext, type RunControllerLike } from "@reactive-agents/core";
import { bindRun, runControllerSlot, withRunScope } from "@reactive-agents/core/internal/run-scope";
import type { ToolCallSpec } from "@reactive-agents/tools";
import { duplicateGuard } from "../../../src/kernel/capabilities/act/guard.js";
import { makeStep } from "../../../src/kernel/capabilities/sense/step-utils.js";
import { initialKernelState, type KernelInput, type KernelState } from "../../../src/kernel/state/kernel-state.js";
import {
  backgroundChildrenSlot,
  formatJoinedBackgroundChildren,
  tryAutoJoinBackgroundChildren,
  type BackgroundChildrenJoiner,
} from "../../../src/kernel/utils/background-children.js";
import { makeObservationResult } from "../../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput } from "../../../src/testing/kernel-fixtures.js";
import { fromKernelState } from "../../../src/assembly/from-kernel-state.js";
import { project } from "../../../src/assembly/project.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { ReasoningStep } from "../../../src/types/index.js";

function makeState(steps: ReasoningStep[] = []): KernelState {
  return {
    ...initialKernelState({
      maxIterations: 10,
      strategy: "react-kernel",
      kernelType: "react",
      taskId: "steering-wakeup-test",
    }),
    steps,
  };
}

function ran(tc: ToolCallSpec, content: string): ReasoningStep[] {
  return [
    makeStep("action", `${tc.name}(${JSON.stringify(tc.arguments)})`, { toolCall: tc }),
    makeStep("observation", content, {
      toolCallId: tc.id,
      observationResult: makeObservationResult(tc.name, true, content),
    }),
  ];
}

const input: KernelInput = makeKernelInput({
  task: "Coordinate sub-agents and processes",
  allToolSchemas: [
    { name: "manage-agents", description: "manage agents", parameters: [] },
    { name: "manage-processes", description: "manage processes", parameters: [] },
  ],
  availableToolSchemas: [
    { name: "manage-agents", description: "manage agents", parameters: [] },
    { name: "manage-processes", description: "manage processes", parameters: [] },
  ],
});

describe("Item 221 Slice A — steering wakeup during auto-join & live status guard", () => {
  it("wakes tryAutoJoinBackgroundChildren immediately when onSteeringQueued fires", async () => {
    let fireSteer: (() => void) | undefined;
    const runCtl: RunControllerLike = {
      checkpoint: async () => undefined,
      onSteeringQueued: (listener) => {
        fireSteer = listener;
        return () => {
          if (fireSteer === listener) fireSteer = undefined;
        };
      },
    };

    const joiner: BackgroundChildrenJoiner = {
      pendingCount: () => 1,
      joinAll: (wakeSignal) =>
        Effect.gen(function* () {
          const never = yield* Deferred.make<void>();
          if (wakeSignal !== undefined) {
            const raced = yield* Effect.raceFirst(
              Deferred.await(never).pipe(Effect.as("done" as const)),
              wakeSignal.pipe(Effect.as("steering" as const)),
            );
            if (raced === "steering") {
              return {
                finished: [
                  { id: "c1", name: "btc", status: "completed", success: true, summary: "BTC ready" },
                ],
                stillRunning: [{ id: "c2", name: "eth" }],
                timedOut: false,
                wokeBySteering: true,
              };
            }
          }
          return null;
        }),
    };

    const start = Date.now();
    const nextState = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.fork(tryAutoJoinBackgroundChildren(makeState(), "t-wake"));
        yield* Effect.sleep("25 millis");
        expect(fireSteer).toBeDefined();
        fireSteer!();
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(exit)).toBe(true);
        return Exit.isSuccess(exit) ? exit.value : null;
      }).pipe(
        withRunScope(
          rootContext("t-wake", "parent"),
          bindRun(runControllerSlot, runCtl),
          bindRun(backgroundChildrenSlot, joiner),
        ),
      ),
    );
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(1_000);
    expect(nextState).not.toBeNull();
    expect(nextState?.status).toBe("thinking");
    const lastObs = nextState?.steps[nextState.steps.length - 1]?.content ?? "";
    expect(lastObs).toContain("Paused auto-join because new user steering arrived");
    expect(lastObs).toContain("BTC ready");
    expect(lastObs).toContain("eth (c2)");
    expect(lastObs).not.toContain("Use these background sub-agent results to write your final answer");
  }, 10_000);

  it("exempts manage-processes(action='list') from duplicate_guard stale replay", () => {
    const state = makeState(
      ran(
        { id: "p1", name: "manage-processes", arguments: { action: "list" } },
        JSON.stringify([{ id: "proc-1", status: "running", elapsedMs: 500 }]),
      ),
    );
    expect(
      duplicateGuard({ id: "p2", name: "manage-processes", arguments: { action: "list" } }, state, input),
    ).toEqual({ pass: true });
  });

  it("formats failed background children truthfully with concise error details and never prints Still running when none are running", () => {
    const formatted = formatJoinedBackgroundChildren({
      finished: [
        {
          id: "c-fail",
          name: "docs-explorer",
          status: "failed",
          success: false,
          summary: "",
          error: "Verifier rejected: uninspected-spilled-observation",
        },
        {
          id: "c-ok",
          name: "code-scout",
          status: "completed",
          success: true,
          summary: "Found 3 matching files.",
        },
      ],
      stillRunning: [],
      timedOut: false,
      wokeBySteering: true,
    });

    expect(formatted).toContain('✗ Sub-agent "docs-explorer" (c-fail, failed):');
    expect(formatted).toContain("Error: Verifier rejected: uninspected-spilled-observation");
    expect(formatted).toContain('✓ Sub-agent "code-scout" (c-ok, completed):');
    expect(formatted).toContain("Found 3 matching files.");
    expect(formatted).not.toContain("Still running");
    expect(formatted).not.toContain("(no summary; status: failed)");
  });

  it("surfaces concise terminatedBy when a failed/partial child has empty summary", () => {
    const formatted = formatJoinedBackgroundChildren({
      finished: [
        {
          id: "c-iter",
          name: "airbnb-scout",
          status: "failed",
          success: false,
          summary: "",
          terminatedBy: "max_iterations",
        },
        {
          id: "c-both",
          name: "docs-scout",
          status: "stopped",
          success: false,
          summary: "",
          error: "Timed out waiting for MCP response",
          terminatedBy: "timeout",
        },
      ],
      stillRunning: [],
      timedOut: false,
    });

    expect(formatted).toContain("Error: terminatedBy: max_iterations");
    expect(formatted).toContain("Error: Timed out waiting for MCP response (terminatedBy: timeout)");
  });

  it("persists settled background_auto_join results durably in state.messages across follow-up manage-agents turns", async () => {
    const priorPrefix = [
      { role: "user" as const, content: "Dispatch 2 workers to research docs and airbnbs." },
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [{ id: "tc-spawn", name: "spawn-agents", arguments: { tasks: [] } }],
      },
      { role: "tool_result" as const, toolCallId: "tc-spawn", toolName: "spawn-agents", content: '{"spawned":2}' },
    ];
    const stateBeforeJoin: KernelState = {
      ...makeState(),
      messages: priorPrefix,
    };
    const joiner: BackgroundChildrenJoiner = {
      pendingCount: () => 2,
      joinAll: () =>
        Effect.succeed({
          finished: [
            { id: "c1", name: "docs-worker", status: "completed", success: true, summary: "Docs findings: 42 sections." },
            { id: "c2", name: "airbnb-worker", status: "failed", success: false, summary: "", terminatedBy: "max_iterations" },
          ],
          stillRunning: [],
          timedOut: false,
        }),
    };

    const afterJoin = await Effect.runPromise(
      tryAutoJoinBackgroundChildren(stateBeforeJoin, "t-durable-join").pipe(
        withRunScope(
          rootContext("t-durable-join", "parent"),
          bindRun(backgroundChildrenSlot, joiner),
        ),
      ),
    );

    expect(afterJoin).not.toBeNull();
    // Prefix stability: prior messages are preserved verbatim at indices 0..2
    expect(afterJoin!.messages.slice(0, priorPrefix.length)).toEqual(priorPrefix);
    // Durable child report is appended to state.messages, NOT only volatile pendingGuidance
    expect(afterJoin!.messages.length).toBe(priorPrefix.length + 1);
    const appendedMsg = afterJoin!.messages[priorPrefix.length]!;
    expect(appendedMsg.role).toBe("user");
    expect("durableReport" in appendedMsg && appendedMsg.durableReport).toBe(true);
    expect(appendedMsg.content).toContain("Docs findings: 42 sections.");
    expect(appendedMsg.content).toContain("Error: terminatedBy: max_iterations");
    expect(afterJoin!.pendingGuidance?.qualityGateHint).toBeUndefined();

    // Immediate turn projection (non-session): durable report appears in projected LLM messages
    // without clobbering the user goal or mutating the cached prefix.
    const immediateProjected = project(
      fromKernelState(
        afterJoin!,
        CONTEXT_PROFILES.frontier,
        { system: "You are a coordinator." },
        { schemas: [] },
        "Dispatch 2 workers to research docs and airbnbs.",
        undefined,
        "native-fc",
      ),
    );
    expect(immediateProjected.request.messages[0]).toEqual({
      role: "user",
      content: "Dispatch 2 workers to research docs and airbnbs.",
    });
    const immediateJoinMsg = immediateProjected.request.messages[3];
    expect(immediateJoinMsg?.role).toBe("user");
    expect(typeof immediateJoinMsg?.content === "string" && immediateJoinMsg.content.includes("Docs findings: 42 sections.")).toBe(true);
    expect(typeof immediateJoinMsg?.content === "string" && immediateJoinMsg.content.includes("Error: terminatedBy: max_iterations")).toBe(true);

    // Simulate a follow-up manage-agents tool turn appending to state.messages;
    // the durable child results block remains projected and prefix 0..3 stays byte-identical.
    const afterFollowUpState: KernelState = {
      ...afterJoin!,
      iteration: afterJoin!.iteration + 1,
      messages: [
        ...afterJoin!.messages,
        {
          role: "assistant" as const,
          content: "",
          toolCalls: [{ id: "tc-manage", name: "manage-agents", arguments: { action: "list" } }],
        },
        { role: "tool_result" as const, toolCallId: "tc-manage", toolName: "manage-agents", content: "[]" },
      ],
    };
    const followUpProjected = project(
      fromKernelState(
        afterFollowUpState,
        CONTEXT_PROFILES.frontier,
        { system: "You are a coordinator." },
        { schemas: [] },
        "Dispatch 2 workers to research docs and airbnbs.",
        undefined,
        "native-fc",
      ),
    );
    expect(followUpProjected.request.messages.slice(0, 4)).toEqual(
      immediateProjected.request.messages.slice(0, 4),
    );
    expect(
      followUpProjected.request.messages.some(
        (m) =>
          m.role === "user" &&
          typeof m.content === "string" &&
          m.content.includes("Docs findings: 42 sections.") &&
          m.content.includes("Error: terminatedBy: max_iterations"),
      ),
    ).toBe(true);
  });

  it("projects durable background_auto_join reports in session turns without clobbering currentGoalMsgIdx", async () => {
    const sessionPrefix = [
      { role: "user" as const, content: "Earlier session question", sessionTurn: true as const },
      { role: "assistant" as const, content: "Earlier session answer", sessionTurn: true as const },
      { role: "user" as const, content: "Current turn: run background research." },
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [{ id: "tc-spawn-s", name: "spawn-agents", arguments: { tasks: [] } }],
      },
      { role: "tool_result" as const, toolCallId: "tc-spawn-s", toolName: "spawn-agents", content: '{"spawned":1}' },
    ];
    const stateBeforeJoin: KernelState = {
      ...makeState(),
      messages: sessionPrefix,
    };
    const joiner: BackgroundChildrenJoiner = {
      pendingCount: () => 1,
      joinAll: () =>
        Effect.succeed({
          finished: [
            { id: "c-sess", name: "session-worker", status: "completed", success: true, summary: "Session worker report: 7 hits." },
          ],
          stillRunning: [],
          timedOut: false,
        }),
    };

    const afterJoin = await Effect.runPromise(
      tryAutoJoinBackgroundChildren(stateBeforeJoin, "t-session-durable-join").pipe(
        withRunScope(
          rootContext("t-session-durable-join", "parent"),
          bindRun(backgroundChildrenSlot, joiner),
        ),
      ),
    );
    expect(afterJoin).not.toBeNull();

    const immediateInput = fromKernelState(
      afterJoin!,
      CONTEXT_PROFILES.frontier,
      { system: "You are a coordinator." },
      { schemas: [] },
      "Current turn: run background research.",
      undefined,
      "native-fc",
    );
    // Goal event must remain the actual current-turn user goal, never the durable report.
    expect(immediateInput.log.byKind("goal").at(-1)?.text).toBe("Current turn: run background research.");
    expect(immediateInput.log.byKind("durable_report").length).toBe(1);

    const immediateProjected = project(immediateInput);
    expect(immediateProjected.request.messages[0]).toEqual({ role: "user", content: "Earlier session question" });
    expect(immediateProjected.request.messages[1]).toEqual({ role: "assistant", content: "Earlier session answer" });
    expect(immediateProjected.request.messages[2]).toEqual({ role: "user", content: "Current turn: run background research." });
    expect(
      immediateProjected.request.messages[5]?.role === "user" &&
        typeof immediateProjected.request.messages[5]?.content === "string" &&
        immediateProjected.request.messages[5].content.includes("Session worker report: 7 hits."),
    ).toBe(true);

    // Follow-up tool turn in session: prefix 0..5 stays byte-identical and report remains projected.
    const afterFollowUpState: KernelState = {
      ...afterJoin!,
      iteration: afterJoin!.iteration + 1,
      messages: [
        ...afterJoin!.messages,
        {
          role: "assistant" as const,
          content: "",
          toolCalls: [{ id: "tc-manage-s", name: "manage-agents", arguments: { action: "list" } }],
        },
        { role: "tool_result" as const, toolCallId: "tc-manage-s", toolName: "manage-agents", content: "[]" },
      ],
    };
    const followUpProjected = project(
      fromKernelState(
        afterFollowUpState,
        CONTEXT_PROFILES.frontier,
        { system: "You are a coordinator." },
        { schemas: [] },
        "Current turn: run background research.",
        undefined,
        "native-fc",
      ),
    );
    expect(followUpProjected.request.messages.slice(0, 6)).toEqual(
      immediateProjected.request.messages.slice(0, 6),
    );
    expect(
      followUpProjected.request.messages.some(
        (m) =>
          m.role === "user" &&
          typeof m.content === "string" &&
          m.content.includes("Session worker report: 7 hits."),
      ),
    ).toBe(true);
  });
});
