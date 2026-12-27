/**
 * Live human gate: a run waits IN PROCESS for a person's decision.
 *
 * `.withApprovalPolicy({ mode: "detach" })` hands a gated tool call to a person
 * (`agent.approveRun` / `agent.denyRun`). Two backends serve that wait:
 *
 *   - durable (`.withDurableRuns()`): the kernel pauses, the paused state goes
 *     to the run store, and the decision resumes the run from ANY process,
 *     even after a restart.
 *   - live (this module, the default without durable runs): the run stays
 *     alive and blocks at the gate until the decision arrives in THIS process.
 *     No store, no checkpoint, no re-entry: the kernel's in-process approval
 *     seam (`ResolvedApprovalPolicy.decide`) calls {@link liveApprovalDecider}
 *     and the same run continues.
 *
 * One registry per agent ({@link HumanGateLive}, merged into the agent runtime
 * at build). It holds the pending requests (keyed by run id), the listeners
 * that project a request onto the run's stream (`ApprovalRequested`), and the
 * result of every run that asked, so `approveRun(runId)` resolves with the
 * same `AgentResult` the run's own caller gets.
 *
 * A wait ends one of four ways, each honest about what happened:
 *   - the decision arrives (`answer`);
 *   - the optional timeout elapses: `abandoned`, the call is denied;
 *   - the run is terminated (its abort signal) or stopped: `abandoned`, denied;
 *   - the run fiber is interrupted: the waiter is removed and anyone awaiting
 *     the run's result gets a failure naming the cancel.
 */
import { Context, Deferred, Effect, Exit, Layer, Option } from "effect";
import type { AskUserRail, BlockApprovalDecider } from "@reactive-agents/reasoning";
import { currentRunContext, getRunSlot, runControllerSlot } from "@reactive-agents/core/internal/run-scope";
import { EventBus } from "@reactive-agents/core";
import type {
  InteractionQuestion,
  PauseReasonKind,
  PendingApprovalBatch,
  RunControllerLike,
  TrustGrantApprovalPayload,
} from "@reactive-agents/core";
import type { ToolEffect } from "@reactive-agents/tools";
import type { AgentResult } from "../builder/agent-result.js";
import type { AgentStreamEvent } from "../stream-types.js";
import { ExecutionError } from "../errors.js";

/** One request a run is waiting on. */
export type HumanGateRequest =
  | {
      readonly kind: "approval";
      readonly runId: string;
      readonly gateId: string;
      readonly toolName: string;
      readonly args: unknown;
      /** Structured reason why this call paused for human approval. */
      readonly pauseReasonKind?: PauseReasonKind;
      /** Classified tool effect (`read`, `write`, `destructive`, `unknown`), when known. */
      readonly effect?: ToolEffect;
      /** Human-readable explanation of why approval is required. */
      readonly reason?: string;
      /** Batch of gated calls collected within the same iteration, when applicable. */
      readonly batch?: PendingApprovalBatch;
      /**
       * The sub-agent asking, when the gated call runs inside one (its name).
       * Absent for the agent's own calls. A sub-agent asks under its ROOT run's
       * `runId`, so `approveRun(runId)` and the run's stream reach it.
       */
      readonly subAgent?: string;
      readonly task?: string;
      readonly requestedAt: number;
    }
  | {
      readonly kind: "interaction";
      readonly runId: string;
      readonly interactionId: string;
      /** `form` | `choice` | `confirmation` (the `request_user_input` kind). */
      readonly interactionKind: string;
      readonly prompt: string;
      readonly schema: unknown;
      /**
       * Typed questions of a structured `request_user_input` call. Absent for a
       * legacy `kind` + `schema` request. Answer with an id-keyed map.
       */
      readonly questions?: readonly InteractionQuestion[];
      readonly task?: string;
      readonly requestedAt: number;
    };

/**
 * The typed questions a durable pause persisted: a structured call stores
 * `{ questions }` as its schema. Absent (undefined) for a legacy schema.
 */
export const questionsOfSchema = (schema: unknown): readonly InteractionQuestion[] | undefined => {
  if (typeof schema !== "object" || schema === null) return undefined;
  const questions = (schema as { questions?: unknown }).questions;
  return Array.isArray(questions) ? (questions as readonly InteractionQuestion[]) : undefined;
};

