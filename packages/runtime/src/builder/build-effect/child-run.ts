/**
 * child-run.ts: start one sub-agent run as a registered, controllable child.
 *
 * The one place a sub-agent's fiber is forked (`spawn-agent`, `spawn-agents`
 * and `.withAgentTool()` all go through {@link startChildRun}). It gives the
 * child its OWN {@link RunController} (so the parent run can steer, stop and
 * pause it), registers it in the spawning run's {@link ChildAgents} registry,
 * and returns at once with the child's handle and fiber. A caller that wants
 * the blocking behavior awaits the fiber; a background caller keeps the handle.
 *
 * The child's controller still honors its parent's: a parent stop, terminate
 * or pause reaches the child through {@link makeChildController}. The
 * parent's durable hooks are NOT the child's: a child never writes the
 * parent's checkpoints or tool-effect journal. The registry id is the child's
 * RunContext `runId`, so it matches the run tree's ids.
 */
import { Effect, Ref, type Fiber, type Scope } from "effect";
import { EventBus, type RunContext, type RunControllerLike, type RunControlKind } from "@reactive-agents/core";
import { bindRun, childRunScope, getRunSlot, runControllerSlot } from "@reactive-agents/core/internal/run-scope";
import { backgroundChildrenSlot } from "@reactive-agents/reasoning";
import { currentScratchpadStore } from "@reactive-agents/tools";
import {
  childAgentsSlot,
  makeChildAgents,
  toBackgroundChildrenJoiner,
  type ChildAgentHandle,
  type ChildContinuationRunner,
  type ChildHistorySnapshot,
  type ContinueChildResult,
} from "../../child-agents.js";
import { bindSteeringEvents } from "../../engine/steering-events.js";
import { publishRunControlEvents } from "../../engine/run-control-events.js";
import type { EbLike } from "../../engine/runtime-context.js";
import { RunController } from "../../run-controller.js";

/**
 * `onInterruption` and `signal` are required: without them a stop of the parent
 * never reaches what the child waits on (a model call, a person's approval) and
 * the run hangs.
 */
type ChildController = RunControllerLike & Required<Pick<RunControllerLike, "onInterruption" | "signal">>;

/**
 * A child's controller: its own pause / stop / terminate / steering queue,
 * layered over the parent's. `own` is the RunController the registry hands out.
 * Pure construction, no effects.
 */
export const makeChildController = (
  parent: RunControllerLike | null,
): { readonly own: RunController; readonly controller: ChildController } => {
  const own = new RunController(new AbortController());
  const signal = parent?.signal !== undefined ? AbortSignal.any([own.signal, parent.signal]) : own.signal;
  const controller: ChildController = {
    drainSteering: () => own.drainSteering(),
    onSteeringQueued: (listener) => own.onSteeringQueued(listener),
    // The child's own verbs first (a pause blocks here), then the parent's.
    checkpoint: async () => (await own.checkpoint()) ?? (await parent?.checkpoint()),
    signal,
    // No durable hooks (`onCheckpoint`, `onToolEffect*`): they persist the
    // PARENT run's state under its run id, and a child's own state would
    // overwrite it. The child's work reaches the parent as a tool result.
    // `noteCheckpoint` is NOT forwarded either: the parent's durable wiring
    // wraps it to remember the last noted state, and a stop/pause/loop-stop
    // persists that as the parent's resume snapshot under the parent's run id
    // (`installDurableCheckpointing`, run-controller.ts); `inspect()` reads it
    // too. A forwarded child snapshot would replace the parent's own.
    noteCheckpoint: (snapshot, iteration) => {
      own.noteCheckpoint(snapshot, iteration);
    },
    onInterruption: (listener: (kind: RunControlKind) => void, opts) => {
      const offOwn = own.onInterruption(listener, opts);
      const offParent = parent?.onInterruption?.(listener, opts);
      return () => {
        offOwn();
        offParent?.();
      };
    },
  };
  return { own, controller };
};

/** A sub-agent that has been started: its handle and the fiber that settles with its exit. */
export interface StartedChild<A, E> {
  /** The child's id in the spawning run's registry. */
  readonly id: string;
  readonly handle: ChildAgentHandle;
  readonly fiber: Fiber.RuntimeFiber<A, E>;
}

/** What {@link startChildRun} needs to know about the child. */
export interface ChildRunSpec<A, E, R> {
  readonly name: string;
  readonly task: string;
  /** The child run's task id (its events carry it). */
  readonly taskId: string;
  /** Unique per-spawn correlation id (e.g. `sub-<name>-<8 hex>`). */
  readonly correlationId?: string;
  /** Optional logical sub-agent id to reuse in place on `continue` (defaults to `context.runId`). */
  readonly registryId?: string;
  readonly context: RunContext;
  /** The child's work, already provided with its runtime. */
  readonly effect: Effect.Effect<A, E, R>;
  /** Optional static metadata merged into the child's retained history snapshot on exit. */
  readonly snapshotMeta?: Omit<ChildHistorySnapshot, "messages">;
  /** Optional continuation runner registered on the spawning run's ChildAgents registry. */
  readonly continueRunner?: ChildContinuationRunner;
  /** Prior scratchpad entries to rehydrate into `currentScratchpadStore` inside the child's run scope. */
  readonly initialScratchpadEntries?: Readonly<Record<string, string>>;
}

