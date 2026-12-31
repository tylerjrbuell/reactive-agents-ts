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
  KernelMessage,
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

/** How many finished children a registry remembers (oldest evicted first). */
export const MAX_FINISHED_CHILDREN = 32;

const CONTINUATION_PREFIX = "Continuing prior sub-agent task:";

/**
 * Strip repeated leading `"Continuing prior sub-agent task:"` prefixes and any
 * previously appended continuation history/follow-up blocks to recover the root task.
 */
export const stripContinuationPrefixes = (task: string): string => {
  let current = task.trim();
  while (current.startsWith(CONTINUATION_PREFIX)) {
    current = current.slice(CONTINUATION_PREFIX.length).trimStart();
  }
  const historyIdx = current.indexOf("\n\nPrior conversation history:\n");
  if (historyIdx >= 0) current = current.slice(0, historyIdx).trimEnd();
  const followUpIdx = current.indexOf("\n\nFollow-up request from parent:\n");
  if (followUpIdx >= 0) current = current.slice(0, followUpIdx).trimEnd();
  return current;
};

const SEED_ROLES: ReadonlySet<string> = new Set(["user", "assistant", "tool_result"]);

/**
 * Seed a continued child's run with its own prior thread. The snapshot's
 * kernel messages ride unmodified (so the child's static system prompt and the
 * exact message prefix stay byte-identical and its KV prefix cache hits) and
 * the follow-up is appended as the final user turn. Nothing is flattened to
 * text and the root task is not rewritten.
 *
 * When the snapshot holds no usable message thread (only a result summary, or
 * a thread that no longer starts at the goal turn), a minimal seed is built
 * instead: root task, the previous result as an assistant turn, the follow-up.
 */
export const buildContinuationSeed = (
  rootTask: string,
  snapshot: ChildHistorySnapshot,
  followUpMessage: string,
): { readonly messages: readonly KernelMessage[]; readonly replayed: boolean } => {
  const followUp: KernelMessage = { role: "user", content: followUpMessage };
  const raw: readonly unknown[] = snapshot.messages ?? [];
  const isSeedable = (m: unknown): m is KernelMessage =>
    typeof m === "object" &&
    m !== null &&
    "role" in m &&
    typeof m.role === "string" &&
    SEED_ROLES.has(m.role) &&
    "content" in m;
  const thread = raw.filter(isSeedable);
  const summary = snapshot.resultSummary?.trim() ?? "";
  // Prior turns carry `sessionTurn: true`: the assembly renders them as the
  // carried thread in order and treats the one unmarked user turn (the
  // follow-up) as the current goal. Unmarked, the follow-up would be dropped.
  const carried = (m: KernelMessage): KernelMessage => ({ ...m, sessionTurn: true });
  if (thread.length > 0 && thread.length === raw.length && thread[0]?.role === "user") {
    // A checkpoint can end before the final answer turn; close it with the
    // result so the follow-up answers something. Appended AFTER the exact prefix.
    const closing: readonly KernelMessage[] =
      thread[thread.length - 1]?.role !== "assistant" && summary.length > 0
        ? [carried({ role: "assistant", content: summary })]
        : [];
    return { messages: [...thread.map(carried), ...closing, followUp], replayed: true };
  }
  return {
    messages: [
      carried({ role: "user", content: rootTask }),
      ...(summary.length > 0 ? [carried({ role: "assistant", content: summary })] : []),
      followUp,
    ],
    replayed: false,
  };
};

/** Lightweight resumable history snapshot retained for a finished sub-agent. */
export interface ChildHistorySnapshot {
  readonly messages?: readonly Readonly<Record<string, unknown>>[];
  readonly systemPrompt?: string;
  readonly toolNames?: readonly string[];
  readonly model?: string;
  readonly provider?: string;
  readonly resultSummary?: string;
  readonly continuedFrom?: string;
  readonly originalTask?: string;
}

/** A finished child (foreground or background); `manage-agents` list, await, and continue read it back. */
export interface FinishedChild {
  /** The child's registry id (its logical RunContext `runId`). */
  readonly id: string;
  readonly name: string;
  readonly task: string;
  /** `completed`: it finished and succeeded; `partial`: it settled with partial output; `failed`: it failed; `stopped`: it was stopped (by `stop` or the run ending). */
  readonly status: "completed" | "partial" | "failed" | "stopped";
  /** What a blocking spawn would have returned. */
  readonly result: SubAgentResult;
  readonly startedAt: number;
  readonly finishedAt: number;
  /** Bounded conversation/config snapshot retained for `continue`. */
  readonly snapshot?: ChildHistorySnapshot;
  /** Original child id when this entry was started by continuing an earlier finished child. */
  readonly continuedFrom?: string;
  /** 1-based attempt number for in-place continuations. */
  readonly attempt?: number;
  /** Distinct RunContext `runId` of the latest attempt for trace correlation. */
  readonly attemptRunId?: string;
  /** Cumulative tokens used across all attempts of this logical sub-agent. */
  readonly cumulativeTokensUsed?: number;
  /** Cumulative steps completed across all attempts of this logical sub-agent. */
  readonly cumulativeStepsCompleted?: number;
}

