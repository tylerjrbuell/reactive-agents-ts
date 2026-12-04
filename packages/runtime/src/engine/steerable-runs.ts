/**
 * steerable-runs.ts — the runs of one agent that accept steering right now.
 *
 * `agent.steer(runId, text)` reaches a live run by id. Each agent owns one
 * registry, which by default is the one process-wide registry
 * ({@link processSteerableRuns}), so any agent in the process can steer a run
 * another agent started. A run registers its {@link RunController} under every id a
 * caller may know it by (the task id the bus events carry, and the durable run
 * id when it has one) and releases them when it ends.
 */
import type { RunController } from "../run-controller.js";
import type { SteeringReceipt } from "./steering-queue.js";

/** The live, steerable runs of one agent. */
export interface SteerableRuns {
  /** Track a live run under `ids`; returns its (idempotent) release. */
  readonly register: (ids: readonly string[], controller: RunController) => () => void;
  /** Queue `text` onto the live run `runId`; `{ accepted: false, reason: "no-live-run" }` when there is none. */
  readonly steer: (runId: string, text: string) => SteeringReceipt;
  /** Ids of the runs live now. */
  readonly ids: () => readonly string[];
}

/**
 * Make an empty registry. A live id is never taken over: when `id` is already
 * held by another run, the first run keeps it (and the newcomer is simply not
 * reachable by that id), so two live runs never cross.
 */
export const makeSteerableRuns = (): SteerableRuns => {
  const live = new Map<string, RunController>();
  return {
    register: (ids, controller) => {
      for (const id of ids) if (!live.has(id)) live.set(id, controller);
      return () => {
        for (const id of ids) if (live.get(id) === controller) live.delete(id);
      };
    },
    steer: (runId, text) => live.get(runId)?.steer(text) ?? { accepted: false, reason: "no-live-run" },
    ids: () => [...live.keys()],
  };
};

const PROCESS_REGISTRY_KEY = Symbol.for("@reactive-agents/runtime/steerable-runs");

/**
 * The one registry every agent in this process shares by default, so a run
 * started by one agent instance can be steered by id through another (the
 * per-request-agent pattern, and gateway/channel steering).
 *
 * This is deliberate process-wide state with one owner (this function). It holds
 * only live runs: a run adds its ids at start and removes them when it ends, so
 * nothing outlives a run and no per-run data leaks between runs. It is anchored
 * on `globalThis` under a `Symbol.for` key so a dist copy and a src copy of this
 * module in one process still share it. Use {@link makeSteerableRuns} instead
 * when a test or host needs an isolated registry.
 */
export const processSteerableRuns = (): SteerableRuns => {
  const holder = globalThis as unknown as Record<symbol, SteerableRuns | undefined>;
  return (holder[PROCESS_REGISTRY_KEY] ??= makeSteerableRuns());
};