/** A person's answer to one request. */
export type HumanGateAnswer =
  | {
      readonly kind: "approval";
      readonly approve: boolean;
      readonly reason?: string;
      /** Target ONE waiting request (parallel sub-agents share the root run id). Absent: the oldest. */
      readonly gateId?: string;
      /** Optional scoped TrustGrant to persist alongside an approval. */
      readonly grant?: TrustGrantApprovalPayload;
    }
  | { readonly kind: "interaction"; readonly interactionId: string; readonly value: unknown };

/** How a wait ended: the answer, or abandoned (timeout, terminate, stop). */
export type HumanGateOutcome =
  | HumanGateAnswer
  | {
      readonly kind: "abandoned";
      readonly reason: string;
      /** True when the wait ended because the timeout elapsed (not terminate/stop). */
      readonly timedOut?: boolean;
    };

/** Projects a new request onto the run's consumer (e.g. its stream). Must not fail. */
export type HumanGateListener = (request: HumanGateRequest) => Effect.Effect<void>;

/** The per-agent live gate registry. */
export interface HumanGateService {
  /**
   * Register `request`, notify the run's listeners, and wait for the answer.
   * Never fails: a timeout, terminate or stop resolves `abandoned`.
   */
  readonly ask: (
    request: HumanGateRequest,
    options?: { readonly timeoutMs?: number },
  ) => Effect.Effect<HumanGateOutcome>;
  /**
   * Deliver `answer` to the oldest live waiter of the same kind on `runId`
   * (an interaction answer must also match its `interactionId`). `Some` when a
   * live waiter took it, carrying the effect that awaits that run's final
   * result (fails when the run fails or is cancelled); `None` when no run is
   * waiting here for that answer.
   */
  readonly answer: (
    runId: string,
    answer: HumanGateAnswer,
  ) => Effect.Effect<Option.Option<Effect.Effect<AgentResult, ExecutionError>>>;
  /** Every request currently waiting, oldest first. */
  readonly pending: () => Effect.Effect<readonly HumanGateRequest[]>;
  /** Add a listener for `runId`'s requests; the returned effect removes it. */
  readonly subscribe: (runId: string, listener: HumanGateListener) => Effect.Effect<Effect.Effect<void>>;
  /**
   * Record how a run ended. A no-op for runs that never asked. Called by the
   * run entries (`run()` pipeline, `runStream()`), never by user code.
   */
  readonly settle: (runId: string, exit: Exit.Exit<AgentResult, ExecutionError>) => Effect.Effect<void>;
}

/** The per-agent live gate. Present on every builder-built agent. */
export class HumanGate extends Context.Tag("@reactive-agents/runtime/HumanGate")<HumanGate, HumanGateService>() {}

interface Waiter {
  readonly request: HumanGateRequest;
  readonly deferred: Deferred.Deferred<HumanGateOutcome>;
}

/**
 * Settles with the reason once the run is stopped or terminated, at once when
 * it already is. A pause does not end the wait. `onInterruption` is the seam a
 * sub-agent's controller forwards from its parent's; `signal` also covers a
 * caller's own abort signal and controllers without `onInterruption`.
 */
const runEnded = (ctl: RunControllerLike | null): Effect.Effect<string> | undefined => {
  const signal = ctl?.signal;
  if (ctl === null || (signal === undefined && ctl.onInterruption === undefined)) return undefined;
  return Effect.async<string>((resume) => {
    const end = (how: "stopped" | "terminated") =>
      resume(Effect.succeed(`the run was ${how} while waiting for a person`));
    if (signal?.aborted) {
      end("terminated");
      return;
    }
    const onAbort = () => end("terminated");
    signal?.addEventListener("abort", onAbort, { once: true });
    const offInterruption = ctl.onInterruption?.((kind) => end(kind === "terminate" ? "terminated" : "stopped"));
    return Effect.sync(() => {
      signal?.removeEventListener("abort", onAbort);
      offInterruption?.();
    });
  });
};

const matches = (request: HumanGateRequest, answer: HumanGateAnswer): boolean => {
  if (request.kind === "approval" && answer.kind === "approval") {
    return answer.gateId === undefined || request.gateId === answer.gateId;
  }
  return (
    request.kind === answer.kind &&
    (answer.kind !== "interaction" ||
      (request.kind === "interaction" && request.interactionId === answer.interactionId))
  );
};

