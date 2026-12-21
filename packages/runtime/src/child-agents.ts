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
import { Deferred, Effect, Exit, FiberId, Scope } from "effect";
import type { SubAgentResult } from "@reactive-agents/tools";
import { runSlot } from "@reactive-agents/core/internal/run-scope";
import type {
  BackgroundChildrenJoiner,
  BackgroundChildrenJoinItem,
  BackgroundChildrenJoinResult,
} from "@reactive-agents/reasoning";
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

/** How many finished background children a registry remembers (oldest evicted first). */
export const MAX_FINISHED_CHILDREN = 32;

/** A background child that has ended; `manage-agents` list and await read it back. */
export interface FinishedChild {
  /** The child's registry id (its RunContext `runId`). */
  readonly id: string;
  readonly name: string;
  readonly task: string;
  /** `completed`: it finished and succeeded; `failed`: it failed; `stopped`: it was stopped (by `stop` or the run ending). */
  readonly status: "completed" | "failed" | "stopped";
  /** What a blocking spawn would have returned. */
  readonly result: SubAgentResult;
  readonly startedAt: number;
  readonly finishedAt: number;
}

/** Outcome of {@link ChildAgents.awaitBackground}. */
export interface AwaitedChildren {
  /** The awaited children that have ended, in the order asked. */
  readonly finished: readonly FinishedChild[];
  /** The awaited children still running when the wait ended (the wait never stops them). */
  readonly running: readonly ChildAgentInfo[];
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
  /**
   * A scope that outlives any one tool call: a background child forks into it,
   * so it keeps running after the `spawn-agent` call that started it returns.
   * Created on first use; {@link ChildAgents.close} ends it.
   */
  readonly lifetime: () => Scope.Scope;
  /**
   * End the run's lifetime scope: unfinished background children are
   * interrupted and recorded as `stopped`. The registry stays usable (a
   * later `lifetime()` opens a new scope).
   */
  readonly close: () => Effect.Effect<void>;
  /** Fire-and-forget {@link ChildAgents.close} for synchronous release points. */
  readonly closeSync: () => void;
  /** Mark the live child `id` as a background child: `finish` will record it and `awaitBackground` can wait for it. */
  readonly expectBackground: (id: string) => void;
  /**
   * How many background children have not ended. Such a child may be mid-call
   * with spend its run never sees (it is interrupted when the run ends), so
   * the run's cost is a lower bound while this is above 0.
   */
  readonly runningBackground: () => number;
  /** Record a background child's end (bounded store); wakes its waiters. Idempotent per id. */
  readonly finish: (child: FinishedChild) => void;
  /** Ended background children, oldest first. */
  readonly finished: () => readonly FinishedChild[];
  /**
   * Wait up to `timeoutMs` for the background child `id`, or (no id) for every
   * background child running now. A finished child answers at once, again on
   * every call. `undefined` when `id` names no background child of this run.
   */
  readonly awaitBackground: (id: string | undefined, timeoutMs: number) => Effect.Effect<AwaitedChildren | undefined>;
  /**
   * Auto-join all currently in-flight background children at 0 LLM tokens.
   * Returns `null` when nothing was in flight. Interruptible immediately by
   * parent run abort/timeout.
   */
  readonly joinAllBackground: (timeoutMs?: number) => Effect.Effect<BackgroundChildrenJoinResult | null>;
}

const stoppedByRunEnd = (name: string): SubAgentResult => ({
  subAgentName: name,
  success: false,
  summary: "Sub-agent was stopped: the run that started it ended",
  tokensUsed: 0,
  stepsCompleted: 0,
  completionStatus: "failed",
});

