import { Effect, Layer } from "effect";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type {
    ToolEffectSpec,
    ToolEffectOutcome,
} from "@reactive-agents/core";
import type { AgentStreamEvent } from "./stream-types.js";
import type { RunControllerLike, RunControlKind, SteeringMessage, UnconsumedSteering } from "@reactive-agents/core";
import { SteeringQueue, type SteeringReceipt } from "./engine/steering-queue.js";
import { makeChildAgents, type ChildAgentHandle, type ChildAgentInfo } from "./child-agents.js";
import {
    RunStoreService,
    type RunStatus as RunStoreStatus,
} from "./services/run-store.js";
import type { RunStopKind, RunStopSummary } from "./loop-stop-summary.js";
import {
    classifyEnd,
    persistInterrupt,
    type EndedRun,
    type RunSnapshot,
    type UserStopKind,
} from "./engine/run-interrupt.js";

// Re-export for consumers who import from runtime rather than core
export type { RunControllerLike, RunControlKind };

/**
 * Dependencies for {@link installDurableCheckpointing} — the write-side of
 * crash-resume (Phase B). The RunStore layer + runId are pre-resolved by the
 * caller (execute-stream) where the durable config and Effect runtime live.
 */
export interface DurableCheckpointDeps {
    /** Stable id for this run (also the RunStore primary key). */
    readonly runId: string;
    /** A `RunStoreLive(dbPath)` layer to provide on each fire-and-forget write. */
    readonly runStoreLayer: Layer.Layer<RunStoreService>;
    /** Persist a checkpoint every N iterations (>=1). The last one before a pause or an interruption is always persisted. */
    readonly checkpointEvery: number;
    /** The run's task, the goal of an interruption's stop record. */
    readonly task?: string;
}

/**
 * Wire durable checkpoint persistence onto a {@link RunController}.
 *
 * Installs `controller.onCheckpoint` so the kernel seam (which already no-ops
 * when `onCheckpoint` is absent) hands every Nth iteration's serialized
 * snapshot to the RunStore. Writes go through `Effect.runPromise` — the
 * reasoning loop still never awaits them (still fire-and-forget from the
 * loop's perspective, still never failing it: errors are swallowed
 * non-silently via `emitErrorSwallowed`, R11) — but the resulting Promise is
 * tracked in an in-flight set so {@link flush} can await durability on demand.
 *
 * Durable checkpoint hardening (Arc 1 Task 4): a crash immediately after an
 * iteration used to lose the checkpoint silently because nothing ever waited
 * on the write. `flush()` closes that gap for any caller that needs a
 * durability boundary (run end, before a fork reads the latest checkpoint,
 * etc.) without slowing down the per-iteration hot path.
 *
 * Returns:
 *  - `flush()` — for a run that ends to be resumed (paused, interrupted):
 *    writes the kernel's newest checkpoint if `checkpointEvery` skipped it, then
 *    awaits every write started so far (checkpoints + any in-flight status
 *    write). Never throws (writes already swallow their own errors); resolves
 *    once everything currently in flight has settled.
 *  - `finish(success)` — awaits the writes started so far (so the last stored
 *    checkpoint is durable before the run flips to a terminal status), then
 *    persists the `completed` / `failed` status row.
 *
 * Only called when `.withDurableRuns()` was set, so absent that opt-in the
 * controller's `onCheckpoint` stays undefined and the kernel pays zero cost.
 */
/** How much of a tool result the `run_effects` row keeps (GH #262). The
 * kernel's act capability passes the FULL pre-compression content as the effect
 * outcome; without a cap one huge tool result would make every resume pay
 * the full row-nonzero cost. 16384 covers a large file digest / page dump
 * while keeping the store bounded — the injected content is capped to the
 * same value, so a resumed run sees exactly what was persisted. */
const MAX_RESULT_CONTENT_CHARS = 16_384;