/**
 * Per-agent wait defaults. `interactionTimeoutMs` bounds a live
 * `request_user_input` wait (`.withUserInteraction({ timeoutMs })`); an
 * explicit `ask(…, { timeoutMs })` wins.
 */
export interface HumanGateDefaults {
  readonly interactionTimeoutMs?: number;
}

/** Build one agent's registry. */
export const makeHumanGate = (defaults: HumanGateDefaults = {}): HumanGateService => {
  const waiters = new Map<string, Waiter[]>();
  const listeners = new Map<string, Set<HumanGateListener>>();
  const results = new Map<string, Deferred.Deferred<AgentResult, ExecutionError>>();

  const remove = (waiter: Waiter): void => {
    const list = waiters.get(waiter.request.runId);
    if (list === undefined) return;
    const next = list.filter((w) => w !== waiter);
    if (next.length === 0) waiters.delete(waiter.request.runId);
    else waiters.set(waiter.request.runId, next);
  };

  const resultOf = (runId: string): Effect.Effect<Deferred.Deferred<AgentResult, ExecutionError>> =>
    Effect.suspend(() => {
      const existing = results.get(runId);
      if (existing !== undefined) return Effect.succeed(existing);
      return Deferred.make<AgentResult, ExecutionError>().pipe(Effect.tap((d) => Effect.sync(() => results.set(runId, d))));
    });

  const ask: HumanGateService["ask"] = (request, options) =>
    Effect.gen(function* () {
      const deferred = yield* Deferred.make<HumanGateOutcome>();
      const waiter: Waiter = { request, deferred };
      const result = yield* resultOf(request.runId);
      yield* Effect.sync(() => waiters.set(request.runId, [...(waiters.get(request.runId) ?? []), waiter]));
      for (const listener of listeners.get(request.runId) ?? []) yield* listener(request);
      if (request.kind === "approval") {
        const busOpt = yield* Effect.serviceOption(EventBus);
        if (Option.isSome(busOpt)) {
          yield* busOpt.value
            .publish({
              _tag: "ApprovalRequested",
              runId: request.runId,
              taskId: request.runId,
              gateId: request.gateId,
              toolName: request.toolName,
              args: request.args,
              ...(request.subAgent !== undefined ? { subAgent: request.subAgent } : {}),
              ...(request.pauseReasonKind !== undefined ? { pauseReasonKind: request.pauseReasonKind } : {}),
              ...(request.effect !== undefined ? { effect: request.effect } : {}),
              ...(request.reason !== undefined ? { reason: request.reason } : {}),
              ...(request.batch !== undefined ? { batch: request.batch } : {}),
              timestamp: request.requestedAt,
            })
            .pipe(Effect.catchAll(() => Effect.void));
        }
      }

      const ended = runEnded(yield* getRunSlot(runControllerSlot));
      const timeoutMs =
        options?.timeoutMs ?? (request.kind === "interaction" ? defaults.interactionTimeoutMs : undefined);
      const racers: Effect.Effect<HumanGateOutcome>[] = [
        Deferred.await(deferred),
        ...(ended !== undefined
          ? [ended.pipe(Effect.map((reason): HumanGateOutcome => ({ kind: "abandoned", reason })))]
          : []),
        ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? [
              Effect.sleep(timeoutMs).pipe(
                Effect.as<HumanGateOutcome>({
                  kind: "abandoned",
                  reason: `no answer within ${timeoutMs}ms`,
                  timedOut: true,
                }),
              ),
            ]
          : []),
      ];
      return yield* Effect.raceAll(racers).pipe(
        Effect.onInterrupt(() =>
          Deferred.fail(
            result,
            new ExecutionError({
              message: `Run ${request.runId} was cancelled while waiting for a person.`,
              taskId: request.runId,
              phase: "human-gate",
            }),
          ).pipe(Effect.zipRight(Effect.sync(() => results.delete(request.runId)))),
        ),
        Effect.ensuring(Effect.sync(() => remove(waiter))),
      );
    });

  const answer: HumanGateService["answer"] = (runId, ans) =>
    Effect.suspend(() => {
      const waiter = (waiters.get(runId) ?? []).find((w) => matches(w.request, ans));
      if (waiter === undefined) return Effect.succeed(Option.none());
      // Every asking run has a result cell (`ask` makes it first); take it
      // BEFORE releasing the waiter so the run cannot settle in between.
      const result = results.get(runId);
      remove(waiter);
      return Deferred.succeed(waiter.deferred, ans).pipe(
        Effect.as(Option.some(result !== undefined ? Deferred.await(result) : Effect.never)),
      );
    });

  return {
    ask,
    answer,
    pending: () => Effect.sync(() => [...waiters.values()].flat().map((w) => w.request)),
    subscribe: (runId, listener) =>
      Effect.sync(() => {
        const set = listeners.get(runId) ?? new Set<HumanGateListener>();
        set.add(listener);
        listeners.set(runId, set);
        return Effect.sync(() => {
          set.delete(listener);
          if (set.size === 0) listeners.delete(runId);
        });
      }),
    settle: (runId, exit) =>
      Effect.suspend(() => {
        const result = results.get(runId);
        if (result === undefined) return Effect.void;
        results.delete(runId);
        return Deferred.done(result, exit).pipe(Effect.asVoid);
      }),
  };
};

