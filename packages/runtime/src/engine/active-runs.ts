/**
 * active-runs.ts — the durable runs live in one agent right now.
 *
 * `agent.pauseRun(runId)` / `agent.stopRun(runId)` / `agent.activeRuns()` need
 * to reach a running run by its durable id. Each agent owns one registry
 * (made where its durable config is built, carried on that config): no module
 * state, so two agents in one process never see each other's runs. A durable
 * run registers its {@link RunController} when its row is created and releases
 * it after its end (completion or interruption) is persisted.
 */
import { Effect } from "effect";
import type { ChildAgents } from "../child-agents.js";
import type { RunController } from "../run-controller.js";
import type { UserStopKind } from "./run-interrupt.js";

export interface ActiveRuns {
  /** Track a live run; returns its (idempotent) release, called once the run's end is persisted. */
  readonly register: (runId: string, controller: RunController) => () => void;
  /**
   * Ask a live run to stop (within ~500ms; an in-flight model call is cut)
   * and wait until its end is persisted. A tool already running finishes
   * first (its result is journaled); only terminate cuts a running tool.
   * `false` when no live run in this agent has that id.
   */
  readonly request: (runId: string, kind: UserStopKind) => Promise<boolean>;
  readonly ids: () => readonly string[];
  /** Retain a paused run's live background child registry across awaiting-approval / awaiting-interaction. */
  readonly parkChildren: (runId: string, children: ChildAgents) => void;
  /** Reclaim a previously parked child registry when the paused run resumes. */
  readonly takeChildren: (runId: string) => ChildAgents | undefined;
  /** Close and drop any parked child registry for `runId`. */
  readonly closeChildren: (runId: string) => Promise<void>;
  /** Close and drop all parked child registries (called on agent disposal). */
  readonly closeAllChildren: () => Promise<void>;
}

export const makeActiveRuns = (): ActiveRuns => {
  const live = new Map<string, { readonly controller: RunController; readonly settled: Promise<void>; readonly done: () => void }>();
  const parkedChildren = new Map<string, ChildAgents>();

  const closeChildren = async (runId: string): Promise<void> => {
    const parked = parkedChildren.get(runId);
    if (parked === undefined) return;
    parkedChildren.delete(runId);
    await Effect.runPromise(parked.close()).catch(() => undefined);
  };

  const closeAllChildren = async (): Promise<void> => {
    if (parkedChildren.size === 0) return;
    const all = [...parkedChildren.values()];
    parkedChildren.clear();
    await Promise.allSettled(all.map((children) => Effect.runPromise(children.close())));
  };

  return {
    register: (runId, controller) => {
      let done: () => void = () => undefined;
      const settled = new Promise<void>((resolve) => {
        done = resolve;
      });
      const entry = { controller, settled, done };
      live.set(runId, entry);
      return () => {
        if (live.get(runId) === entry) live.delete(runId);
        entry.done();
      };
    },
    request: async (runId, kind) => {
      const entry = live.get(runId);
      if (entry === undefined) {
        if (kind === "user-stopped") await closeChildren(runId);
        return false;
      }
      entry.controller.stop(kind);
      await entry.settled;
      if (kind === "user-stopped") await closeChildren(runId);
      return true;
    },
    ids: () => [...live.keys()],
    parkChildren: (runId, children) => {
      const prev = parkedChildren.get(runId);
      if (prev !== undefined && prev !== children) {
        prev.closeSync();
      }
      parkedChildren.set(runId, children);
    },
    takeChildren: (runId) => {
      const parked = parkedChildren.get(runId);
      if (parked !== undefined) parkedChildren.delete(runId);
      return parked;
    },
    closeChildren,
    closeAllChildren,
  };
};