export function installDurableCheckpointing(
    controller: RunControllerLike,
    deps: DurableCheckpointDeps,
): DurableCheckpointing {
    const { runId, runStoreLayer, checkpointEvery, task } = deps;
    const every = checkpointEvery >= 1 ? checkpointEvery : 1;

    // In-flight write promises. `runWrite`'s Effect already swallows its own
    // errors (catchAllDefect below), so every entry settles via fulfillment —
    // the `.catch` here is defensive only, guarding against a future change
    // that reintroduces a rejection path from leaving a dangling entry.
    const inflight = new Set<Promise<unknown>>();

    const runWrite = <A = void>(
        effect: Effect.Effect<A, never, RunStoreService>,
        site: string,
    ): Promise<A | undefined> => {
        const write = Effect.runPromise(
            effect.pipe(
                Effect.provide(runStoreLayer),
                Effect.catchAllDefect((defect) =>
                    emitErrorSwallowed({ site, tag: errorTag(defect) }).pipe(Effect.as(undefined)),
                ),
            ),
        );
        inflight.add(write);
        write.catch(() => undefined).finally(() => inflight.delete(write));
        return write;
    };

    // The newest checkpoint, while `checkpointEvery` keeps it out of the store.
    // The kernel's last one before a pause or a loop stop carries the state a
    // resume needs, whatever its iteration number, so flush() writes it.
    let skipped: RunSnapshot | undefined;

    controller.onCheckpoint = (serializedState: string, iteration: number): void => {
        if (iteration % every !== 0) {
            skipped = { serialized: serializedState, iteration };
            return;
        }
        skipped = undefined;
        putCheckpoint(serializedState, iteration);
    };

    const putCheckpoint = (serializedState: string, iteration: number): void => {
        // The reasoning loop calls onCheckpoint synchronously and must never
        // await it — `void` makes the fire-and-forget intent explicit.
        // Durability is guaranteed via flush()/finish(), not here.
        void runWrite(
            Effect.gen(function* () {
                const store = yield* RunStoreService;
                yield* store.putCheckpoint(runId, iteration, serializedState);
            }),
            "runtime/src/run-controller.ts:putCheckpoint",
        );
    };

    // Durable tool-effect observers (GH #262). UNLIKE onCheckpoint these are
    // AWAITED (the kernel act phase awaits the returned promise before
    // dispatch / past the outcome), because a committed-but-never-observed
    // `executing` row documents nothing: the whole point is that a crash can
    // never fall between the world changing and the row existing. They must
    // NEVER reject though — a store failure must degrade the run to
    // "effect unrecorded" (never skipped, never failed), so each write is
    // swallow-and-resolve via runWrite's swallow + an explicit `.catch`
    // backstop. Writes still join the in-flight set so flush()/finish() waits
    // on them at run end.
    controller.onToolEffectStart = async (spec: ToolEffectSpec): Promise<void> => {
        try {
            await runWrite(
                Effect.gen(function* () {
                    const store = yield* RunStoreService;
                    yield* store.putToolEffect({
                        runId,
                        effectId: spec.effectId,
                        toolName: spec.toolName,
                        toolCallId: spec.toolCallId,
                        iteration: spec.iteration,
                        argsJson: spec.argsJson,
                    });
                }),
                "runtime/src/run-controller.ts:putToolEffect",
            );
        } catch {
            // Unreachable while runWrite keeps swallowing its own defects, but
            // the observer contract says "never throw" — degrade silently.
        }
    };

    controller.onToolEffectEnd = async (
        spec: ToolEffectSpec,
        outcome: ToolEffectOutcome,
    ): Promise<void> => {
        try {
            await runWrite(
                Effect.gen(function* () {
                    const store = yield* RunStoreService;
                    yield* store.updateToolEffectOutcome({
                        runId,
                        effectId: spec.effectId,
                        status: outcome.status,
                        ...(outcome.status === "succeeded"
                            ? {
                                  resultContent:
                                      outcome.resultContent.length > MAX_RESULT_CONTENT_CHARS
                                          ? `${outcome.resultContent.slice(0, MAX_RESULT_CONTENT_CHARS)}\n[…truncated in durable record]`
                                          : outcome.resultContent,
                              }
                            : outcome.status === "failed"
                              ? { errorText: outcome.errorText }
                              : outcome.kind !== undefined
                                ? { interruptKind: outcome.kind }
                                : {}),
                    });
                }),
                "runtime/src/run-controller.ts:updateToolEffectOutcome",
            );
        } catch {
            // Same never-throw contract as onToolEffectStart.
        }
    };

    // The last state the kernel noted (every iteration, pre- and post-phase;
    // the thunk is lazy, so remembering it costs one reference per iteration).
    // An interruption persists it as the run's final checkpoint.
    let lastNoted: { readonly thunk: () => string; readonly iteration: number } | undefined;
    const innerNote = controller.noteCheckpoint?.bind(controller);
    controller.noteCheckpoint = (thunk: () => string, iteration: number): void => {
        lastNoted = { thunk, iteration };
        innerNote?.(thunk, iteration);
    };
    const snapshot = (): RunSnapshot | undefined => {
        if (lastNoted === undefined) return undefined;
        try {
            return { serialized: lastNoted.thunk(), iteration: lastNoted.iteration };
        } catch {
            return undefined;
        }
    };

    const writesSettled = (): Promise<void> =>
        Promise.allSettled([...inflight]).then(() => undefined);

    const flush = (): Promise<void> => {
        if (skipped !== undefined) {
            putCheckpoint(skipped.serialized, skipped.iteration);
            skipped = undefined;
        }
        return writesSettled();
    };

    const finish = async (success: boolean): Promise<void> => {
        // Await the last checkpoint's durability BEFORE flipping status —
        // otherwise a reader (resume, or agent.fork()) could observe a
        // `completed`/`failed` run whose latest checkpoint is still in
        // flight or lost to a crash. A finished run is not resumed, so a
        // checkpoint `checkpointEvery` skipped stays skipped.
        await writesSettled();
        const status: RunStoreStatus = success ? "completed" : "failed";
        await runWrite(
            Effect.gen(function* () {
                const store = yield* RunStoreService;
                yield* store.setStatus(runId, status);
            }),
            "runtime/src/run-controller.ts:setStatus",
        );
    };

    const interrupt = async (
        kind: RunStopKind,
        reason: string,
        stop?: RunStopSummary,
    ): Promise<RunStopSummary | undefined> => {
        await flush();
        const final = stop === undefined ? snapshot() : undefined;
        return runWrite(
            persistInterrupt({ runId, kind, reason, ...(task !== undefined ? { task } : {}), ...(final !== undefined ? { snapshot: final } : {}), ...(stop !== undefined ? { stop } : {}) }),
            "runtime/src/run-controller.ts:persistInterrupt",
        );
    };

    return {
        flush,
        interrupt,
        settle: async (result: EndedRun): Promise<RunStopSummary | undefined> => {
            const requested = controller instanceof RunController ? controller.requestedStop() : undefined;
            const ended = classifyEnd(result, requested);
            if (ended === undefined) {
                await finish(true);
                return undefined;
            }
            return interrupt(ended.kind, ended.reason, ended.stop);
        },
        finish,
    };
}

