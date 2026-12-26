/**
 * Desk-run Continue as a NEW linked run (`agent.resumeRun(id, { newRun: true })`),
 * the same choice chat Continue makes (`chat-resume.ts` `continueOptions`).
 *
 * The framework mints the continuation's id (`<durableRunId>-cont-<8hex>`) inside
 * `resumeRun`, after the agent and its event subscription exist, so the forwarder
 * cannot be bound to a fixed Cortex run id like a fresh desk start. Instead it keys
 * every event by the event's own `taskId`: the first event carrying the continuation
 * id of THIS parent (`AgentStarted`) names the new run. Until then events are held;
 * at that moment the run row is filed with the parent's launch config (Rerun and a
 * later Continue need it), the run is registered as active under the new id (Stop,
 * Terminate and the live view address it), the held events flush, and the Continue
 * answers `{ agentId, runId: <new id> }`. The row's `continued_from` is filled by
 * ingest from `AgentStarted.config.continuedFrom`, like a chat continuation.
 * The parent's row and record are untouched; `resumableRunsOf` drops it from the
 * Continue lists once the child's record names it.
 */
import { Effect, Ref, type Context } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import { emitErrorSwallowed, errorTag } from "@reactive-agents/core";
import type { ReactiveAgent, ResumeRunOptions } from "@reactive-agents/runtime";
import { CortexError } from "../errors.js";
import type { CortexIngestService } from "./ingest-service.js";
import type { CortexStoreService } from "./store-service.js";
import type { CrashedRun } from "./crashed-runs.js";
import { continueOptions } from "./chat-resume.js";
import { durableApprovals } from "./durable-approvals.js";
import { errorText } from "./loop-stop-resume.js";
import { cortexLog, cortexLogRunnerExecution, formatErrorDetails } from "../cortex-log.js";
import type { ActiveEntry } from "./runner-service.js";
import { storeRunReceipt } from "./run-receipt.js";
import type { ShellLease } from "./run-shell-lease.js";

/** A desk run's stop request: set by stop()/terminate(), read when the run settles. */
export type StopControl = {
  requested?: "stop" | "terminate";
  /** The run published AgentStopped / AgentTerminated / ExecutionCancelled itself. */
  sawStopEvent: boolean;
};

/** Events by which a run ends because the user (or the framework) stopped it. */
export const STOP_EVENT_TAGS: ReadonlySet<string> = new Set(["AgentStopped", "AgentTerminated", "ExecutionCancelled"]);

/** Ingest a failed `AgentCompleted` so the UI leaves "loading" when a run rejected. */
export const ingestRunFailure = (
  ingest: Context.Tag.Service<typeof CortexIngestService>,
  agentId: string,
  runId: string,
  startedAt: number,
  err: unknown,
): Effect.Effect<void> =>
  ingest
    .handleEvent(agentId, runId, {
      v: 1,
      agentId,
      runId,
      event: {
        _tag: "AgentCompleted" as const,
        taskId: runId,
        agentId,
        success: false,
        totalIterations: 0,
        totalTokens: 0,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      },
    })
    .pipe(Effect.catchAll((e) => emitErrorSwallowed({ site: "cortex/server/services/desk-continue.ts:failure", tag: errorTag(e) })));

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The continuation id an event belongs to: its `taskId` when it is exactly
 * `<parentId>-cont-<8hex>` (what the framework mints for `resumeRun({ newRun: true })`),
 * or `<parentId>-fork-<8hex>` when `suffix` is `"fork"` (what `agent.fork` mints); anything
 * else (sub-agent tasks, other runs) is `undefined`. Pure.
 */
export const continuationIdOf = (parentId: string, event: unknown, suffix: "cont" | "fork" = "cont"): string | undefined => {
  const taskId: unknown = typeof event === "object" && event !== null ? Reflect.get(event, "taskId") : undefined;
  return typeof taskId === "string" && new RegExp(`^${escapeRe(parentId)}-${suffix}-[0-9a-f]{8}$`).test(taskId) ? taskId : undefined;
};

/**
 * What differs between the two ways a desk run is derived from a durable record: Continue
 * (`resumeRun({ newRun: true })`, same logical run) and Fork (`agent.fork`, a counterfactual
 * restart from a chosen checkpoint). Everything else (build, subscribe, key by taskId, file the
 * row, register as active, finalize) is shared.
 */
