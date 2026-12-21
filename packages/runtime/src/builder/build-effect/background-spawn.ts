/**
 * background-spawn.ts: start a sub-agent that outlives the tool call that
 * spawned it (`spawn-agent` / `spawn-agents` with `background: true`).
 *
 * A blocking spawn forks the child into the tool call's own scope and awaits
 * it. A background child instead forks into the run's lifetime scope
 * (`ChildAgents.lifetime()`, child-agents.ts), so it keeps running after the
 * spawn call returns `{ childId, name, status: "running" }`. An observer in the
 * same scope records the finished `SubAgentResult` into the registry's bounded
 * store, where `manage-agents` (manage-agents-handler.ts) reads it. Closing
 * the run's lifetime scope interrupts any child still running.
 */
import { Effect, Scope } from "effect";
import { backgroundNextStep, type BackgroundSpawnResult, type SubAgentResult } from "@reactive-agents/tools";
import { getRunSlot } from "@reactive-agents/core/internal/run-scope";
import { childAgentsSlot } from "../../child-agents.js";
import type { RunBudgetArmLimits } from "../../engine/run-budget-arm.js";
import { refusedSpawnResult } from "./sub-agent-delegation-policy.js";
import {
  startSubAgentTask,
  type SubAgentExecutorDeps,
  type SubAgentRuntimeShared,
  type SubAgentTaskArgs,
} from "./sub-agent-executor.js";

/** A strict cost ceiling (`.withBudget({ costLimit, strict: true })`) is armed on the spawning run. */
const hasStrictCeiling = (limits: RunBudgetArmLimits | undefined): boolean =>
  limits !== undefined && limits.strict === true && limits.costLimit !== undefined;

/**
 * Start `t` as a background child of the spawning run and return at once.
 * Never fails. A refusal (strict ceiling, depth, tool policy) is the failed
 * `SubAgentResult` a blocking spawn would return; nothing starts.
 *
 * A strict ceiling refuses every background spawn: a blocking child runs under
 * what the run has left while the parent waits, but a background child would
 * reserve that share while the parent keeps spending.
 */
export const startBackgroundSubAgent = (
  t: SubAgentTaskArgs,
  deps: SubAgentExecutorDeps,
  runtimeShared?: SubAgentRuntimeShared,
): Effect.Effect<BackgroundSpawnResult | SubAgentResult> =>
  Effect.gen(function* () {
    if (hasStrictCeiling(deps.parentBudgetLimits)) {
      return refusedSpawnResult(
        t.name,
        "Sub-agent not started: background spawn is unavailable under a strict cost ceiling " +
          "(a background sub-agent cannot reserve its share while you keep spending). " +
          "Spawn it without background to wait for it.",
      );
    }
    const registry = yield* getRunSlot(childAgentsSlot);
    const lifetime = registry.lifetime();
    const started = yield* startSubAgentTask(t, deps, runtimeShared).pipe(Effect.provideService(Scope.Scope, lifetime));
    const id = started.childId;
    // A refusal started nothing: its result is already settled.
    if (id === undefined) return yield* started.await;
    registry.expectBackground(id);
    yield* Effect.forkIn(
      Effect.map(started.await, (result) => {
        const ended = started.handle?.status();
        registry.finish({
          id,
          name: t.name,
          task: t.task,
          status: ended === "stopped" || ended === "terminated" ? "stopped" : result.success ? "completed" : "failed",
          result,
          startedAt: started.handle?.startedAt ?? Date.now(),
          finishedAt: Date.now(),
          snapshot: registry.getSnapshot(id),
        });
      }),
      lifetime,
    );
    return { childId: id, name: t.name, status: "running", next: backgroundNextStep(id) } satisfies BackgroundSpawnResult;
  });