/** What {@link installDurableCheckpointing} hands the run's end. */
export interface DurableCheckpointing {
    /** Store the kernel's newest checkpoint even if `checkpointEvery` skipped it, then await every write started so far. Call it when the run pauses. */
    readonly flush: () => Promise<void>;
    /** Await the writes started so far, then mark the run `completed` or `failed` (no stop record, no final snapshot). */
    readonly finish: (success: boolean) => Promise<void>;
    /**
     * Leave the run continuable: flush, persist the last noted state as the
     * final checkpoint, the stop record (`stop` when the run already carries
     * one, otherwise built from the journal) and the status the kind implies.
     */
    readonly interrupt: (kind: RunStopKind, reason: string, stop?: RunStopSummary) => Promise<RunStopSummary | undefined>;
    /**
     * End the run from its result: an interruption ({@link classifyEnd}: a
     * requested stop, a loop stop, a failed result) is {@link interrupt}ed
     * (the stop record written is returned), anything else is `finish(true)`.
     */
    readonly settle: (result: EndedRun) => Promise<RunStopSummary | undefined>;
}

/** `StreamCancelled.reason` when a run is cancelled without a text reason. */
export const DEFAULT_CANCEL_REASON = "Cancelled";

/**
 * Longest `StreamCancelled` waits for a terminate to take effect
 * ({@link RunController.settledCancelReason}). A run whose work will not
 * stop (a finalizer that hangs) still ends its stream after this.
 */
const CANCEL_SETTLE_BOUND_MS = 1_000;

/**
 * Return type of agent.runStream(). Extends AsyncGenerator<AgentStreamEvent>
 * so existing for-await and .next() call sites work without changes.
 */