export interface DerivedRunKind {
  /** The id infix the framework mints for this kind. */
  readonly suffix: "cont" | "fork";
  /** Start the derived run on the rebuilt agent. */
  readonly invoke: (agent: ReactiveAgent, durableRunId: string) => Promise<{ readonly runId?: unknown }>;
  /** Extra fields for the new run's row. */
  readonly rowOpts: (parentRunId: string) => { readonly continuedFrom?: string };
  /** Runs once the new run's row exists (a Fork files its lineage here). */
  readonly onAttach?: (childRunId: string) => Effect.Effect<void>;
  /**
   * The new run carries on the parent (Continue): once it has started, a paused entry still held for the
   * parent is dropped, so nobody answers the run that was left. Only that one: the agent id is shared with
   * forks of the same run, and each of those can still be answered. A Fork leaves its origin answerable.
   */
  readonly replacesParent?: true;
  /** For the log line. */
  readonly label: string;
}

/** Continue: `resumeRun(durableRunId, { ...opts, newRun: true })`; the row's `continued_from` is the parent. */
export const continueKind = (resumeOpts?: ResumeRunOptions): DerivedRunKind => ({
  suffix: "cont",
  invoke: (agent, durableRunId) => agent.resumeRun(durableRunId, continueOptions(resumeOpts ?? {})),
  rowOpts: (parentRunId) => ({ continuedFrom: parentRunId }),
  replacesParent: true,
  label: "continuing interrupted run as a new linked run",
});

/** What {@link makeDeskContinue} needs from the runner (captured at layer build, never read from context later). */
export interface DeskContinueDeps {
  readonly store: Context.Tag.Service<typeof CortexStoreService>;
  readonly ingest: Context.Tag.Service<typeof CortexIngestService>;
  readonly activeRef: Ref.Ref<Map<string, ActiveEntry>>;
  readonly finalizeRun: (runId: string, unsubscribe?: () => void, agent?: ReactiveAgent) => Effect.Effect<void>;
  /** Rebuild the run's agent from its stored launch config under the same agent id. */
  readonly buildAgent: (crashed: CrashedRun, shellEnv?: Record<string, string>) => Effect.Effect<ReactiveAgent, CortexError>;
  /** Optional factory producing a scoped run-token lease for Continue/Fork (`deskShellLease`). */
  readonly createShellLease?: (crashed: CrashedRun, leaseKey: string) => ShellLease | undefined;
}

type Ready = { readonly ok: true; readonly runId: string } | { readonly ok: false; readonly error: unknown };

/** The runner's `resumeCrashed`: continue an interrupted desk run as a new linked run. */
export const makeDeskContinue =
  (deps: DeskContinueDeps) =>
  (crashed: CrashedRun, resumeOpts?: ResumeRunOptions): Effect.Effect<{ agentId: string; runId: string }, CortexError> =>
    makeDeskDerived(deps)(crashed, continueKind(resumeOpts));