export const humanGateLayer = (defaults: HumanGateDefaults = {}): Layer.Layer<HumanGate> =>
  Layer.sync(HumanGate, () => makeHumanGate(defaults));

/** The agent's live gate layer (one registry per agent runtime), no wait defaults. */
export const HumanGateLive: Layer.Layer<HumanGate> = humanGateLayer();

const NO_LIVE_GATE_REASON =
  "this run has no live approval channel (no agent runtime gate in scope) - add .withDurableRuns() " +
  "to pause for a cross-process decision, or supply onApprove";

/**
 * The kernel-facing decider for a live `detach` wait: asks the agent's
 * {@link HumanGate} for this run and maps the outcome to an approval decision.
 * Outside an agent runtime (no gate, no run scope) it denies, the same
 * fail-closed direction as the kernel's own no-decider branch.
 */
export const liveApprovalDecider =
  (options: { readonly task?: string; readonly timeoutMs?: number } = {}): BlockApprovalDecider =>
  (pending) =>
    Effect.gen(function* () {
      const gate = yield* Effect.serviceOption(HumanGate);
      const ctx = yield* currentRunContext;
      if (Option.isNone(gate) || ctx === null) return { approve: false, reason: NO_LIVE_GATE_REASON };
      // A sub-agent (depth > 0) asks under the ROOT run's id: the person
      // answers `approveRun(rootRunId)` and sees the request on the root run's
      // stream, labelled with the sub-agent's name. The root's stop/terminate
      // signal is inherited by the child scope, so it abandons this wait.
      const outcome = yield* gate.value.ask(
        {
          kind: "approval",
          runId: ctx.depth > 0 ? ctx.rootRunId : ctx.runId,
          gateId: crypto.randomUUID(),
          toolName: pending.toolName,
          args: pending.args,
          ...(pending.pauseReasonKind !== undefined ? { pauseReasonKind: pending.pauseReasonKind } : {}),
          ...(pending.effect !== undefined ? { effect: pending.effect } : {}),
          ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
          ...(ctx.depth > 0 ? { subAgent: ctx.agentId } : {}),
          ...(options.task !== undefined ? { task: options.task } : {}),
          requestedAt: Date.now(),
        },
        timeoutOf(pending.timeoutMs ?? options.timeoutMs),
      );
      if (outcome.kind === "approval") {
        return {
          approve: outcome.approve,
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
          ...(outcome.grant !== undefined ? { grant: outcome.grant } : {}),
        };
      }
      if (outcome.kind === "abandoned") return { approve: false, reason: outcome.reason };
      return { approve: false, reason: "an interaction answer cannot approve a tool call" };
    });

const timeoutOf = (ms: number | undefined): { readonly timeoutMs: number } | undefined =>
  ms !== undefined ? { timeoutMs: ms } : undefined;

const NO_LIVE_ASK_REASON =
  "this run has no live channel to ask a person (no agent runtime gate in scope) - add .withDurableRuns() " +
  "to pause the run for an answer";

/**
 * The kernel's live ask-user rail (`RunEnvelope.rails.askUser`): a
 * `request_user_input` call waits on the agent's {@link HumanGate} for this
 * run, shows up in `listPendingInteractions()` and on the stream as
 * `InteractionRequested`, and `respondToInteraction` answers it. The answer,
 * or an honest "no answer" (timeout, terminate, stop, no gate), becomes the
 * call's tool result and the same run continues.
 */