export type RunHandle = AsyncGenerator<AgentStreamEvent> & {
    pause(): void;
    resume(): void;
    /** Graceful stop. `opts.reason` becomes `StreamCancelled.reason` if a later bare `terminate()` cancels the run. */
    stop(opts?: { reason?: string }): void;
    /** Hard abort. `opts.reason` becomes `StreamCancelled.reason` (default {@link DEFAULT_CANCEL_REASON}). */
    terminate(opts?: { reason?: string }): void;
    status(): RunStatus;
    /**
     * Live kernel-state introspection (Arc 1 Task 5) — projects the most
     * recent iteration-boundary checkpoint into a small, stable shape.
     * `undefined` before the first iteration boundary or on non-kernel paths
     * (nothing has called `noteCheckpoint` yet); never throws.
     */
    inspect(): RunInspection | undefined;
    /**
     * Every pause/stop/terminate request on this run and when it took effect,
     * in order: {@link RunControlEvent}. An applied event's `latencyMs` is the
     * measured time from the request to the run honoring it.
     */
    controlEvents(): readonly RunControlEvent[];
    /**
     * Queue a steering message onto this run: user input the kernel applies at
     * the next iteration boundary before a model call (it adds no iteration).
     * Returns `{ accepted: true, id }`, or `{ accepted: false, reason }` for
     * `queue-full` (8 queued), `too-long` (over 4000 chars), `empty`, or
     * `no-live-run` (the run is stopping or ended). Messages the kernel never
     * applied come back as `unconsumedSteering` on `StreamCompleted`.
     * Untrusted input (channels, A2A) must not reach this without authentication.
     */
    steer(text: string): SteeringReceipt;
    /** The sub-agents this run has running now (spawn-agent, spawn-agents, withAgentTool), oldest first. Empty when none. */
    children(): readonly ChildAgentInfo[];
    /**
     * Control one live sub-agent of this run by its id (see {@link ChildAgentInfo.id}): steer, stop, pause,
     * resume, status. `undefined` when this run has no such live child (another run's child, or one that ended).
     */
    child(id: string): ChildAgentHandle | undefined;
};

/**
 * One entry of a run's control timeline ({@link RunController.controlEvents}).
 * `RunControlRequested` is recorded when the verb is called and changes the
 * run's status (a repeated or no-op verb records nothing).
 * `RunControlApplied` is recorded once per request, when the run honors it:
 * pause when the run freezes (no next step starts), stop when the loop takes
 * its stop exit, terminate when the run's work is interrupted.
 * Times are epoch milliseconds.
 */
export type RunControlEvent =
    | {
          readonly _tag: "RunControlRequested";
          readonly kind: RunControlKind;
          readonly requestedAt: number;
      }
    | {
          readonly _tag: "RunControlApplied";
          readonly kind: RunControlKind;
          readonly requestedAt: number;
          readonly appliedAt: number;
          readonly latencyMs: number;
      };

/**
 * A {@link RunControlEvent} stamped with its run's task id: the shape of
 * core's `RunControlRequested` / `RunControlApplied` EventBus events.
 */
export type RunControlBusEvent = RunControlEvent & { readonly taskId: string };

export type RunStatus =
    | "running"
    | "paused"
    | "stopped"
    | "terminated"
    | "completed";

/**
 * Projection of the latest kernel-state checkpoint, produced by
 * {@link RunController.inspect}. Deliberately small and stable — NOT a
 * pass-through of the full (versioned, internal) `KernelState` codec
 * envelope, so this shape doesn't need to change every time internal kernel
 * fields do.
 */
export interface RunInspection {
    /** The controller's own run status (running/paused/stopped/...), NOT the kernel's internal thinking/acting/... FSM state. */
    readonly status: RunStatus;
    readonly iteration: number;
    readonly stepsCount: number;
    readonly messagesCount: number;
    /** Most recent thought text, truncated to 500 chars. Undefined if no thought has been recorded yet. */
    readonly lastThought?: string;
    /** Names of tool calls awaiting execution (native FC handoff between think → act). */
    readonly pendingToolCalls: readonly string[];
    /** Epoch ms when the underlying checkpoint was recorded (noteCheckpoint() time, not inspect() time). */
    readonly capturedAt: number;
}

/**
 * Per-call control plane for an agent run.
 *
 * Created in runStream() and threaded to the kernel via KernelInput.runController.
 * The kernel calls checkpoint() at each iteration boundary; transforms honor their
 * return value before the verb fires (§7.3 queue-on-verb semantics).
 *
 * Four verbs:
 *   pause()     — freeze, cutting an in-flight model call (a running tool finishes); await resume()
 *   resume()    — continue from paused state
 *   stop()      — graceful: run synthesis, emit StreamCompleted
 *   terminate() — hard: abort fiber, emit StreamCancelled
 *
 * Every pause/stop/terminate is timestamped when requested and when applied
 * ({@link RunController.controlEvents}, {@link RunController.onControl}).
 * {@link RunController.interruption} settles the moment one is requested, so
 * in-flight work can be raced against it.
 */
