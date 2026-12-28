/**
 * executeStream factory — produces the streaming execution method exposed by
 * `ExecutionEngineLive`. Wraps the underlying `execute(task)` with a Queue-backed
 * AgentStreamEvent emitter, EventBus subscriptions for ReasoningIterationProgress
 * + ReasoningStepCompleted, and a producer fiber (the run) owned by the stream's
 * scope, whose run-scope stream sink routes the kernel's text deltas to consumers.
 *
 * Extracted from execution-engine.ts (W26-A step 3). The body is behavior-preserving;
 * the only structural change is that `config` and `execute` are now factory parameters
 * instead of closure-captured.
 */
import { toThinkingStreamEvent } from "./thinking-stream.js";
import { toContextPressureStreamEvent } from "./context-pressure-stream.js";
import { toTokenUsageStreamEvent } from "./token-usage-stream.js";
import { subscribeChecklistStream } from "./checklist-stream.js";
import { makeThoughtProjection, toExitGateStreamEvent } from "./strategy-neutral-stream.js";
import { Effect, Either, Exit, Fiber, Layer, Option, Queue, Stream as EStream } from "effect";
import type { Task, TaskResult, RunControllerLike, AgentEvent, TerminatedBy } from "@reactive-agents/core";
import { projectAbstention } from "./abstention-projection.js";
import {
  routeScoped,
  projectChildStarted,
  projectChildCompleted,
  type Projected,
  type StreamScope,
} from "./stream-scope.js";
import type { TaskError } from "@reactive-agents/core";
import { getRunSlot, streamSinkSlot } from "@reactive-agents/core/internal/run-scope";
import { childAgentsSlot } from "../child-agents.js";
import {
  EventBus,
  emitErrorSwallowed,
  errorTag,
  makeRunTree,
  rootContext,
} from "@reactive-agents/core";
import { hash } from "@reactive-agents/runtime-shim";
import { publishRunReceipt } from "./finalize/receipt-event.js";
import { costCompleteOf } from "./finalize/run-cost.js";
import { mkdirSync } from "node:fs";
import type { ReactiveAgentsConfig } from "../types.js";
import type { AgentOutcome, AgentResultMetadata, OutputSchemaOptions } from "../builder/types.js";
import type { SchemaContract } from "@reactive-agents/reasoning";
import { withPostRunCost } from "./finalize/run-cost.js";
import { applyStreamOutputSchema, type StreamSchemaExtra } from "./finalize/stream-schema.js";
import type { AgentStreamEvent, StreamDensity } from "../stream-types.js";
import type { RuntimeErrors } from "../errors.js";
import type { EbLike } from "./runtime-context.js";
import { RunStoreService, defaultDurableRunsDir, durableConfigHash } from "../services/run-store.js";
import { durableStoreRef, runStoreLayerFor } from "../services/run-store-layer.js";
import { installDurableCheckpointing, RunController, type DurableCheckpointing } from "../run-controller.js";
import type { ActiveRuns } from "./active-runs.js";
import { buildOutcomeCtx, deriveTaskOutcome, deriveMetadataToolCalls, failureOutcomeFields, terminalOutcomeFields, withObjectFailure } from "./finalize/derive-outcome.js";
import { resolveReceiptSigningKey, signReceipt } from "../receipt-signing.js";
import type { TrustReceipt } from "@reactive-agents/core";
import { readPosture } from "../chat/todo-seed.js";
import { readToolPosture, resolveRunOrigin } from "./execute-run-config.js";
import { resolveWorkspaceDir, startRun, type RunStateSpec } from "./start-run.js";
import { reportCarriedTools, type DiscoveredToolsOption } from "../chat/discovered-tools-carry.js";
import { writeApprovalPause, writeInteractionPause } from "./durable-resume.js";
import { watchRunTerminal } from "./stream-abort-terminal.js";
import { questionsOfSchema, watchLiveGate } from "./human-gate.js";
import { holdTextUntilScreened, outputScreenActive } from "./answer-release-gate.js";
import { publishRunControlEvents } from "./run-control-events.js";
import { bindSteeringEvents } from "./steering-events.js";
import type { SteerableRuns } from "./steerable-runs.js";

/** The StreamCompleted member of the event union — narrowed so the receipt
 * can be attached via spread after the async signing step. */
type StreamCompletedEvent = Extract<AgentStreamEvent, { _tag: "StreamCompleted" }>;

export interface ExecuteStreamDeps {
  readonly config: ReactiveAgentsConfig;
  readonly execute: (task: Task) => Effect.Effect<TaskResult, RuntimeErrors | TaskError>;
}

/** Loosely-typed bus event as the projections read it (every routed event carries `taskId`). */
type ScopedBusEvent = { readonly taskId?: unknown } & Readonly<Record<string, unknown>>;

/** `{ unconsumedSteering }` when the run's controller still held steering the kernel never applied; closes its queue. */
const unconsumedSteeringField = (controller: RunControllerLike | undefined) => {
  const rest = controller instanceof RunController ? controller.takeUnconsumedSteering() : undefined;
  return rest !== undefined ? { unconsumedSteering: rest } : {};
};

/** Max chars of a tool result/error forwarded on the public stream (full output stays in traces). */
const TOOL_RESULT_STREAM_CAP = 8_000;

const safeParseSchema = (schemaJson: string): unknown => {
  try {
    return JSON.parse(schemaJson);
  } catch {
    return {};
  }
};

const questionsField = (schemaJson: string) => {
  const questions = questionsOfSchema(safeParseSchema(schemaJson));
  return questions !== undefined ? { questions } : {};
};

