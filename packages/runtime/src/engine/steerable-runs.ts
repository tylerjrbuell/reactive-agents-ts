/**
 * steerable-runs.ts — the runs of one agent that accept steering right now.
 *
 * `agent.steer(runId, text)` reaches a live run by id. Each agent owns one
 * registry (no module state, so two agents in one process never see each
 * other's runs). A run registers its {@link RunController} under every id a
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

/** Make an empty registry. */
export const makeSteerableRuns = (): SteerableRuns => {
  const live = new Map<string, RunController>();
  return {
    register: (ids, controller) => {
      for (const id of ids) live.set(id, controller);
      return () => {
        for (const id of ids) if (live.get(id) === controller) live.delete(id);
      };
    },
    steer: (runId, text) => live.get(runId)?.steer(text) ?? { accepted: false, reason: "no-live-run" },
    ids: () => [...live.keys()],
  };
};