export class RunController implements RunControllerLike { // RunControllerLike from @reactive-agents/core
    private _status: RunStatus = "running";
    private _pauseResolve: (() => void) | null = null;
    private _pausePromise: Promise<void> | null = null;
    private _stopRequested = false;
    private readonly _abortController: AbortController;
    /**
     * Optional durable-checkpoint observer (see {@link RunControllerLike}).
     * Declared here (not just inherited structurally from the interface) so
     * `installDurableCheckpointing`'s assignment — and callers reading it back
     * off a concrete `RunController` instance, e.g. in tests — typecheck.
     * Undefined until `installDurableCheckpointing` wires it; the kernel's
     * call site already no-ops when absent, so this stays zero-cost.
     */
    onCheckpoint?: (serializedState: string, iteration: number) => void;

    /**
     * Durable tool-effect observers (GH #262) — see
     * {@link installDurableCheckpointing}. Declared so the assignments and
     * kernel-act reads typecheck against the concrete instance. Undefined
     * until durable runs are enabled; the kernel's act capability already no-ops
     * when absent, so non-durable runs pay zero cost.
     */
    onToolEffectStart?: (spec: ToolEffectSpec) => Promise<void>;
    onToolEffectEnd?: (spec: ToolEffectSpec, outcome: ToolEffectOutcome) => Promise<void>;

    /**
     * Latest snapshot thunk noted by the kernel (Arc 1 Task 5). Stored, not
     * invoked — `inspect()` is the only caller of `thunk()`, so a non-durable
     * run that never calls `inspect()` pays zero serialization cost even
     * though `noteCheckpoint` fires every iteration.
     */
    private _lastSnapshot?: { thunk: () => string; iteration: number; at: number };

    /** The run's live sub-agents; the run entry binds it into the run scope (`childAgentsSlot`). */
    readonly children = makeChildAgents();

    constructor(abortController: AbortController) {
        this._abortController = abortController;
    }

    get signal(): AbortSignal {
        return this._abortController.signal;
    }

    status(): RunStatus {
        return this._status;
    }

    pause(): void {
        if (this._status !== "running") return;
        this._status = "paused";
        this._pausePromise = new Promise<void>((resolve) => {
            this._pauseResolve = resolve;
        });
        this._requestControl("pause");
    }

    resume(): void {
        if (this._status !== "paused") return;
        this._status = "running";
        // A pause lifted before the run froze was never applied.
        this._unapplied.delete("pause");
        this._pauseResolve?.();
        this._pauseResolve = null;
        this._pausePromise = null;
    }

    /**
     * The stop a person asked for: `stop(kind)` records it (`user-stopped` by
     * default), a hard `terminate()` counts as `user-stopped`. `undefined`
     * while nothing was requested. A durable run's end reads it
     * ({@link installDurableCheckpointing}'s `settle`).
     */
    requestedStop(): UserStopKind | undefined {
        if (this._status === "terminated") return "user-stopped";
        return this._stopRequested ? this._stopKind : undefined;
    }

    private _stopKind: UserStopKind = "user-stopped";
    private _reason: string | undefined;

    /**
     * Why the run was cancelled, as text: the `reason` given to `terminate()`,
     * else the one given to an earlier `stop()`, else the abort signal's reason
     * when it is a string (a caller's `AbortController.abort("…")`), else
     * {@link DEFAULT_CANCEL_REASON}. Never the AbortError object itself.
     * `runStream()` puts it in `StreamCancelled.reason`.
     */
    cancelReason(): string {
        const signalReason: unknown = this._abortController.signal.reason;
        return this._reason ?? (typeof signalReason === "string" ? signalReason : DEFAULT_CANCEL_REASON);
    }

    /**
     * {@link cancelReason}, once a requested terminate has taken effect (the
     * run's in-flight work is interrupted and `RunControlApplied` recorded),
     * or after `boundMs` if it has not. The stream's `StreamCancelled` waits
     * on this, so the control timeline is complete when the stream ends. With
     * no open terminate request (a caller's own abort signal) it resolves at once.
     */
    async settledCancelReason(boundMs: number = CANCEL_SETTLE_BOUND_MS): Promise<string> {
        if (this._unapplied.has("terminate")) {
            await new Promise<void>((resolve) => {
                let off: () => void = () => undefined;
                const done = (): void => {
                    clearTimeout(timer);
                    off();
                    resolve();
                };
                const timer = setTimeout(done, boundMs);
                off = this.onControl((e) => {
                    if (e._tag === "RunControlApplied" && e.kind === "terminate") done();
                });
            });
        }
        return this.cancelReason();
    }