export const persistApprovalPause = (params: {
  runStoreLayer: Layer.Layer<RunStoreService>;
  runId: string;
  gate: { gateId: string; toolName: string; args: unknown };
}): Effect.Effect<void, never> =>
  writeApprovalPause(params.runId, params.gate).pipe(
    Effect.provide(params.runStoreLayer),
    Effect.catchAllCause((cause) =>
      emitErrorSwallowed({
        site: "runtime/src/engine/execute-stream.ts:persistApprovalPause",
        tag: errorTag(cause),
      }),
    ),
  );

/** Persist a paused-for-interaction run: status → awaiting-interaction + a pending interaction row. Sibling of persistApprovalPause (Task 10). */
export const persistInteractionPause = (params: {
  runStoreLayer: Layer.Layer<RunStoreService>;
  runId: string;
  interaction: { interactionId: string; kind: string; prompt: string; schemaJson: string };
}): Effect.Effect<void, never> =>
  writeInteractionPause(params.runId, params.interaction).pipe(
    Effect.provide(params.runStoreLayer),
    Effect.catchAllCause((cause) =>
      emitErrorSwallowed({
        site: "runtime/src/engine/execute-stream.ts:persistInteractionPause",
        tag: errorTag(cause),
      }),
    ),
  );

/** Options of `executeStream` — the one declaration the engine service, agent and builder share. */
export interface ExecuteStreamOptions extends DiscoveredToolsOption {
  density?: StreamDensity;
  runController?: RunControllerLike;
  /**
   * Agentic-UI kit (Task 13): fired ONCE, synchronously, right after the
   * durable run row is created and its `runId` computed — BEFORE the first
   * stream event is emitted. Only fires on the durable path (when
   * `config.durableRuns` + a runController are set). Lets endpoint helpers
   * open a per-run journal before any event flows. No-op otherwise.
   */
  onRunId?: (runId: string) => void;
  /** The agent's live-run registry: a durable run registers here so `agent.pauseRun` / `stopRun` can reach it. */
  activeRuns?: ActiveRuns;
  /** The agent's steerable-run registry: the run registers its controller (task id, plus durable run id) so `agent.steer(runId, text)` reaches it. */
  steerableRuns?: SteerableRuns;
  /**
   * Agentic-UI kit (Task 13): stamps the durable run row's `user_id`/`org_id`
   * columns so per-identity inbox filtering works. Durable path only.
   */
  identity?: { userId: string; orgId?: string };
  /**
   * Per-run working directory (`runStream(task, { workspace })`). An invalid
   * directory ends the stream with one `StreamError` before anything runs.
   */
  workspace?: string;
  /** Validated per-turn output schema contract (runs inside the stream's active meter & EventBus scope). */
  outputSchemaContract?: SchemaContract<unknown>;
  /** Behavioural options for `outputSchemaContract`. */
  outputSchemaOptions?: OutputSchemaOptions;
}

export type ExecuteStreamFn = (
  task: Task,
  options?: ExecuteStreamOptions,
) => Effect.Effect<EStream.Stream<AgentStreamEvent, Error>>;