export const liveAskUser =
  (options: { readonly task?: string } = {}): AskUserRail =>
  (request) =>
    Effect.gen(function* () {
      const gate = yield* Effect.serviceOption(HumanGate);
      const ctx = yield* currentRunContext;
      if (Option.isNone(gate) || ctx === null) return { answered: false, reason: NO_LIVE_ASK_REASON } as const;
      const outcome = yield* gate.value.ask({
        kind: "interaction",
        runId: ctx.runId,
        interactionId: request.interactionId,
        interactionKind: request.kind,
        prompt: request.prompt,
        schema: request.schema,
        ...(request.structured ? { questions: request.questions } : {}),
        ...(options.task !== undefined ? { task: options.task } : {}),
        requestedAt: Date.now(),
      });
      if (outcome.kind === "interaction") return { answered: true, value: outcome.value } as const;
      if (outcome.kind === "abandoned") {
        return {
          answered: false,
          reason: outcome.reason,
          ...(outcome.timedOut === true ? { timedOut: true } : {}),
        } as const;
      }
      return { answered: false, reason: "an approval decision cannot answer a question" } as const;
    });

/**
 * Bound an in-process `onApprove` decider by the policy's `timeoutMs`: no
 * decision in time denies the call (fail-closed), with a reason the model sees.
 */
export const withDecisionTimeout =
  (decide: BlockApprovalDecider): BlockApprovalDecider =>
  (pending) => {
    const ms = pending.timeoutMs;
    if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return decide(pending);
    return decide(pending).pipe(
      Effect.timeoutTo({
        duration: ms,
        onSuccess: (decision) => decision,
        onTimeout: () => ({ approve: false, reason: `no approval decision within ${ms}ms - denied` }),
      }),
    );
  };

/**
 * Settle a run's live-gate result from an Effect's exit (the `run()`
 * pipeline). Failures and interrupts become an {@link ExecutionError}.
 */
export const settleFromExit = (
  runId: string,
  exit: Exit.Exit<AgentResult, unknown>,
): Effect.Effect<void> =>
  Effect.serviceOption(HumanGate).pipe(
    Effect.flatMap((gate) => {
      if (Option.isNone(gate)) return Effect.void;
      const mapped: Exit.Exit<AgentResult, ExecutionError> = Exit.isSuccess(exit)
        ? Exit.succeed(exit.value)
        : Exit.fail(
            new ExecutionError({
              message: `Run ${runId} ended without a result.`,
              taskId: runId,
              phase: "human-gate",
              cause: exit.cause,
            }),
          );
      return gate.value.settle(runId, mapped);
    }),
  );

/** `run(task, { onApproval })`'s callback (same shape as on the durable path). */
export type LiveApprovalCallback = (pending: {
  readonly runId: string;
  readonly gateId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly effect?: ToolEffect;
  readonly reason?: string;
  readonly batch?: PendingApprovalBatch;
}) =>
  | boolean
  | { approve: boolean; reason?: string; grant?: TrustGrantApprovalPayload }
  | Promise<boolean | { approve: boolean; reason?: string; grant?: TrustGrantApprovalPayload }>;

/**
 * Answer `runId`'s live approval waits with `onApproval` for the duration of
 * `effect` (the `run()` pipeline). Without it a `run()` caller on a live agent
 * would wait for an `approveRun` nobody sends. A throwing or rejecting
 * callback denies (fail-closed). A no-op without a gate in scope.
 */