    /**
     * Graceful stop: the kernel cuts an in-flight model call within ~500ms; a
     * running tool finishes first (only {@link terminate} cuts a running tool).
     * @param kind - The stop kind recorded for a durable run's end.
     * @param reason - Free text kept for {@link cancelReason} (e.g. `"SIGTERM"`).
     */
    stop(kind: UserStopKind = "user-stopped", reason?: string): void {
        if (
            this._status === "terminated" ||
            this._status === "completed" ||
            this._status === "stopped"
        )
            return;
        if (reason !== undefined) this._reason = reason;
        this._stopKind = kind;
        this._stopRequested = true;
        this._status = "stopped";
        // Release any pending pause so checkpoint() can observe the stop
        this._releaseAnyPause();
        this._requestControl("stop");
        for (const listener of [...this._stopListeners]) listener();
    }

    private readonly _stopListeners = new Set<() => void>();

    /**
     * Call `listener` when stop() is requested. Returns the unsubscribe. It
     * does not fire for a stop that already stands, and a sub-agent's
     * controller does not carry it: prefer {@link onInterruption}.
     */
    onStopRequested(listener: () => void): () => void {
        this._stopListeners.add(listener);
        return () => {
            this._stopListeners.delete(listener);
        };
    }

    /**
     * Hard abort: the stream ends with `StreamCancelled`.
     * @param reason - Free text for `StreamCancelled.reason` (overrides an earlier stop's reason).
     */
    terminate(reason?: string): void {
        if (reason !== undefined) this._reason = reason;
        const wasOpen = this._status !== "terminated" && this._status !== "completed";
        this._status = "terminated";
        this._abortController.abort();
        this._releaseAnyPause();
        if (wasOpen) this._requestControl("terminate");
    }

    private readonly _controlEvents: RunControlEvent[] = [];
    private readonly _controlListeners = new Set<(event: RunControlEvent) => void>();
    /** Requests not yet applied: kind to its `requestedAt`. */
    private readonly _unapplied = new Map<RunControlKind, number>();
    private readonly _interruptListeners = new Set<{
        readonly pause: boolean;
        readonly listener: (kind: RunControlKind) => void;
    }>();

    /** The run's control timeline so far, oldest first. */
    controlEvents(): readonly RunControlEvent[] {
        return [...this._controlEvents];
    }

    /**
     * Call `listener` with each control event as it is recorded. Returns the
     * unsubscribe. A throwing listener is ignored; it never breaks the verb.
     */
    onControl(listener: (event: RunControlEvent) => void): () => void {
        this._controlListeners.add(listener);
        return () => {
            this._controlListeners.delete(listener);
        };
    }

    /**
     * Call `listener` once, as soon as a stop or terminate is requested (and a
     * pause, when `opts.pause`), synchronously if one already stands. Returns
     * the unsubscribe. In-flight work races this to honor a request mid-call
     * instead of at the next checkpoint, e.g. inside `Effect.async`:
     * `Effect.async((resume) => Effect.sync(ctl.onInterruption((k) => resume(Effect.succeed(k)))))`.
     */
    onInterruption(listener: (kind: RunControlKind) => void, opts?: { readonly pause?: boolean }): () => void {
        const pause = opts?.pause === true;
        const standing = this._standingInterruption(pause);
        if (standing !== undefined) {
            listener(standing);
            return () => undefined;
        }
        const entry = { pause, listener };
        this._interruptListeners.add(entry);
        return () => {
            this._interruptListeners.delete(entry);
        };
    }

    /**
     * Record that a requested `kind` took effect now. Once per request; a kind
     * with no open request records nothing. The controller marks pause and
     * stop itself at {@link checkpoint}; the streaming engine marks terminate
     * when it has interrupted the run's work.
     */
    markControlApplied(kind: RunControlKind): void {
        const requestedAt = this._unapplied.get(kind);
        if (requestedAt === undefined) return;
        this._unapplied.delete(kind);
        const appliedAt = Date.now();
        this._recordControl({ _tag: "RunControlApplied", kind, requestedAt, appliedAt, latencyMs: appliedAt - requestedAt });
    }

    private _standingInterruption(includePause: boolean): RunControlKind | undefined {
        if (this._status === "terminated") return "terminate";
        if (this._stopRequested) return "stop";
        if (includePause && this._status === "paused") return "pause";
        return undefined;
    }

    private _requestControl(kind: RunControlKind): void {
        const requestedAt = Date.now();
        this._unapplied.set(kind, requestedAt);
        this._recordControl({ _tag: "RunControlRequested", kind, requestedAt });
        for (const entry of [...this._interruptListeners]) {
            if (kind === "pause" && !entry.pause) continue;
            this._interruptListeners.delete(entry);
            try {
                entry.listener(kind);
            } catch {
                // An interruption listener's bug must not break the verb.
            }
        }
    }

