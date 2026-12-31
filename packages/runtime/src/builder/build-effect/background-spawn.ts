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
import { childAgentsSlot, type ChildAgents } from "../../child-agents.js";
import type { RunBudgetArmLimits } from "../../engine/run-budget-arm.js";
import { refusedSpawnResult } from "./sub-agent-delegation-policy.js";
import {
  startSubAgentTask,
  type SubAgentExecutorDeps,
  type SubAgentRuntimeShared,
  type SubAgentTaskArgs,
} from "./sub-agent-executor.js";

/** Default max concurrent background sub-agents on local tier / Ollama. */
export const DEFAULT_LOCAL_MAX_CONCURRENT_BACKGROUND = 2;

/** Default max concurrent background sub-agents on non-local tiers. */
export const DEFAULT_NON_LOCAL_MAX_CONCURRENT_BACKGROUND = 6;

/** Resolve the effective concurrent background sub-agent cap for a run. Pure. */
export const resolveMaxConcurrentBackground = (
  deps: Pick<SubAgentExecutorDeps, "maxConcurrentBackground" | "parentContextProfile" | "parentProvider">,
): number => {
  if (
    typeof deps.maxConcurrentBackground === "number" &&
    Number.isFinite(deps.maxConcurrentBackground) &&
    deps.maxConcurrentBackground >= 1
  ) {
    return Math.floor(deps.maxConcurrentBackground);
  }
  if (deps.parentContextProfile?.tier === "local" || deps.parentProvider === "ollama") {
    return DEFAULT_LOCAL_MAX_CONCURRENT_BACKGROUND;
  }
  return DEFAULT_NON_LOCAL_MAX_CONCURRENT_BACKGROUND;
};

/**
 * In-flight background spawn reservations per registry so concurrent `Effect.all`
 * calls cannot slip past the cap before `expectBackground(id)` runs.
 */
const inFlightReservations = new WeakMap<ChildAgents, number>();

/** A strict cost ceiling (`.withBudget({ costLimit, strict: true })`) is armed on the spawning run. */
const hasStrictCeiling = (limits: RunBudgetArmLimits | undefined): boolean =>
  limits !== undefined && limits.strict === true && limits.costLimit !== undefined;

/**
 * Start `t` as a background child of the spawning run and return at once.
 * Never fails. A refusal (strict ceiling, background cap, depth, tool policy)
 * is the failed `SubAgentResult` a blocking spawn would return; nothing starts.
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
    const cap = resolveMaxConcurrentBackground(deps);
    const inFlight = inFlightReservations.get(registry) ?? 0;
    const activeCount = registry.runningBackground() + inFlight;
    if (activeCount >= cap) {
      const live = registry.list();
      const activeList =
        live.length > 0
          ? live.map((c) => `${c.name} (${c.id})`).join(", ")
          : `${activeCount} background sub-agent(s) starting`;
      const firstId = live[0]?.id;
      const waitHint =
        firstId !== undefined
          ? `manage-agents({ action: "wait", id: "${firstId}" })`
          : `manage-agents({ action: "wait" })`;
      return refusedSpawnResult(
        t.name,
        `Sub-agent not started: concurrent background sub-agent limit reached (${activeCount}/${cap}). ` +
          `Active: ${activeList}. Wait for one to finish with ${waitHint} before spawning another.`,
      );
    }

    inFlightReservations.set(registry, inFlight + 1);
    let reserved = true;
    const releaseReservation = (): void => {
      if (!reserved) return;
      reserved = false;
      const cur = inFlightReservations.get(registry) ?? 0;
      if (cur <= 1) inFlightReservations.delete(registry);
      else inFlightReservations.set(registry, cur - 1);
    };

    return yield* Effect.gen(function* () {
      const lifetime = registry.lifetime();
      const started = yield* startSubAgentTask(t, deps, runtimeShared).pipe(
        Effect.provideService(Scope.Scope, lifetime),
      );
      const id = started.childId;
      // A refusal started nothing: its result is already settled.
      if (id === undefined) {
        releaseReservation();
        return yield* started.await;
      }
      registry.expectBackground(id);
      releaseReservation();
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
    }).pipe(Effect.ensuring(Effect.sync(releaseReservation)));
  });
