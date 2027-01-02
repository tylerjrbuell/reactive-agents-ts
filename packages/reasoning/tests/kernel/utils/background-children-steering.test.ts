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
});