/** Outcome of {@link ChildAgents.continueChild}. */
export type ContinueChildResult =
  | {
      readonly ok: true;
      readonly id: string;
      readonly name: string;
      readonly status: "running" | "completed" | "partial" | "failed" | "stopped";
      readonly childState: "running" | "completed" | "partial" | "failed" | "stopped";
      readonly continued: true;
      readonly continuedFrom: string;
      readonly result?: SubAgentResult;
      readonly next?: string;
    }
  | {
      readonly ok: false;
      readonly reason: "not-found" | "still-running" | "not-resumable";
      readonly id?: string;
      readonly name?: string;
      readonly message: string;
    };

/** Callback registered by `startChildRun` / `sub-agent-executor` to continue a finished child. */
export type ChildContinuationRunner = (input: {
  readonly child: FinishedChild;
  readonly snapshot: ChildHistorySnapshot;
  readonly message: string;
  readonly background: boolean;
  readonly continuedFrom: string;
}) => Effect.Effect<ContinueChildResult, never>;

/** Options for {@link ChildAgents.continueChild}. */
export interface ContinueChildOptions {
  readonly background?: boolean;
  readonly runner?: ChildContinuationRunner;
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
  /** Record a child's end (foreground or background, bounded store); wakes its waiters. Idempotent per id. */
  readonly finish: (child: FinishedChild) => void;
  /** Ended children (foreground and background), oldest first. */
  readonly finished: () => readonly FinishedChild[];
  /** Look up a finished child by exact `id`, or by unique `name`. */
  readonly getFinished: (idOrName: string) => FinishedChild | undefined;
  /** Store or merge a bounded history snapshot for child `id`. */
  readonly recordSnapshot: (id: string, snapshot: ChildHistorySnapshot) => void;
  /** Read the retained history snapshot for child `id`, if present. */
  readonly getSnapshot: (id: string) => ChildHistorySnapshot | undefined;
  /** Register a continuation runner for child `id` (bounded FIFO matching finished children). */
  readonly registerContinuation: (id: string, runner: ChildContinuationRunner) => void;
  /** Continue/reprompt a finished child by `id` or unique `name` with its retained history. */
  readonly continueChild: (
    idOrName: string,
    message: string,
    opts?: ContinueChildOptions,
  ) => Effect.Effect<ContinueChildResult, never>;
  /**
   * Wait up to `timeoutMs` for the background child `id`, or (no id) for every
   * background child running now. A finished child answers at once, again on
   * every call. `undefined` when `id` names no background child of this run.
   */
  readonly awaitBackground: (id: string | undefined, timeoutMs: number) => Effect.Effect<AwaitedChildren | undefined>;
  /**
   * Auto-join all currently in-flight background children at 0 LLM tokens.
   * Returns `null` when nothing was in flight. Interruptible immediately by
   * parent run abort/timeout, and races `wakeSignal` when provided so live
   * steering wakes the parent immediately.
   */
  readonly joinAllBackground: (
    timeoutMs?: number,
    wakeSignal?: Effect.Effect<void>,
  ) => Effect.Effect<BackgroundChildrenJoinResult | null>;
}

const stoppedByRunEnd = (name: string): SubAgentResult => ({
  subAgentName: name,
  success: false,
  summary: "Sub-agent was stopped: the run that started it ended",
  tokensUsed: 0,
  stepsCompleted: 0,
  completionStatus: "failed",
});

const CLOSE_SCOPE_TIMEOUT_MS = 2_000;