/**
 * Fork `spec.effect` into the caller's fiber tree as a registered child and
 * return immediately. Parent interruption still reaches the fiber (it is
 * `forkScoped` in the caller's scope). The child leaves the registry when its
 * fiber ends, or when the caller's scope closes, whichever is first.
 */
export const startChildRun = <A, E, R>(
  spec: ChildRunSpec<A, E, R>,
): Effect.Effect<StartedChild<A, E>, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const registry = yield* getRunSlot(childAgentsSlot);
    const parent = yield* getRunSlot(runControllerSlot);
    const { own, controller } = makeChildController(parent);
    const logicalId = spec.registryId ?? spec.context.runId;
    // The registry id IS the logical child id (`context.runId` on first spawn, reused in place on `continue`).
    const { handle, release } = registry.register({ id: logicalId, name: spec.name, task: spec.task, controller: own });
    const bus = yield* Effect.serviceOption(EventBus);
    const eb: EbLike | null = bus._tag === "Some" ? (bus.value as EbLike) : null;
    if (eb !== null) {
      yield* eb.publish({
        _tag: "SubAgentSpawned",
        taskId: spec.taskId,
        subAgentId: logicalId,
        displayName: spec.name,
        taskPrompt: spec.task,
        ...(spec.context.parentRunId !== undefined ? { parentRunId: spec.context.parentRunId } : {}),
        ...(spec.correlationId !== undefined ? { correlationId: spec.correlationId } : {}),
        timestamp: Date.now(),
      });
    }
    // The child's control and steering timeline go on the bus under its task id,
    // like a top-level run's (RunControlRequested/Applied, UserSteeringQueued/Applied).
    yield* publishRunControlEvents(own, eb, spec.taskId);
    const unbindSteering = yield* bindSteeringEvents(own, eb, spec.taskId);
    if (spec.continueRunner !== undefined) {
      registry.registerContinuation(logicalId, spec.continueRunner);
    }
    // The child's own sub-agent registry: a background grandchild lives in the
    // child's run-lifetime scope, so it ends when the child does.
    const ownChildren = makeChildAgents();
    let capturedScratchpadEntries: Readonly<Record<string, string>> | undefined;
    const captureScratchpad = Effect.gen(function* () {
      const spRef = yield* currentScratchpadStore;
      const map = yield* Ref.get(spRef);
      if (map.size > 0) {
        capturedScratchpadEntries = Object.fromEntries(map.entries());
      }
    }).pipe(Effect.catchAllCause(() => Effect.void));
    let ended = false;
    const leave = (): void => {
      if (ended) return;
      ended = true;
      // Replay needs the thread verbatim (continuation seeds it as the byte-stable
      // prefix), so lift the default 40-message / 4k-char display bounds.
      const messages = own.captureMessagesSnapshot(1_000, 200_000);
      if (messages !== undefined || spec.snapshotMeta !== undefined || capturedScratchpadEntries !== undefined) {
        registry.recordSnapshot(logicalId, {
          ...spec.snapshotMeta,
          ...(messages !== undefined ? { messages } : {}),
          ...(capturedScratchpadEntries !== undefined ? { scratchpadEntries: capturedScratchpadEntries } : {}),
        });
      }
      own.markCompleted();
      unbindSteering();
      release();
      ownChildren.closeSync();
    };
    yield* Effect.addFinalizer(() => Effect.sync(leave));
    const seedEntries = spec.initialScratchpadEntries;
    const runWithScratchpad = (
      seedEntries !== undefined && Object.keys(seedEntries).length > 0
        ? Effect.gen(function* () {
            const spRef = yield* currentScratchpadStore;
            yield* Ref.update(spRef, (prev) => {
              const next = new Map(prev);
              for (const [k, v] of Object.entries(seedEntries)) next.set(k, v);
              return next;
            });
          }).pipe(Effect.zipRight(spec.effect))
        : spec.effect
    ).pipe(Effect.ensuring(captureScratchpad));
    const fiber = yield* Effect.forkScoped(
      runWithScratchpad.pipe(
        childRunScope(
          { ...spec.context, taskId: spec.taskId },
          bindRun(runControllerSlot, controller),
          bindRun(childAgentsSlot, ownChildren),
          bindRun(backgroundChildrenSlot, toBackgroundChildrenJoiner(ownChildren)),
        ),
        Effect.ensuring(Effect.sync(leave)),
      ),
    );
    return { id: handle.id, handle, fiber };
  });

/**
 * Continue a finished child run (by `id` or unique `name`) with its retained
 * history snapshot plus a new follow-up user message. Uses the child's
 * registered continuation runner when present (or an explicit `runner` override).
 */
export const continueChildRun = (
  idOrName: string,
  message: string,
  opts?: {
    readonly background?: boolean;
    readonly runner?: ChildContinuationRunner;
  },
): Effect.Effect<ContinueChildResult, never, never> =>
  Effect.flatMap(getRunSlot(childAgentsSlot), (registry) =>
    registry.continueChild(idOrName, message, opts),
  );