/** The runner's `forkRun`: Continue and Fork share this one rail, differing by their {@link DerivedRunKind}. */
export const makeDeskDerived =
  (deps: DeskContinueDeps) =>
  (crashed: CrashedRun, kind: DerivedRunKind): Effect.Effect<{ agentId: string; runId: string }, CortexError> =>
    Effect.gen(function* () {
      const { runId: parentRunId, agentId, durableRunId, launch } = crashed;
      if ((yield* Ref.get(deps.activeRef)).has(parentRunId)) {
        return yield* Effect.fail(new CortexError({ message: `Run ${parentRunId} is already running` }));
      }
      const leaseKey = `${parentRunId}-${kind.suffix}-${crypto.randomUUID().slice(0, 8)}`;
      const shellLease = deps.createShellLease?.(crashed, leaseKey);
      const agent = yield* deps.buildAgent(crashed, shellLease?.env);
      const startedAt = Date.now();
      const control: StopControl = { sawStopEvent: false };

      let childId: string | undefined;
      const held: AgentEvent[] = [];
      let unsubscribe: () => void = () => {};
      let markSettled: () => void = () => {};
      const settled = new Promise<void>((resolve) => {
        markSettled = resolve;
      });
      let markReady: (r: Ready) => void = () => {};
      const ready = new Promise<Ready>((resolve) => {
        markReady = resolve;
      });

      const forward = (id: string, event: AgentEvent): void => {
        Effect.runFork(
          deps.ingest
            .handleEvent(agentId, id, { v: 1, agentId, runId: id, event })
            .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "cortex/server/services/desk-continue.ts:forward", tag: errorTag(err) }))),
        );
      };

      // The new run is named: file its row (with the launch config), register it, flush what was held.
      const attach = (id: string): void => {
        childId = id;
        Effect.runSync(
          deps.store
            .ensureRunRow(agentId, id, {
              ...(crashed.name ? { displayName: crashed.name } : {}),
              launchParamsJson: JSON.stringify(launch),
              // Continue: the PARENT'S CORTEX run id (the framework's own `continuedFrom` is its durable id, which
              // differs from the Cortex id of a desk run). Set before any event, so ingest's first-seen value never wins.
              ...kind.rowOpts(parentRunId),
            })
            .pipe(Effect.catchAll((err) => emitErrorSwallowed({ site: "cortex/server/services/desk-continue.ts:row", tag: errorTag(err) }))),
        );
        if (kind.onAttach) Effect.runSync(kind.onAttach(id));
        if (kind.replacesParent) void durableApprovals.finalize(durableRunId);
        Effect.runSync(
          Ref.update(deps.activeRef, (m) =>
            new Map(m).set(id, {
              agentId, runId: id, agent, startedAt, unsubscribe, settled, control,
              ...(shellLease ? { endShellLease: shellLease.end } : {}),
            }),
          ),
        );
        for (const e of held.splice(0)) forward(id, e);
        markReady({ ok: true, runId: id });
      };

      unsubscribe = yield* Effect.tryPromise({
        try: () =>
          agent.subscribe((event) => {
            if (STOP_EVENT_TAGS.has(event._tag)) control.sawStopEvent = true;
            if (childId !== undefined) return forward(childId, event);
            const id = continuationIdOf(durableRunId, event, kind.suffix);
            if (id === undefined) {
              held.push(event);
              return;
            }
            attach(id);
            forward(id, event);
          }),
        catch: (e) => new CortexError({ message: `Failed to subscribe runner to agent events: ${String(e)}`, cause: e }),
      }).pipe(
        Effect.tapError(() => {
          shellLease?.end();
          return Effect.promise(() => agent.dispose()).pipe(Effect.ignore);
        }),
      );

      cortexLog("info", "runner", kind.label, { agentId, runId: parentRunId, durableRunId });
      shellLease?.begin();
      // Its sub-agents' approvals wait live, as in the run it continues (always a durable one).
      const unwatchLive = durableApprovals.watchLive({ agentId, agent, durable: true });
      let paused = false;
      void kind
        .invoke(agent, durableRunId)
        .then((result) => {
          // A run that ended without any event we could key: the result still names it.
          if (childId === undefined && typeof result.runId === "string") attach(result.runId);
          const runId = childId;
          if (runId === undefined) return markReady({ ok: false, error: new CortexError({ message: "The continued run reported no run id" }) });
          // The receipt is on the result and on no bus event: keep it under the new run (run-receipt.ts). A paused
          // result has none; registered with the paused run, so the receipt of the answered run is kept too.
          const onResult = (res: unknown) => storeRunReceipt(deps.ingest, { agentId, runId }, res);
          paused = durableApprovals.keepIfPaused({ agentId, cortexRunId: runId, agent, startedAt, onResult }, result) !== undefined;
          onResult(result);
        })
        .catch((err) => {
          cortexLogRunnerExecution(kind.suffix === "fork" ? "agent.fork rejected" : "agent.resumeRun rejected", { agentId, runId: parentRunId, durableRunId, ...formatErrorDetails(err) });
          if (childId === undefined) markReady({ ok: false, error: err });
          else Effect.runFork(ingestRunFailure(deps.ingest, agentId, childId, startedAt, err));
        })
        .finally(() => {
          unwatchLive();
          shellLease?.end();
          markSettled();
          // Paused: it only leaves the active list. Its agent and subscription stay for the answer.
          if (childId !== undefined) void Effect.runPromise(paused ? deps.finalizeRun(childId) : deps.finalizeRun(childId, unsubscribe, agent));
          else {
            unsubscribe();
            void agent.dispose().catch(() => undefined);
          }
        });

      const outcome = yield* Effect.promise(() => ready);
      if (!outcome.ok) return yield* Effect.fail(new CortexError({ message: errorText(outcome.error), cause: outcome.error }));
      return { agentId, runId: outcome.runId };
    });