    /** The run's bus publisher ({@link publishControlTo}); undefined until bound. */
    private _controlSink?: { readonly taskId: string; readonly publish: (event: RunControlBusEvent) => void };
    /** How many timeline entries already went to a bound sink. */
    private _controlPublished = 0;

    /**
     * Send every control event, as recorded, to `publish` stamped with
     * `taskId`: the streaming engine binds the run's EventBus here, so
     * `RunControlRequested` / `RunControlApplied` reach subscribers (audit
     * logs, observability) the moment they happen. Entries recorded before
     * the bind are sent first, in order. A later bind replaces the earlier
     * one (a controller that drives several turns publishes under the
     * current turn's task). `publish` must not throw; a throw is ignored.
     */
    publishControlTo(taskId: string, publish: (event: RunControlBusEvent) => void): void {
        this._controlSink = { taskId, publish };
        this._flushControlSink();
    }

    private _flushControlSink(): void {
        const sink = this._controlSink;
        if (sink === undefined) return;
        while (this._controlPublished < this._controlEvents.length) {
            const event = this._controlEvents[this._controlPublished++]!;
            try {
                sink.publish({ ...event, taskId: sink.taskId });
            } catch {
                // Publishing never breaks control.
            }
        }
    }

    private _recordControl(event: RunControlEvent): void {
        this._controlEvents.push(event);
        this._flushControlSink();
        for (const listener of [...this._controlListeners]) {
            try {
                listener(event);
            } catch {
                // Observers never break control.
            }
        }
    }

    private readonly _steering = new SteeringQueue();

    /**
     * Queue a steering message: user input the kernel applies at the next
     * iteration boundary that precedes a model call. Never throws; a message
     * that is not accepted comes back as `{ accepted: false, reason }`. A run
     * that is stopping, terminated or finished accepts none (`no-live-run`).
     * A paused run keeps its queue and applies it after `resume()`.
     */
    steer(text: string): SteeringReceipt {
        if (this._status === "stopped" || this._status === "terminated" || this._status === "completed") {
            return { accepted: false, reason: "no-live-run" };
        }
        return this._steering.steer(text);
    }

    /** Kernel hook ({@link RunControllerLike.drainSteering}): remove and return every queued message, oldest first. */
    drainSteering(): readonly SteeringMessage[] {
        return this._steering.drain();
    }

    /**
     * Kernel hook ({@link RunControllerLike.onSteeringQueued}): notify when a
     * steering message is accepted, or synchronously if one is already pending.
     * Returns an unsubscribe function.
     */
    onSteeringQueued(listener: () => void): () => void {
        if (this._steering.pending().length > 0) {
            listener();
            return () => undefined;
        }
        return this._steering.onQueued(() => {
            listener();
        });
    }

    /**
     * The run's end: stop accepting steering and return the messages the
     * kernel never applied (`undefined` when none). Becomes
     * `unconsumedSteering` on the run's result and stream end.
     */
    takeUnconsumedSteering(): UnconsumedSteering | undefined {
        return this._steering.close();
    }

    /**
     * Call `publish` with each steering message as it is accepted, those
     * already queued first: the engine binds the run's EventBus here so
     * `UserSteeringQueued` fires the moment a message is accepted. A throw is ignored.
     */
    publishSteeringTo(publish: (message: SteeringMessage) => void): void {
        const safe = (message: SteeringMessage): void => {
            try {
                publish(message);
            } catch {
                // Publishing never breaks steering.
            }
        };
        for (const message of this._steering.pending()) safe(message);
        this._steering.onQueued(safe);
    }

    markCompleted(): void {
        if (this._status === "running" || this._status === "paused") {
            this._status = "completed";
        }
    }

    /**
     * Called by runner.ts at each iteration boundary via Effect.promise().
     * Awaits resume() when paused, then signals whether a soft stop or a hard
     * terminate() was requested. `terminate` takes priority over `stop` — the
     * two are mutually exclusive statuses (terminate() never checks
     * `_stopRequested`) — so the loop's caller can route a hard terminate
     * through a distinct `terminatedBy` reason (FM-5) instead of the
     * graceful-stop one.
     */
    async checkpoint(): Promise<{ stop: true; terminate?: boolean } | undefined> {
        if (this._pausePromise) {
            // The freeze takes hold here: no next step starts until resume().
            this.markControlApplied("pause");
            await this._pausePromise;
        }
        if (this._status === "terminated") {
            this.markControlApplied("terminate");
            return { stop: true, terminate: true };
        }
        if (this._stopRequested) {
            this.markControlApplied("stop");
            return { stop: true };
        }
        return undefined;
    }