export const withLiveApprover =
  (runId: string, onApproval: LiveApprovalCallback | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    if (onApproval === undefined) return effect;
    return Effect.flatMap(Effect.serviceOption(HumanGate), (gate) => {
      if (Option.isNone(gate)) return effect;
      const decide = (request: Extract<HumanGateRequest, { kind: "approval" }>) =>
        Effect.tryPromise(() =>
          Promise.resolve(
            onApproval({
              runId: request.runId,
              gateId: request.gateId,
              toolName: request.toolName,
              args: request.args,
              ...(request.pauseReasonKind !== undefined ? { pauseReasonKind: request.pauseReasonKind } : {}),
              ...(request.effect !== undefined ? { effect: request.effect } : {}),
              ...(request.reason !== undefined ? { reason: request.reason } : {}),
              ...(request.batch !== undefined ? { batch: request.batch } : {}),
            }),
          ),
        ).pipe(
          Effect.map((d): { approve: boolean; reason?: string; grant?: TrustGrantApprovalPayload } =>
            typeof d === "boolean" ? { approve: d } : d,
          ),
          Effect.orElseSucceed(
            (): { approve: boolean; reason?: string; grant?: TrustGrantApprovalPayload } => ({
              approve: false,
              reason: "onApproval threw - denied (fail-closed)",
            }),
          ),
          Effect.flatMap((d) =>
            gate.value.answer(request.runId, {
              kind: "approval",
              approve: d.approve,
              ...(d.reason !== undefined ? { reason: d.reason } : {}),
              ...(d.grant !== undefined ? { grant: d.grant } : {}),
            }),
          ),
          Effect.asVoid,
        );
      return Effect.acquireUseRelease(
        gate.value.subscribe(runId, (request) =>
          request.kind === "approval" ? Effect.forkDaemon(decide(request)).pipe(Effect.asVoid) : Effect.void,
        ),
        () => effect,
        (unsubscribe) => unsubscribe,
      );
    });
  };

type StreamCompleted = Extract<AgentStreamEvent, { _tag: "StreamCompleted" }>;

export interface LiveGateStreamHooks {
  readonly completed: (event: StreamCompleted) => Effect.Effect<void>;
  readonly failed: (cause: string) => Effect.Effect<void>;
}

const resultOfStream = (event: StreamCompleted, runId: string, agentId: string): AgentResult => ({
  output: event.output,
  success: event.success ?? true,
  taskId: event.taskId ?? runId,
  agentId: event.agentId ?? agentId,
  metadata: event.metadata,
  goalAchieved: event.goalAchieved ?? null,
  ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
  ...(event.terminatedBy !== undefined ? { terminatedBy: event.terminatedBy } : {}),
  ...(event.receipt !== undefined ? { receipt: event.receipt } : {}),
  ...(event.error !== undefined ? { error: event.error } : {}),
  ...(event.evidenceDelta !== undefined ? { evidenceDelta: event.evidenceDelta } : {}),
  ...(event.abstention !== undefined
    ? { abstention: { reason: event.abstention.reason, missing: event.abstention.missing ?? [] } }
    : {}),
});

/**
 * The stream side of the live gate for one `runStream()` run: projects each
 * request onto the stream as `ApprovalRequested` / `InteractionRequested`
 * (both densities: a UI must render it), and settles the run's result when the
 * stream ends. A no-op without a gate in scope.
 */
export const watchLiveGate = (
  runId: string,
  agentId: string,
  offer: (event: AgentStreamEvent) => Effect.Effect<void>,
): Effect.Effect<LiveGateStreamHooks> =>
  Effect.gen(function* () {
    const gate = yield* Effect.serviceOption(HumanGate);
    const none: LiveGateStreamHooks = { completed: () => Effect.void, failed: () => Effect.void };
    if (Option.isNone(gate)) return none;
    const unsubscribe = yield* gate.value.subscribe(runId, (request) =>
      offer(
        request.kind === "approval"
          ? {
              _tag: "ApprovalRequested",
              runId: request.runId,
              gateId: request.gateId,
              toolName: request.toolName,
              args: request.args,
              ...(request.subAgent !== undefined ? { subAgent: request.subAgent } : {}),
              ...(request.pauseReasonKind !== undefined ? { pauseReasonKind: request.pauseReasonKind } : {}),
              ...(request.effect !== undefined ? { effect: request.effect } : {}),
              ...(request.reason !== undefined ? { reason: request.reason } : {}),
              ...(request.batch !== undefined ? { batch: request.batch } : {}),
            }
          : {
              _tag: "InteractionRequested",
              runId: request.runId,
              interactionId: request.interactionId,
              kind: request.interactionKind,
              prompt: request.prompt,
              schema: request.schema,
              ...(request.questions !== undefined ? { questions: request.questions } : {}),
            },
      ),
    );
    const hooks: LiveGateStreamHooks = {
      completed: (event) =>
        unsubscribe.pipe(Effect.zipRight(gate.value.settle(runId, Exit.succeed(resultOfStream(event, runId, agentId))))),
      failed: (cause) =>
        unsubscribe.pipe(
          Effect.zipRight(
            gate.value.settle(
              runId,
              Exit.fail(new ExecutionError({ message: cause, taskId: runId, phase: "human-gate" })),
            ),
          ),
        ),
    };
    return hooks;
  });
