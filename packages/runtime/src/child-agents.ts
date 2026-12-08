/**
 * child-agents.ts: the live sub-agents of ONE run.
 *
 * A run owns one {@link ChildAgents} registry. Every sub-agent it starts
 * (`spawn-agent`, `spawn-agents`, `.withAgentTool()`) registers its own
 * {@link RunController} here under its RunContext `runId` and is removed when it
 * ends. The registry is the run's: `RunHandle.children()` / `child(id)` read
 * the one the run's handle owns, so only the spawning run can reach its
 * children (a different run, or a child's own children, hold other registries).
 *
 * The registry rides the run scope as a run slot ({@link childAgentsSlot}):
 * a run's entry binds the handle's registry; any other run (and every
 * sub-agent scope) gets a fresh one, so nothing is shared across runs.
 */
import { runSlot } from "@reactive-agents/core/internal/run-scope";
import type { SteeringReceipt } from "./engine/steering-queue.js";
import type { RunController, RunStatus } from "./run-controller.js";

/** What `RunHandle.children()` reports about one live sub-agent. */
export interface ChildAgentInfo {
  /**
   * Id of this child: its RunContext `runId` (`<parent.runId>.<name>-<8hex>`),
   * the same id `AgentStarted`/`AgentCompleted` carry as `parentRunId` for its
   * own children, so the registry correlates with the run tree.
   */
  readonly id: string;
  /** The name the child was spawned under. */
  readonly name: string;
  /** The task the child was given. */
  readonly task: string;
  /** Run-control status of the child. */
  readonly status: RunStatus;
  /** When the child started, epoch milliseconds. */
  readonly startedAt: number;
}

/** The control verbs of one live sub-agent (`RunHandle.child(id)`). */
export interface ChildAgentHandle extends Omit<ChildAgentInfo, "status"> {
  /**
   * Queue a steering message onto the child: it reaches the child's next
   * iteration as the same user steering a top-level run takes. `no-live-run`
   * once the child ended.
   */
  steer(text: string): SteeringReceipt;
  /** Graceful stop: the child ends at its next boundary with a failed result. */
  stop(reason?: string): void;
  /** Pause the child at its next boundary. */
  pause(): void;
  /** Resume a paused child. */
  resume(): void;
  /** Current run-control status of the child. */
  status(): RunStatus;
}

/** One run's live sub-agents. */
export interface ChildAgents {
  /** Track a live child; returns its handle and its (idempotent) release. */
  readonly register: (entry: {
    /** The child's RunContext `runId` (minted by `childContext`); becomes the registry id. */
    readonly id: string;
    readonly name: string;
    readonly task: string;
    readonly controller: RunController;
  }) => { readonly handle: ChildAgentHandle; readonly release: () => void };
  /** The live children, oldest first. */
  readonly list: () => readonly ChildAgentInfo[];
  /** The live child `id`, or `undefined` when none of this run's children has it. */
  readonly get: (id: string) => ChildAgentHandle | undefined;
}

/** Make an empty registry. */
export const makeChildAgents = (): ChildAgents => {
  const live = new Map<string, ChildAgentHandle>();
  return {
    register: ({ id, name, task, controller }) => {
      const startedAt = Date.now();
      const handle: ChildAgentHandle = {
        id,
        name,
        task,
        startedAt,
        status: () => controller.status(),
        steer: (text) => controller.steer(text),
        stop: (reason) => controller.stop("user-stopped", reason),
        pause: () => controller.pause(),
        resume: () => controller.resume(),
      };
      live.set(id, handle);
      return { handle, release: () => void live.delete(id) };
    },
    list: () => [...live.values()].map(infoOf),
    get: (id) => live.get(id),
  };
};

const infoOf = (h: ChildAgentHandle): ChildAgentInfo => ({
  id: h.id,
  name: h.name,
  task: h.task,
  status: h.status(),
  startedAt: h.startedAt,
});

/**
 * The run's sub-agent registry. A run's entry binds its handle's registry;
 * every other scope (a run without a handle, each sub-agent) starts with a
 * fresh empty one.
 */
export const childAgentsSlot = runSlot<ChildAgents>("runtime.childAgents", {
  child: "reset",
  fresh: makeChildAgents,
});