export const makeExecuteStream =
  ({ config, execute }: ExecuteStreamDeps): ExecuteStreamFn =>
  (task, options) => {
    // Per-run workspace: a bad directory ends the stream before the run starts
    // (runStream() never throws; its failures are terminal events).
    const workspace = options?.workspace !== undefined ? resolveWorkspaceDir(options.workspace, "runStream({ workspace })") : undefined;
    if (workspace !== undefined && Either.isLeft(workspace)) {
      return Effect.succeed(EStream.succeed<AgentStreamEvent>({ _tag: "StreamError", cause: workspace.left.message }));
    }
    const workspaceDir = workspace !== undefined && Either.isRight(workspace) ? workspace.right : undefined;
    const state: RunStateSpec = {
      ...(options?.runController ? { runController: options.runController } : {}),
      ...(options?.runController instanceof RunController ? { childAgents: options.runController.children } : {}),
      ...(options?.discoveredTools?.length ? { carriedDiscoveredTools: options.discoveredTools } : {}),
    };
    // The run's root entry (engine/start-run.ts), opened synchronously here so
    // the caller's file root is captured. The run starts when the stream is
    // consumed; its producer fiber, forked into the stream's scope below,
    // inherits the run scope, so runStream() and chat() are covered.
    const inRun = startRun({
      context: rootContext(String(task.id), config.agentId),
      // The run lives in the producer fiber below, which closes the children itself.
      childrenOutliveEffect: true,
      ...(workspaceDir !== undefined ? { workspace: workspaceDir } : {}),
      ...(Object.keys(state).length > 0 ? { state } : {}),
    });
    return Effect.succeed(EStream.unwrapScoped(inRun(Effect.gen(function* () {
      const queue = yield* Queue.unbounded<AgentStreamEvent>();
      const runChildren = yield* getRunSlot(childAgentsSlot);
      let pausedForHuman = false;
      const density = options?.density ?? config.streamDensity ?? "tokens";
      const startMs = Date.now();

      const ebOpt = yield* Effect.serviceOption(EventBus).pipe(
        Effect.catchAll(() => Effect.succeed({ _tag: "None" as const })),
      );
      const eb: EbLike | null = ebOpt._tag === "Some" ? (ebOpt.value as EbLike) : null;
      const runTerminal = eb ? yield* watchRunTerminal(eb, String(task.id), config.agentId): undefined;

      if (eb) {
        yield* eb
          .publish({
            _tag: "AgentStreamStarted",
            taskId: String(task.id),
            agentId: config.agentId,
            density,
            timestamp: startMs,
          } as AgentEvent)
          .pipe(
            Effect.catchAll((err) =>
              emitErrorSwallowed({
                site: "runtime/src/engine/execute-stream.ts:AgentStreamStarted",
                tag: errorTag(err),
              }),
            ),
          );
      }

      // Pause / stop / terminate requests and their application go on the bus,
      // and pause / stop ones onto this stream, queued synchronously so an
      // applied stop precedes StreamCompleted (run-control-events.ts).
      yield* publishRunControlEvents(options?.runController, eb, String(task.id), (event) => {
        queue.unsafeOffer(event);
      });
      // Steering: UserSteeringQueued on the bus when a message is accepted,
      // the kernel's UserSteeringApplied as the stream's SteeringApplied.
      const unbindSteering = yield* bindSteeringEvents(options?.runController, eb, String(task.id), (event) => {
        queue.unsafeOffer(event);
      });

      // One scope resolver for every subscription below (stream-scope.ts): root
      // events project as before, descendant (sub-agent) events go through the
      // SAME projection wrapped as SubAgentActivity (full density only), and
      // foreign runs on the shared bus are dropped.
      const scope: StreamScope = { tree: makeRunTree(String(task.id)), wrapDescendants: density === "full", endedRuns: new Set() };
      const offerAt = (site: string) => (chunk: AgentStreamEvent) =>
        Queue.offer(queue, chunk).pipe(
          Effect.asVoid,
          Effect.catchAll((err) =>
            emitErrorSwallowed({
              site: `runtime/src/engine/execute-stream.ts:${site}-offer`,
              tag: errorTag(err),
            }),
          ),
        );
      // Live human gate (human-gate.ts): an in-process approval wait surfaces
      // as ApprovalRequested; the run's end settles the result approveRun returns.
      const liveGate = yield* watchLiveGate(String(task.id), config.agentId, offerAt("ApprovalRequested"));
      const subscribe = (
        tag: AgentEvent["_tag"],
        site: string,
        project: (event: ScopedBusEvent) => Projected,
      ) =>
        eb!
          .on(tag as never, ((event: ScopedBusEvent) =>
            routeScoped(scope, event, project, offerAt(site))) as never)
          .pipe(
            Effect.catchAll((err) =>
              emitErrorSwallowed({
                site: `runtime/src/engine/execute-stream.ts:${site}-subscribe`,
                tag: errorTag(err),
              }),
            ),
          );

      if (eb) {
        yield* subscribe("ReasoningIterationProgress", "IterationProgress", (event) => ({
          _tag: "IterationProgress",
          iteration: event.iteration as number,
          maxIterations: event.maxIterations as number,
          toolsCalledThisStep: event.toolsThisStep as readonly string[],
          status: `iteration ${event.iteration}/${event.maxIterations}`,
        }) as AgentStreamEvent);
      }

      if (eb && density === "full") {
        // Sub-agent lifecycle: the tree learns each child from its AgentStarted/
        // AgentCompleted BEFORE any of that child's other events are routed.
        yield* eb.on("AgentStarted", (event) =>
          Effect.suspend(() => {
            scope.tree.observe(event);
            return routeScoped(scope, event, (e) => (String(e.taskId) === String(task.id) ? undefined : projectChildStarted(e)), offerAt("AgentStarted"));
          }),
        );
        yield* eb.on("AgentCompleted", (event) =>
          Effect.suspend(() => {
            scope.tree.observe(event);
            return routeScoped(scope, event, (e) => (String(e.taskId) === String(task.id) ? undefined : projectChildCompleted(e)), offerAt("AgentCompleted"));
          }),
        );

        // Kernel thoughts only; strategy narration and gate checks have their own events.
        // The thought's iteration comes from its turn's LLM call (see makeThoughtProjection).
        const thoughts = makeThoughtProjection();
        yield* subscribe("ReasoningStepCompleted", "ThoughtEmitted", thoughts.project);
        yield* subscribe("GuardFiredEmitted", "ExitGateDecision", toExitGateStreamEvent);

        yield* subscribe("ThinkingEmitted", "ThinkingEmitted", (event) =>
          toThinkingStreamEvent(event, String(event.taskId ?? "")),
        );

        yield* subscribe("ContextPressure", "ContextPressure", (event) =>
          toContextPressureStreamEvent(event, String(event.taskId ?? "")),
        );

        yield* subscribe("LLMRequestCompleted", "TokenUsage", (event) => {
          thoughts.observeLlmCall(event);
          return toTokenUsageStreamEvent(event, String(event.taskId ?? ""));
        });
      }

      // Tool lifecycle. Both loops already publish these on the bus (kernel:
      // kernel-hooks.ts onAction/onObservation; minimal: inline-act.ts), and
      // execution-engine subscribes to build the receipt — but nothing ever
      // projected them onto the public stream, so `ToolCallStarted` /
      // `ToolCallCompleted` were declared in AgentStreamEvent with zero writers.
      // A consumer saw a run go tool-grounded while observing no tool activity
      // at all (2026-07-12 probe fleet, p8). The receipt read the bus; the
      // stream didn't.
      if (eb && density === "full") {
        yield* subscribe("ToolCallStarted", "ToolCallStarted", (e) => ({
          _tag: "ToolCallStarted",
          toolName: String(e.toolName ?? "unknown"),
          callId: String(e.callId ?? ""),
          ...(e.rationale ? { rationale: e.rationale as import("@reactive-agents/core").Rationale } : {}),
          // So a UI can show a long-running call's arguments before it completes.
          ...(e.args !== undefined ? { args: e.args } : {}),
        }));

        yield* subscribe("StructuredOutputReported", "StructuredOutputReported", (e) => ({
          _tag: "StructuredOutputReported",
          taskId: String(e.taskId ?? ""),
          ...(typeof e.strategy === "string" ? { strategy: e.strategy } : {}),
          report: e.report as import("@reactive-agents/core").StructuredOutputReport,
        }));

        yield* subscribe("ToolCallCompleted", "ToolCallCompleted", (e) => {
          // Inspectable tool calls: forward args + a capped result/error so a
          // chat UI can show what was called and what came back.
          const payloadText =
            typeof e.error === "string"
              ? e.error
              : e.result === undefined
                ? undefined
                : typeof e.result === "string"
                  ? e.result
                  : JSON.stringify(e.result);
          const truncated = payloadText !== undefined && payloadText.length > TOOL_RESULT_STREAM_CAP;
          const capped = truncated ? payloadText.slice(0, TOOL_RESULT_STREAM_CAP) : payloadText;
          return {
            _tag: "ToolCallCompleted",
            toolName: String(e.toolName ?? "unknown"),
            callId: String(e.callId ?? ""),
            durationMs: typeof e.durationMs === "number" ? e.durationMs : 0,
            success: e.success !== false,
            ...(e.args !== undefined ? { args: e.args } : {}),
            ...(capped !== undefined
              ? typeof e.error === "string"
                ? { error: capped }
                : { result: capped }
              : {}),
            ...(truncated ? { resultTruncated: true } : {}),
          };
        });
      }

      // Lifecycle phases. `runObservablePhase` (engine/pipeline.ts) publishes
      // `ExecutionPhaseEntered` / `ExecutionPhaseCompleted` on the bus for every
      // one of the 10 ExecutionEngine phases, and observability subscribes to
      // build metrics — but nothing ever projected them onto the public stream,
      // so `PhaseStarted` / `PhaseCompleted` were declared in AgentStreamEvent
      // (and advertised as density:"full" events in ui-core + the docs) with
      // ZERO writers. A density:"full" consumer waited forever for phase events
      // that were published internally but never surfaced. Byte-identical to the
      // tool-events gap fixed in 61f05489; wired both tags at this single
      // projection point, gated on density:"full", same as the verbose events
      // above. The bus `ExecutionPhaseEntered` carries no timestamp, so the
      // public `PhaseStarted.timestamp` is stamped at projection time.
      if (eb && density === "full") {
        yield* subscribe("ExecutionPhaseEntered", "PhaseStarted", (e) => ({
          _tag: "PhaseStarted",
          phase: String(e.phase ?? "unknown"),
          timestamp: Date.now(),
        }));

        yield* subscribe("ExecutionPhaseCompleted", "PhaseCompleted", (e) => ({
          _tag: "PhaseCompleted",
          phase: String(e.phase ?? "unknown"),
          durationMs: typeof e.durationMs === "number" ? e.durationMs : 0,
        }));

      // Wave C.1 slice 3 — live ledger feed. `KernelHooks.onLedgerAppend`
      // (reasoning/src/kernel/state/kernel-hooks.ts) publishes
      // `LedgerEntryAppended` on the bus once per batch, in ledger `seq`
      // order, for every RunLedger append at an iteration boundary AND
      // once more after loop exit for terminal-transition entries
      // (runner.ts:1470-1476). Nothing projected it onto the public
      // stream — same PhaseStarted-shaped gap. One public `LedgerEntry`
      // chunk per entry in the batch, gated on density:"full".
      //
      // Ordering: `EventBus.publish()` (core/src/services/event-bus.ts)
      // awaits every subscribed handler via `Effect.all` before it
      // resolves — it does NOT fire-and-forget. `hooks.onLedgerAppend` is
      // `yield*`-ed synchronously inside the runner's generator, so this
      // subscription's `Queue.offer` calls below complete strictly before
      // `execute(task)`'s Effect resolves — which is strictly before the
      // `.tap` further down builds and offers `StreamCompleted` onto the
      // SAME queue. This holds even for the runner's final post-loop
      // onLedgerAppend flush (fired after onDone/onError, but still
      // inside the same generator, before `return state`) — so terminal-
      // transition ledger entries DO cross onto the public stream ahead
      // of StreamCompleted, verified in
      // packages/runtime/tests/ledger-event-projection.test.ts.
        yield* subscribe("LedgerEntryAppended", "LedgerEntry", (e) =>
          // A restored batch is the resume seed, already streamed in the prior process.
          e.restored === true ? undefined : ((e.entries as ReadonlyArray<Record<string, unknown>> | undefined) ?? []).map(
            (entry): AgentStreamEvent => ({
              _tag: "LedgerEntry",
              entry,
              seq: typeof entry.seq === "number" ? entry.seq : -1,
            }),
          ),
        );
        // Live checklist: its own tracker owns delegation-tree membership (core
        // makeChecklistTracker), so it is subscribed directly rather than via routeScoped.
        if (config.checklistDisplay !== false) yield* subscribeChecklistStream(eb, queue, String(task.id));
      }

      // This run's think text goes to the consumer's queue. The sink is a
      // per-run cell in the run scope (startRun opened a fresh one above), so it
      // cannot leak to another run; the controller was bound at the run entry.
      // With an output screen configured the deltas wait for the run's end: a
      // blocked answer must not reach the consumer token by token before the
      // screen runs (answer-release-gate.ts). A failed run never flushes them.
      const deltas = holdTextUntilScreened(outputScreenActive(config), (text: string) =>
        Queue.offer(queue, { _tag: "TextDelta", text }).pipe(Effect.map(() => {})),
      );
      (yield* getRunSlot(streamSinkSlot)).current = deltas.sink;

      // ── Durable runs (Phase B write-side) ──
      // Opt-in only: when `.withDurableRuns()` set `config.durableRuns` AND this
      // run carries a RunController, install a fire-and-forget `onCheckpoint`
      // that persists each Nth iteration's serialized snapshot to a SQLite
      // RunStore, plus a `finish(success)` to flip the run status at the end.
      // Absent the opt-in this whole block is skipped: no store, no run row, no
      // db file, and the controller's `onCheckpoint` stays undefined (zero cost).
      let durableInstalled: DurableCheckpointing | undefined;
      // Releases this run from the agent's live-run registry once its end is persisted.
      let releaseActive: () => void = () => undefined;
      // Durable checkpoint hardening (Arc 1 Task 4): `flush()` awaits every
      // checkpoint write started so far. We gate BOTH terminal events
      // (StreamCompleted and StreamError) on it below so a downstream reader
      // (resume, or agent.fork()) that reacts to the terminal event never
      // races an in-flight checkpoint write.
      let durableFlush: (() => Promise<void>) | undefined;
      let runStoreCtx: { runId: string; runStoreLayer: Layer.Layer<RunStoreService> } | undefined;
      let streamConfigHash: string | undefined;
      if (config.durableRuns && options?.runController) {
        const agentId = config.agentId;
        const dir = config.durableRuns.dir ?? defaultDurableRunsDir(agentId);
        if (config.durableRuns.store === undefined) mkdirSync(dir, { recursive: true, mode: 0o700 });
        const checkpointEvery = config.durableRuns.checkpointEvery ?? 1;
        const runStoreLayer = runStoreLayerFor(durableStoreRef({ dir, store: config.durableRuns.store }));
        const runId = hash(`${agentId}:${String(task.id)}:${startMs}`).toString(36);
        const runTaskText = String((task.input as { question?: unknown })?.question ?? task.id);
        runStoreCtx = { runId, runStoreLayer };
        // Agentic-UI kit (Task 13): expose the runId before the first event is
        // emitted so endpoint helpers can open a journal keyed on it. Fired
        // synchronously here (durable path only), ahead of createRun below.
        options.onRunId?.(runId);
        // Phase C: hash the reproducible identity descriptor (not the whole
        // config) so ReactiveAgent.resume() can recompute a matching hash.
        const configHash = durableConfigHash({
          systemPrompt: config.systemPrompt,
          provider: config.provider,
        });
        streamConfigHash = configHash;

        const toolPosture = readToolPosture(task);
        const origin = resolveRunOrigin(task);
        yield* Effect.gen(function* () {
          const store = yield* RunStoreService;
          yield* store.createRun({
            runId,
            agentId,
            task: runTaskText,
            configHash,
            ...(options.identity?.userId !== undefined ? { userId: options.identity.userId } : {}),
            ...(options.identity?.orgId !== undefined ? { orgId: options.identity.orgId } : {}),
            // approveRun/denyRun/resumeRun run in this directory again.
            ...(workspaceDir !== undefined ? { workspace: workspaceDir } : {}),
            ...(toolPosture !== undefined ? { toolPosture } : {}),
            origin,
          });
          // Bound the store: prune finished runs (fail-soft; resumable runs untouched).
          yield* store.prune(config.durableRuns?.retention);
        }).pipe(
          Effect.provide(runStoreLayer),
          Effect.catchAllCause((cause) =>
            emitErrorSwallowed({
              site: "runtime/src/engine/execute-stream.ts:durable-createRun",
              tag: errorTag(cause),
            }),
          ),
        );

        const installed = installDurableCheckpointing(options.runController, {
          runId,
          runStoreLayer,
          checkpointEvery,
          task: runTaskText,
        });
        durableInstalled = installed;
        durableFlush = installed.flush;
        if (options.runController instanceof RunController) {
          releaseActive = options.activeRuns?.register(runId, options.runController) ?? releaseActive;
        }
      }

      if (options?.runController instanceof RunController && options.steerableRuns !== undefined) {
        const releaseSteer = options.steerableRuns.register(
          [String(task.id), ...(runStoreCtx !== undefined ? [runStoreCtx.runId] : [])],
          options.runController,
        );
        const releaseDurable = releaseActive;
        releaseActive = () => {
          releaseDurable();
          releaseSteer();
        };
      }

      // The run's terminal step, atomic: once its terminal event is offered the
      // run ended on its own, so a stream closed now (a consumer that breaks
      // right after StreamCompleted) neither cuts this tail nor fires the
      // interrupt cleanup on the producer below.
      let terminalOffered = false;
      const ctl = options?.runController instanceof RunController ? options.runController : undefined;
      // The stop asked when the controller's abort landed: a pause asked just before it keeps its kind.
      let askedAtAbort: { readonly kind: ReturnType<RunController["requestedStop"]> } | undefined;
      const offerTerminal = (event: AgentStreamEvent, success: boolean, site: string) =>
        Effect.uninterruptible(
          Queue.offer(queue, event).pipe(
            Effect.zipRight(Effect.sync(() => { terminalOffered = true; })),
            Effect.zipRight(
              eb
                ? eb
                    .publish({ _tag: "AgentStreamCompleted", taskId: String(task.id), agentId: config.agentId, success, durationMs: Date.now() - startMs } as AgentEvent)
                    .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: `runtime/src/engine/execute-stream.ts:AgentStreamCompleted-${site}`, tag: errorTag(err) })))
                : Effect.void,
            ),
            // The producer ended on its own (completed, failed or paused): no cancel event follows.
            Effect.zipRight(runTerminal?.settle ?? Effect.void),
          ),
        );
      // Cut before its terminal event (the stream closed: consumer gone, abort,
      // agent dispose): terminate took effect. A durable run is left continuable
      // (the stop asked, else `user-stopped`; final checkpoint from its last
      // finished iteration); a run still open gets its one terminal bus event.
      const cleanupCut = Effect.suspend(() => {
        if (terminalOffered) return Effect.void;
        const asked = askedAtAbort !== undefined ? askedAtAbort.kind : ctl?.requestedStop();
        ctl?.markControlApplied("terminate");
        const durable = durableInstalled;
        return (durable !== undefined
          ? Effect.promise(() => durable.interrupt(asked ?? "user-stopped", asked ?? "terminated").catch(() => undefined))
          : Effect.void
        ).pipe(Effect.zipRight(Effect.sync(() => releaseActive())), Effect.zipRight(runTerminal?.publishIfOpen ?? Effect.void));
      });

      const producer = yield* execute(task).pipe(
        // Chat carry: hand the run's discovered and used tools back inside the
        // run scope, before StreamCompleted is offered (so the next turn sees them).
        Effect.onExit(reportCarriedTools(options?.onDiscoveredTools)),
        Effect.flatMap((taskResult) =>
          options?.outputSchemaContract !== undefined
            ? applyStreamOutputSchema({
                taskId: String(task.id),
                taskResult,
                contract: options.outputSchemaContract,
                ...(options.outputSchemaOptions !== undefined ? { schemaOptions: options.outputSchemaOptions } : {}),
                startMs,
              })
            : Effect.succeed<{ readonly taskResult: TaskResult; readonly extra: StreamSchemaExtra }>({
                taskResult,
                extra: {},
              }),
        ),
        withPostRunCost(String(task.id), options?.outputSchemaContract !== undefined),
        Effect.tap(({ taskResult, extra: schemaExtra }) => {
          const gate = (taskResult as {
            awaitingApprovalFor?: {
              gateId: string;
              toolName: string;
              args: unknown;
              pauseReasonKind?: import("@reactive-agents/core").PauseReasonKind;
              effect?: string;
              reason?: string;
              batch?: import("@reactive-agents/core").PendingApprovalBatch;
            };
          }).awaitingApprovalFor;
          const paused = gate !== undefined && runStoreCtx !== undefined;
          const interaction = (taskResult as { awaitingInteractionFor?: { interactionId: string; kind: string; prompt: string; schemaJson: string } }).awaitingInteractionFor;
          const pausedInteraction = interaction !== undefined && runStoreCtx !== undefined;
          if (paused || pausedInteraction) {
            pausedForHuman = true;
            if (runStoreCtx !== undefined) {
              options?.activeRuns?.parkChildren(runStoreCtx.runId, runChildren);
            }
          }

          const debriefToolsUsed = (taskResult as { debrief?: { toolsUsed?: Array<{ name: string; calls: number; successRate: number }> } })
            .debrief?.toolsUsed;
          const toolSummary =
            debriefToolsUsed && debriefToolsUsed.length > 0
              ? debriefToolsUsed.map((t) => ({ name: t.name, calls: t.calls, avgMs: 0 }))
              : [];
          // The abstention surface + terminatedBy were DECLARED on StreamCompleted
          // and never written, so `runStream()` reported an honest decline as an
          // ordinary answer. The benchmark reads `completed.abstention` (and falls
          // back to `metadata.terminatedBy`), so every abstention-trap task scored
          // 0 through the streaming path regardless of harness behaviour.
          const streamTerminatedBy = (taskResult as { terminatedBy?: TerminatedBy }).terminatedBy;
          const streamAbstention = projectAbstention(
            taskResult as { terminatedBy?: TerminatedBy; abstention?: { reason: string; missing: readonly string[] } },
          );
          // SUPPRESSED on pause paths (awaiting-approval / awaiting-interaction):
          // receipts/goalAchieved belong to terminal results only — a paused
          // run is unfinished, and the resumed run emits its own outcome on
          // completion. Detected on the RAW awaiting descriptors (not the
          // durable-gated `paused` flags) so a pause never grades, durable or
          // not. Mirrors the suppression in reactive-agent.ts.
          const isPausedRun = gate !== undefined || interaction !== undefined;
          // Single terminal-outcome computation (FM-4 part 1, extended task 4
          // of the wire-or-delete hardening wave) — shared with
          // reactive-agent.ts's run() path via deriveTaskOutcome
          // (finalize/derive-outcome.ts), so the two paths cannot silently
          // diverge on deliverables, goalAchieved, toolCalls, or the trust
          // receipt. Hoisted here (was previously computed twice-removed,
          // just for the receipt) so `goalAchieved` on StreamCompleted reads
          // the SAME computation the receipt's verdict is derived from.
          const outcome = isPausedRun
            ? undefined
            : deriveTaskOutcome(
                taskResult,
                buildOutcomeCtx(
                  {
                    ...(config.requiredTools?.tools ? { requiredTools: config.requiredTools.tools } : {}),
                    ...(config.taskContract !== undefined ? { taskContract: config.taskContract } : {}),
                    model: config.defaultModel,
                    provider: config.provider,
                  },
                  String((task.input as { question?: unknown })?.question ?? task.id),
                  {
                    ...(readPosture(task) === "plan" ? { posture: "plan" as const } : {}),
                    ...(streamConfigHash !== undefined ? { configHash: streamConfigHash } : {}),
                    isPausedRun,
                  },
                ),
              );
          const baseMetadata: AgentResultMetadata =
            ((taskResult as { metadata?: AgentResultMetadata }).metadata) ?? {
              duration: Date.now() - startMs,
              cost: 0,
              tokensUsed: 0,
              stepsCount: 0,
            };
          const derivedStreamToolCalls = deriveMetadataToolCalls(
            (baseMetadata as { runLedger?: ReadonlyArray<import("../types.js").RunLedgerEntryShape> })
              .runLedger,
          );
          // StreamCompleted always states `costComplete`; run() keeps absent = complete.
          const streamMetadata: AgentResultMetadata = {
            ...(derivedStreamToolCalls.length > 0 ? { ...baseMetadata, toolCalls: derivedStreamToolCalls } : baseMetadata),
            costComplete: costCompleteOf(baseMetadata),
          };
          // A failed run's output is never replaced with harness text (owner
          // decision 2026-11-10): an empty answer stays empty and the cause
          // rides `error` below, same as run()'s AgentResult.
          const streamOutput = String((taskResult as { output?: unknown }).output ?? "");
          const completedEvent: StreamCompletedEvent = withObjectFailure({
            _tag: "StreamCompleted",
            output: streamOutput,
            metadata: streamMetadata,
            ...schemaExtra,
            ...(streamAbstention !== undefined ? { abstention: streamAbstention } : {}),
            taskId: String(task.id),
            agentId: String(task.agentId),
            ...(toolSummary.length > 0 ? { toolSummary } : {}),
            // Closes the steering queue: messages the kernel never applied ride out here.
            ...unconsumedSteeringField(options?.runController),
            // success/terminatedBy/status: same rule as run()'s AgentResult
            // (terminalOutcomeFields): a durable pause is not a successful end_turn.
            ...terminalOutcomeFields(
              paused || pausedInteraction,
              taskResult as { success?: unknown; terminatedBy?: TerminatedBy; outcome?: AgentOutcome; output?: unknown },
            ),
            // The failure cause (same as AgentResult.error), so stream consumers
            // such as ChatEngine can record a failed run without its output text.
            ...(!isPausedRun && taskResult.success === false && typeof taskResult.error === "string"
              ? { error: taskResult.error }
              : {}),
            ...(paused ? { status: "awaiting-approval" as const } : pausedInteraction ? { status: "awaiting-interaction" as const } : {}),
            ...((taskResult as { evidenceDelta?: number }).evidenceDelta !== undefined
              ? { evidenceDelta: (taskResult as { evidenceDelta?: number }).evidenceDelta }
              : {}),
            // `null` (not omitted) on a paused run, matching
            // `AgentResult.goalAchieved`'s always-present field on run().
            goalAchieved: outcome?.goalAchieved ?? null,
            // Agentic-UI kit (Task 13): stamp the durable runId on EVERY durable
            // StreamCompleted (not just paused ones) so endpoint consumers can
            // attach/replay a completed run by its id. Backward-compatible: the
            // field is optional and was already populated on the pause paths.
            ...(runStoreCtx !== undefined ? { runId: runStoreCtx.runId } : {}),
            ...(paused && runStoreCtx !== undefined
              ? {
                  runId: runStoreCtx.runId,
                  pendingApproval: {
                    runId: runStoreCtx.runId,
                    gateId: gate!.gateId,
                    toolName: gate!.toolName,
                    args: gate!.args,
                    ...(gate!.pauseReasonKind !== undefined ? { pauseReasonKind: gate!.pauseReasonKind } : {}),
                    ...(gate!.effect !== undefined ? { effect: gate!.effect } : {}),
                    ...(gate!.reason !== undefined ? { reason: gate!.reason } : {}),
                    ...(gate!.batch !== undefined ? { batch: gate!.batch } : {}),
                  },
                }
              : {}),
            ...(pausedInteraction && runStoreCtx !== undefined
              ? {
                  runId: runStoreCtx.runId,
                  pendingInteraction: {
                    runId: runStoreCtx.runId,
                    interactionId: interaction!.interactionId,
                    kind: interaction!.kind,
                    prompt: interaction!.prompt,
                    schema: safeParseSchema(interaction!.schemaJson),
                    ...questionsField(interaction!.schemaJson),
                  },
                }
              : {}),
          });
          // Trust receipt (Arc 1 Task 8) — graded evidence about HOW the
          // answer was produced, read off the SAME `outcome` computed above
          // (hoisted so `goalAchieved` and the receipt can never disagree —
          // task 4, wire-or-delete hardening wave). The FULL receipt is
          // attached to `StreamCompleted.receipt` (Task 8 closure — streamed
          // runs are runs; `AgentStream.collect()` reconstructs
          // `AgentResult.receipt` from it), and a lean `TrustEvent`
          // {verdict, confidence} is still emitted before it for progress
          // consumers. NOT a truth certificate — see TrustReceipt's JSDoc in
          // @reactive-agents/core.
          //
          // SUPPRESSED on pause paths (`outcome` is `undefined` there —
          // see `isPausedRun` above): receipts belong to terminal results
          // only — a paused run is unfinished, and the resumed run emits its
          // own receipt on completion. Mirrors the receipt suppression in
          // reactive-agent.ts.
          //
          // SIGNED (Arc 1 Task 9) when a signing key is configured — same
          // Ed25519 wiring as the non-stream site (reactive-agent.ts
          // buildRunTaskEffect's signing step): signing failure degrades to
          // the unsigned receipt and must NEVER fail the stream.
          const unsignedReceipt: TrustReceipt | undefined = outcome?.receipt;
          const signingKey = unsignedReceipt !== undefined
            ? resolveReceiptSigningKey(config.receiptSigningKey)
            : undefined;
          const receiptStep: Effect.Effect<TrustReceipt | undefined> =
            unsignedReceipt !== undefined && signingKey !== undefined
              ? Effect.promise(() =>
                  signReceipt(unsignedReceipt, signingKey).catch(() => unsignedReceipt),
                )
              : Effect.succeed(unsignedReceipt);

          // Persist the pause BEFORE emitting StreamCompleted so callers that
          // consume the event can immediately call decideApproval / respond.
          const persistStep = paused && runStoreCtx !== undefined
            ? persistApprovalPause({ runStoreLayer: runStoreCtx.runStoreLayer, runId: runStoreCtx.runId, gate: gate! })
            : pausedInteraction && runStoreCtx !== undefined
              ? persistInteractionPause({ runStoreLayer: runStoreCtx.runStoreLayer, runId: runStoreCtx.runId, interaction: interaction! })
              : Effect.void;
          // Durable checkpoint hardening (Arc 1 Task 4, extended in the
          // final-review fix): await the durable write BEFORE yielding
          // StreamCompleted — a fork/resume reader (or `rax attach`) that
          // reacts to this event must never race an in-flight checkpoint
          // write, and a consumer that simply exits on StreamCompleted (the
          // normal CLI pattern) must never lose the final status write.
          // On a NON-PAUSED terminal run we await `finish(true)` — it already
          // does `flush()` THEN the status write internally (see
          // run-controller.ts), so there is no separate flush left to do.
          // Paused runs must NOT call finish() (that would mark an
          // unfinished run "completed"); they keep the bare flush() so only
          // checkpoint durability is awaited, ahead of the persistStep status
          // write below. `.catch()` preserves "a status-write failure must
          // never fail the stream".
          const flushStep: Effect.Effect<void> =
            !paused && !pausedInteraction
              ? Effect.promise(() =>
                  durableInstalled
                    ? durableInstalled
                        .settle({
                          success: taskResult.success,
                          ...(streamTerminatedBy !== undefined ? { terminatedBy: streamTerminatedBy } : {}),
                          ...(typeof taskResult.error === "string" ? { error: taskResult.error } : {}),
                          metadata: baseMetadata,
                        })
                        .then(() => undefined, () => undefined)
                    : Promise.resolve(),
                )
              : durableFlush
                ? Effect.promise(() => durableFlush!())
                : Effect.void;
          // TrustEvent must be queued BEFORE the terminal StreamCompleted:
          // the consumer's unfold loop stops reading the queue the instant it
          // sees a terminal tag, so anything offered after it would never be
          // delivered. `undefined` receipt = pause path (suppressed, see
          // above) — no TrustEvent, no StreamCompleted.receipt.
          // The run succeeded, so its output passed the screen: deliver held deltas first.
          return deltas.flush.pipe(
            Effect.zipRight(flushStep),
            Effect.zipRight(persistStep),
            Effect.zipRight(receiptStep),
            Effect.tap((receipt) =>
              publishRunReceipt({ taskId: String(task.id), agentId: config.agentId, receipt })),
            Effect.flatMap((receipt) => {
              const trustStep = receipt !== undefined
                ? Queue.offer(queue, {
                    _tag: "TrustEvent",
                    verdict: receipt.verdict,
                    confidence: receipt.confidence,
                  } satisfies AgentStreamEvent)
                : Effect.void;
              const completed: StreamCompletedEvent = withObjectFailure(
                receipt !== undefined ? { ...completedEvent, receipt } : completedEvent,
              );
              // Settle BEFORE the terminal offer, so an approveRun caller has
              // the result no later than the stream's consumer does.
              const settled = completed._tag === "StreamCompleted" ? liveGate.completed(completed) : Effect.void;
              return trustStep.pipe(Effect.zipRight(settled), Effect.zipRight(offerTerminal(completed, completed.success ?? false, "success")));
            }),
          );
        }),
        Effect.catchAll((err: unknown) => {
          const cause =
            typeof err === "object" && err !== null && "message" in err
              ? String((err as { message: unknown }).message)
              : String(err);
          // Closes the steering queue on failure too: messages the kernel never applied ride out here.
          const errorEvent: AgentStreamEvent = { _tag: "StreamError", cause, ...failureOutcomeFields(err), ...unconsumedSteeringField(options?.runController) };
          // Same durability gate as the success path — this is a hard
          // failure (never a pause), so `finish(false)` is always awaited
          // before the terminal event is offered. finish() flushes then
          // writes the "failed" status internally; `.catch()` keeps a
          // status-write failure from ever failing the stream.
          const flushStep: Effect.Effect<void> = Effect.promise(() =>
            durableInstalled ? durableInstalled.interrupt("error", cause).then(() => undefined, () => undefined) : Promise.resolve(),
          );
          return flushStep.pipe(Effect.zipRight(liveGate.failed(cause)), Effect.zipRight(offerTerminal(errorEvent, false, "failure")));
        }),
        // The run itself can be cut anywhere (an in-flight model call or tool included).
        Effect.interruptible,
        Effect.ensuring(runTerminal?.release ?? Effect.void),
        Effect.ensuring(Effect.sync(() => { releaseActive(); unbindSteering(); })),
        Effect.onExit((exit) => (Exit.isSuccess(exit) && pausedForHuman ? Effect.void : runChildren.close())),
        Effect.onInterrupt(() => cleanupCut),
        // Owned by the stream's scope: closing the stream for any reason interrupts the run.
        Effect.forkScoped,
        // The fiber starts uninterruptible, so the handlers above are in place
        // before any interrupt lands (one already pending at the fork included).
        Effect.uninterruptible,
      );

      // FM-5 (terminate cuts a running stream): the controller's abort
      // interrupts the producer, an in-flight model call or tool included.
      // `checkpoint()`'s cooperative terminate check (iterate-pass.ts) stops
      // the loop before its NEXT provider call; this covers a call already in
      // flight. The producer's own onInterrupt above does the cleanup.
      const ctlSignal = options?.runController?.signal;
      if (ctlSignal) {
        const interruptProducer = (): void => {
          askedAtAbort ??= { kind: ctl?.requestedStop() };
          Effect.runFork(Fiber.interrupt(producer));
        };
        if (ctlSignal.aborted) {
          interruptProducer();
        } else {
          ctlSignal.addEventListener("abort", interruptProducer, { once: true });
          yield* Effect.addFinalizer(() => Effect.sync(() => ctlSignal.removeEventListener("abort", interruptProducer)));
        }
      }

      const events = EStream.unfoldEffect(false as boolean, (done) => {
        if (done) return Effect.succeed(Option.none());
        return Queue.take(queue).pipe(
          Effect.map((event) => {
            const isTerminal =
              event._tag === "StreamCompleted" ||
              event._tag === "StreamError" ||
              event._tag === "StreamCancelled";
            return Option.some([event, isTerminal] as const);
          }),
        );
      });
      // A natural end waits for the run's tail (terminal step, releases, children) before the stream ends.
      return events.pipe(EStream.concat(EStream.execute(Fiber.await(producer))));
    }))));
  };