    private _releaseAnyPause(): void {
        this._pauseResolve?.();
        this._pauseResolve = null;
        this._pausePromise = null;
    }

    /**
     * Store the latest iteration-boundary snapshot thunk (Arc 1 Task 5).
     * NO serialization happens here — `snapshot` is invoked lazily, only if
     * `inspect()` is later called. Called unconditionally by the kernel at
     * every iteration boundary, independent of `onCheckpoint`/durability.
     */
    noteCheckpoint(snapshot: () => string, iteration: number): void {
        this._lastSnapshot = { thunk: snapshot, iteration, at: Date.now() };
    }

    /**
     * Project the most recent checkpoint into a small, stable
     * {@link RunInspection}. Invokes the stored thunk (this is where the
     * deferred serialization/parse cost actually happens). Never throws —
     * a thrown thunk, corrupt JSON, or an envelope shape mismatch all
     * resolve to `undefined` rather than propagating.
     */
    inspect(): RunInspection | undefined {
        const snapshot = this._lastSnapshot;
        if (!snapshot) return undefined;

        let raw: string;
        try {
            raw = snapshot.thunk();
        } catch {
            return undefined;
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return undefined;
        }
        if (typeof parsed !== "object" || parsed === null) return undefined;

        const state = (parsed as { state?: unknown }).state;
        if (typeof state !== "object" || state === null) return undefined;
        const s = state as Record<string, unknown>;

        const steps = Array.isArray(s["steps"]) ? (s["steps"] as unknown[]) : [];
        const messages = Array.isArray(s["messages"]) ? (s["messages"] as unknown[]) : [];
        const meta =
            typeof s["meta"] === "object" && s["meta"] !== null
                ? (s["meta"] as Record<string, unknown>)
                : {};

        // meta.lastThought is the canonical field, but the act phase clears
        // it to undefined once a thought has been acted on — fall back to
        // the most recent steps[] entry of type "thought".
        const metaLastThought = typeof meta["lastThought"] === "string" ? (meta["lastThought"] as string) : undefined;
        let lastThought = metaLastThought;
        if (lastThought === undefined) {
            for (let i = steps.length - 1; i >= 0; i--) {
                const step = steps[i];
                if (
                    step &&
                    typeof step === "object" &&
                    (step as Record<string, unknown>)["type"] === "thought"
                ) {
                    const content = (step as Record<string, unknown>)["content"];
                    if (typeof content === "string") {
                        lastThought = content;
                        break;
                    }
                }
            }
        }

        const pendingRaw = Array.isArray(meta["pendingNativeToolCalls"])
            ? (meta["pendingNativeToolCalls"] as unknown[])
            : [];
        const pendingToolCalls = pendingRaw
            .map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>)["name"] : undefined))
            .filter((n): n is string => typeof n === "string");

        return {
            status: this._status,
            iteration: snapshot.iteration,
            stepsCount: steps.length,
            messagesCount: messages.length,
            lastThought: lastThought !== undefined ? lastThought.slice(0, 500) : undefined,
            pendingToolCalls,
            capturedAt: snapshot.at,
        };
    }

    /**
     * Extract a bounded copy of the last noted kernel messages array for
     * sub-agent continuity snapshots. Never throws; returns `undefined` if no
     * checkpoint was noted or parsing fails.
     */
    captureMessagesSnapshot(
        maxMessages = 40,
        maxCharsPerMessage = 4_000,
    ): readonly Readonly<Record<string, unknown>>[] | undefined {
        const snapshot = this._lastSnapshot;
        if (!snapshot) return undefined;
        let parsed: unknown;
        try {
            parsed = JSON.parse(snapshot.thunk());
        } catch {
            return undefined;
        }
        if (typeof parsed !== "object" || parsed === null) return undefined;
        const state = (parsed as { state?: unknown }).state;
        if (typeof state !== "object" || state === null) return undefined;
        const messages = (state as Record<string, unknown>)["messages"];
        if (!Array.isArray(messages) || messages.length === 0) return undefined;
        return messages.slice(-maxMessages).flatMap((m) => {
            if (typeof m !== "object" || m === null) return [];
            const rec = m as Record<string, unknown>;
            if (typeof rec["content"] === "string" && rec["content"].length > maxCharsPerMessage) {
                return [{ ...rec, content: `${rec["content"].slice(0, maxCharsPerMessage)}\n[…truncated]` }];
            }
            return [rec];
        });
    }
}