/** Make an empty registry. */
export const makeChildAgents = (): ChildAgents => {
  const live = new Map<string, ChildAgentHandle>();
  const controllers = new Map<string, RunController>();
  const store = new Map<string, FinishedChild>();
  const priorAttempts = new Map<string, FinishedChild>();
  const snapshots = new Map<string, ChildHistorySnapshot>();
  const continuations = new Map<string, ChildContinuationRunner>();
  const waiting = new Map<string, Deferred.Deferred<FinishedChild>>();
  // What a background child was, kept so a run-end stop can still name it after its fiber left `live`.
  const meta = new Map<string, Pick<FinishedChild, "name" | "task" | "startedAt">>();
  let scope: Scope.CloseableScope | undefined;
  const evictOldest = <V>(map: Map<string, V>): void => {
    while (map.size > MAX_FINISHED_CHILDREN) {
      const oldest = map.keys().next();
      if (oldest.done === true) break;
      map.delete(oldest.value);
    }
  };
  const terminateAllLive = (): void => {
    for (const controller of [...controllers.values()]) {
      try {
        controller.terminate("parent run ended");
      } catch {
        // Non-throwing teardown: continue aborting remaining child controllers.
      }
    }
  };
  const closeScope = Effect.suspend(() => {
    const s = scope;
    scope = undefined;
    if (s === undefined) return Effect.void;
    return Scope.close(s, Exit.void).pipe(
      Effect.timeoutOption(CLOSE_SCOPE_TIMEOUT_MS),
      Effect.catchAllCause(() => Effect.void),
      Effect.asVoid,
    );
  });
  const recordSnapshot = (id: string, snapshot: ChildHistorySnapshot): void => {
    const prev = snapshots.get(id);
    const merged: ChildHistorySnapshot = { ...prev, ...snapshot };
    snapshots.set(id, merged);
    evictOldest(snapshots);
    const existing = store.get(id);
    if (existing !== undefined) {
      store.set(id, { ...existing, snapshot: merged });
    }
  };
  const registerContinuation = (id: string, runner: ChildContinuationRunner): void => {
    continuations.set(id, runner);
    evictOldest(continuations);
  };
  const getFinished = (idOrName: string): FinishedChild | undefined => {
    const exact = store.get(idOrName);
    if (exact !== undefined) return exact;
    const matches = [...store.values()].filter((f) => f.name === idOrName);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const finish = (child: FinishedChild): void => {
    const existing = store.get(child.id);
    const waiter = waiting.get(child.id);
    if (waiter !== undefined) {
      waiting.delete(child.id);
      meta.delete(child.id);
    } else if (existing !== undefined) {
      // Idempotent for already-recorded foreground children unless enriching snapshot.
      if (child.snapshot !== undefined) recordSnapshot(child.id, child.snapshot);
      return;
    }
    const prior = priorAttempts.get(child.id);
    if (prior !== undefined) priorAttempts.delete(child.id);
    const rootTask =
      prior?.snapshot?.originalTask ??
      child.snapshot?.originalTask ??
      snapshots.get(child.id)?.originalTask ??
      stripContinuationPrefixes(prior?.task ?? child.task);
    const attempt = prior !== undefined ? (prior.attempt ?? 1) + 1 : (child.attempt ?? 1);
    const cumulativeTokensUsed =
      prior !== undefined
        ? (prior.cumulativeTokensUsed ?? prior.result.tokensUsed ?? 0) + (child.result.tokensUsed ?? 0)
        : (child.cumulativeTokensUsed ?? child.result.tokensUsed ?? 0);
    const cumulativeStepsCompleted =
      prior !== undefined
        ? (prior.cumulativeStepsCompleted ?? prior.result.stepsCompleted ?? 0) + (child.result.stepsCompleted ?? 0)
        : (child.cumulativeStepsCompleted ?? child.result.stepsCompleted ?? 0);
    const accumulatedResult: SubAgentResult =
      prior !== undefined
        ? {
            ...child.result,
            tokensUsed: cumulativeTokensUsed,
            stepsCompleted: cumulativeStepsCompleted,
          }
        : child.result;
    const mergedSnapshot: ChildHistorySnapshot = {
      ...snapshots.get(child.id),
      ...child.snapshot,
      originalTask: rootTask,
      resultSummary: child.snapshot?.resultSummary ?? accumulatedResult.summary,
    };
    snapshots.set(child.id, mergedSnapshot);
    evictOldest(snapshots);
    const recorded: FinishedChild = {
      ...child,
      task: rootTask,
      result: accumulatedResult,
      startedAt: prior !== undefined ? prior.startedAt : child.startedAt,
      snapshot: mergedSnapshot,
      attempt,
      cumulativeTokensUsed,
      cumulativeStepsCompleted,
      ...(prior !== undefined && child.continuedFrom === undefined ? { continuedFrom: prior.id } : {}),
    };
    store.set(child.id, recorded);
    while (store.size > MAX_FINISHED_CHILDREN) {
      const oldest = store.keys().next();
      if (oldest.done === true) break;
      store.delete(oldest.value);
      priorAttempts.delete(oldest.value);
      snapshots.delete(oldest.value);
      continuations.delete(oldest.value);
    }
    if (waiter !== undefined) {
      Deferred.unsafeDone(waiter, Exit.succeed(recorded));
    }
  };
  const close = Effect.suspend(() =>
    Effect.sync(terminateAllLive).pipe(
      Effect.zipRight(closeScope),
      Effect.zipRight(
        Effect.sync(() => {
          const now = Date.now();
          for (const id of [...waiting.keys()]) {
            const m = meta.get(id) ?? { name: id, task: "", startedAt: now };
            finish({ id, ...m, status: "stopped", result: stoppedByRunEnd(m.name), finishedAt: now });
          }
          live.clear();
          controllers.clear();
        }),
      ),
      Effect.catchAllCause(() => Effect.void),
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
    closeSync: () => {
      terminateAllLive();
      Effect.runFork(close);
    },
    expectBackground: (id) => {
      if (waiting.has(id)) return;
      waiting.set(id, Deferred.unsafeMake<FinishedChild>(FiberId.none));
      const h = live.get(id);
      if (h !== undefined) meta.set(id, { name: h.name, task: h.task, startedAt: h.startedAt });
    },
    finish,
    runningBackground: () => waiting.size,
    finished: () => [...store.values()],
    getFinished,
    recordSnapshot,
    getSnapshot: (id) => snapshots.get(id),
    registerContinuation,
    continueChild: (idOrName, message, opts) =>
      Effect.suspend(() => {
        const stillRunningMessage = (id: string): string =>
          `Subagent ${id} is still running — call manage-agents({ action: "wait", id: "${id}" }) to await its result (or manage-agents({ action: "steer", id: "${id}", message }) to redirect it live) instead of re-spawning.`;
        const liveById = live.get(idOrName);
        if (liveById !== undefined) {
          return Effect.succeed<ContinueChildResult>({
            ok: false,
            reason: "still-running",
            id: liveById.id,
            name: liveById.name,
            message: stillRunningMessage(liveById.id),
          });
        }
        const liveByName = [...live.values()].filter((c) => c.name === idOrName);
        if (liveByName.length === 1) {
          const running = liveByName[0]!;
          return Effect.succeed<ContinueChildResult>({
            ok: false,
            reason: "still-running",
            id: running.id,
            name: running.name,
            message: stillRunningMessage(running.id),
          });
        }
        const child = getFinished(idOrName);
        if (child === undefined) {
          return Effect.succeed<ContinueChildResult>({
            ok: false,
            reason: "not-found",
            message: `No finished sub-agent matched "${idOrName}".`,
          });
        }
        if (child.status === "stopped") {
          return Effect.succeed<ContinueChildResult>({
            ok: false,
            reason: "not-resumable",
            id: child.id,
            name: child.name,
            message: `Sub-agent ${child.name} (${child.id}) was stopped/cancelled and cannot be continued.`,
          });
        }
        const runner = opts?.runner ?? continuations.get(child.id);
        if (runner === undefined) {
          return Effect.succeed<ContinueChildResult>({
            ok: false,
            reason: "not-resumable",
            id: child.id,
            name: child.name,
            message: `Sub-agent ${child.name} (${child.id}) has no continuation runner available.`,
          });
        }
        const snapshot = snapshots.get(child.id) ?? child.snapshot ?? { resultSummary: child.result.summary };
        return runner({
          child,
          snapshot,
          message,
          background: opts?.background === true,
          continuedFrom: child.id,
        });
      }),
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
    joinAllBackground: (timeoutMs, wakeSignal) =>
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
        const waitAll = Effect.timeoutOption(
          Effect.forEach(pending, (d) => Deferred.await(d), { discard: true }),
          safeTimeoutMs,
        );
        const raced =
          wakeSignal !== undefined
            ? yield* Effect.raceFirst(
                waitAll.pipe(Effect.map((waited) => ({ _tag: "waited" as const, waited }))),
                wakeSignal.pipe(Effect.as({ _tag: "steering" as const })),
              )
            : { _tag: "waited" as const, waited: yield* waitAll };
        const wokeBySteering = raced._tag === "steering";
        const timedOut = raced._tag === "waited" && raced.waited._tag === "None";
        const finished: BackgroundChildrenJoinItem[] = pendingIds.flatMap((i) => {
          const f = store.get(i);
          if (f === undefined) return [];
          return [
            {
              id: f.id,
              name: f.name,
              status: f.status === "partial" ? (f.result.success ? "completed" : "failed") : f.status,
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
        return { finished, stillRunning, timedOut, ...(wokeBySteering ? { wokeBySteering: true } : {}) };
      }),
    register: ({ id, name, task, controller }) => {
      const prevFinished = store.get(id);
      if (prevFinished !== undefined) {
        priorAttempts.set(id, prevFinished);
        store.delete(id);
      }
      const startedAt = Date.now();
      const handle: ChildAgentHandle = {
        id,
        name,
        task: prevFinished !== undefined ? prevFinished.task : stripContinuationPrefixes(task),
        startedAt,
        status: () => controller.status(),
        steer: (text) => controller.steer(text),
        stop: (reason) => controller.stop("user-stopped", reason),
        pause: () => controller.pause(),
        resume: () => controller.resume(),
      };
      live.set(id, handle);
      controllers.set(id, controller);
      return {
        handle,
        release: () => {
          live.delete(id);
          controllers.delete(id);
        },
      };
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
  joinAll: (wakeSignal) => reg.joinAllBackground(undefined, wakeSignal),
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