/** Make an empty registry. */
export const makeChildAgents = (): ChildAgents => {
  const live = new Map<string, ChildAgentHandle>();
  const store = new Map<string, FinishedChild>();
  const waiting = new Map<string, Deferred.Deferred<FinishedChild>>();
  // What a background child was, kept so a run-end stop can still name it after its fiber left `live`.
  const meta = new Map<string, Pick<FinishedChild, "name" | "task" | "startedAt">>();
  let scope: Scope.CloseableScope | undefined;
  const closeScope = Effect.suspend(() => {
    const s = scope;
    scope = undefined;
    return s === undefined ? Effect.void : Scope.close(s, Exit.void);
  });
  const finish = (child: FinishedChild): void => {
    const waiter = waiting.get(child.id);
    if (waiter === undefined) return;
    waiting.delete(child.id);
    meta.delete(child.id);
    store.set(child.id, child);
    while (store.size > MAX_FINISHED_CHILDREN) {
      const oldest = store.keys().next();
      if (oldest.done === true) break;
      store.delete(oldest.value);
    }
    Deferred.unsafeDone(waiter, Exit.succeed(child));
  };
  const close = Effect.suspend(() =>
    Effect.zipRight(
      closeScope,
      Effect.sync(() => {
        const now = Date.now();
        for (const id of [...waiting.keys()]) {
          const m = meta.get(id) ?? { name: id, task: "", startedAt: now };
          finish({ id, ...m, status: "stopped", result: stoppedByRunEnd(m.name), finishedAt: now });
        }
      }),
    ),
  );
  const infoOfId = (id: string): ChildAgentInfo | undefined => {
    const h = live.get(id);
    return h === undefined ? undefined : infoOf(h);
  };
  return {
    lifetime: () => {
      if (scope === undefined) scope = Effect.runSync(Scope.make());
      return scope;
    },
    close: () => close,
    closeSync: () => Effect.runFork(close),
    expectBackground: (id) => {
      if (waiting.has(id)) return;
      waiting.set(id, Deferred.unsafeMake<FinishedChild>(FiberId.none));
      const h = live.get(id);
      if (h !== undefined) meta.set(id, { name: h.name, task: h.task, startedAt: h.startedAt });
    },
    finish,
    runningBackground: () => waiting.size,
    finished: () => [...store.values()],
    awaitBackground: (id, timeoutMs) =>
      Effect.gen(function* () {
        const ids =
          id !== undefined
            ? [id]
            : [...new Set([...store.keys(), ...waiting.keys()])];
        if (id !== undefined && !store.has(id) && !waiting.has(id)) return undefined;
        const pending = ids.flatMap((i) => {
          const d = waiting.get(i);
          return d === undefined ? [] : [d];
        });
        if (pending.length > 0) {
          const safeTimeoutMs =
            Number.isFinite(timeoutMs) && timeoutMs > 0
              ? Math.min(timeoutMs, 300_000)
              : 1;
          yield* Effect.timeoutOption(
            Effect.forEach(pending, (d) => Deferred.await(d), { discard: true }),
            safeTimeoutMs,
          );
        }
        const finished = ids.flatMap((i) => {
          const f = store.get(i);
          return f === undefined ? [] : [f];
        });
        const running = ids.flatMap((i) => {
          if (!waiting.has(i)) return [];
          const info = infoOfId(i);
          const m = meta.get(i);
          // Between its fiber ending and its result being recorded a child is only in `meta`.
          return info !== undefined ? [info] : m !== undefined ? [{ id: i, ...m, status: "running" as const }] : [];
        });
        return { finished, running };
      }),
    joinAllBackground: (timeoutMs) =>
      Effect.gen(function* () {
        if (waiting.size === 0) return null;
        const pendingIds = [...waiting.keys()];
        const pending = pendingIds.flatMap((i) => {
          const d = waiting.get(i);
          return d === undefined ? [] : [d];
        });
        if (pending.length === 0) return null;
        const safeTimeoutMs =
          timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
            ? Math.min(timeoutMs, 300_000)
            : 300_000;
        const waited = yield* Effect.timeoutOption(
          Effect.forEach(pending, (d) => Deferred.await(d), { discard: true }),
          safeTimeoutMs,
        );
        const finished: BackgroundChildrenJoinItem[] = pendingIds.flatMap((i) => {
          const f = store.get(i);
          if (f === undefined) return [];
          return [
            {
              id: f.id,
              name: f.name,
              status: f.status,
              success: f.result.success,
              summary: f.result.summary,
            },
          ];
        });
        const stillRunning = pendingIds.flatMap((i) => {
          if (!waiting.has(i)) return [];
          const info = infoOfId(i);
          const m = meta.get(i);
          const name = info?.name ?? m?.name ?? i;
          return [{ id: i, name }];
        });
        return { finished, stillRunning, timedOut: waited._tag === "None" };
      }),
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

/** Adapt a run's {@link ChildAgents} registry to the kernel's auto-join slot. */
export const toBackgroundChildrenJoiner = (reg: ChildAgents): BackgroundChildrenJoiner => ({
  pendingCount: () => reg.runningBackground(),
  joinAll: () => reg.joinAllBackground(),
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
