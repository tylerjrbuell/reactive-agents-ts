/**
 * Runs saved eval cases and records graded results (`api/evals.ts` serves it).
 *
 * A case run is a Rerun of the case's stored snapshot: the same path a Rerun takes. The stored launch
 * (secret-free, `{{secret.*}}` unresolved) gets the optional one-variable changes laid over it
 * (`applyRunChanges`: provider, model, strategy, max iterations), passes the same start checks
 * (`startChecks`: the workspace still exists, Code Action vs the approval gate), and starts through the
 * runner's own `start`, so approvals, the safety hold and secret resolution are the runner's, not
 * this file's. The run is then graded from its recorded events (`factsOfRun`, `gradeCase`) and the
 * result is stored beside the run it produced.
 *
 * A set run is a batch: its cases run with a small concurrency cap, one result each, all sharing a
 * `batchId`; the pass-rate trend is read from those batches. A run that cannot be graded (it failed,
 * was stopped or blocked, was held at an approval or question, or timed out) records `error` with why:
 * never a pass.
 */
import { Effect, Layer, Option } from "effect";
import { CortexStoreService } from "./store-service.js";
import { CortexRunnerService, type LaunchParams } from "./runner-service.js";
import { applyRunChanges, launchOf, type RunLineage, type RunLineageChanges } from "./run-lineage.js";
import { gradeCase, type RubricJudge } from "./eval-expectations.js";
import { factsOfRun, OUTPUT_EXCERPT_CHARS } from "./eval-case-source.js";
import { computeRunLedgerDimensions, tokenUsageOfRunEvents } from "./eval-ledger-projection.js";
import { makeUtilityRubricJudge } from "./eval-rubric-judge.js";
import { scrubSecrets } from "./secret-scrub.js";
import { errorText } from "./loop-stop-resume.js";
import { startChecks } from "../api/run-lineage-routes.js";
import { getCase, insertResult, listCases, type EvalCaseRow, type EvalResultRow, type NewEvalResult } from "../db/eval-queries.js";
import type { CortexDb } from "../db/toolset-queries.js";
import type { RunId, RunSummary } from "../types.js";

/** What differs per result: everything except the case, batch and timing the runner fills in. */
type ResultBody = Omit<NewEvalResult, "caseId" | "setId" | "batchId" | "batchKind" | "startedAt" | "finishedAt" | "override">;

/** Most cases one "run set" may start at once. */
export const MAX_EVAL_CONCURRENCY = 3;
/** Most batches running at once (each holds model calls and a run slot per case). */
export const MAX_ACTIVE_BATCHES = 2;
/** How long one case run may take before it is stopped and recorded as an error. */
export const DEFAULT_CASE_TIMEOUT_MS = 10 * 60_000;

/** Live progress of a batch (`GET /api/evals/batches/:id`); results are read from the table. */
export interface BatchState {
  readonly batchId: string;
  readonly kind: "case" | "set";
  readonly setId: string;
  readonly total: number;
  readonly done: number;
  readonly status: "running" | "done" | "cancelled";
  readonly changes: RunLineageChanges;
  readonly startedAt: number;
}

export interface EvalRunDeps {
  readonly db: CortexDb;
  readonly storeLayer: Layer.Layer<CortexStoreService>;
  readonly runnerLayer: Layer.Layer<CortexRunnerService>;
  /** Replaces the model-backed rubric judge (tests). Receives the run's provider and model. */
  readonly judgeFor?: (provider: string, model: string | undefined) => RubricJudge;
  readonly pollMs?: number;
  readonly caseTimeoutMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const newBatchId = (): string => `eb_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const HELD: ReadonlySet<RunSummary["status"]> = new Set(["awaiting-approval", "awaiting-interaction"]);

export class EvalRunService {
  private readonly batches = new Map<string, { state: BatchState; cancelled: boolean }>();
  private readonly both: Layer.Layer<CortexStoreService | CortexRunnerService>;
  private readonly pollMs: number;
  private readonly timeoutMs: number;

  constructor(private readonly deps: EvalRunDeps) {
    this.both = Layer.merge(deps.storeLayer, deps.runnerLayer);
    this.pollMs = deps.pollMs ?? 400;
    this.timeoutMs = deps.caseTimeoutMs ?? DEFAULT_CASE_TIMEOUT_MS;
  }

  /** Batches still running. */
  activeCount(): number {
    return [...this.batches.values()].filter((b) => b.state.status === "running").length;
  }

  getBatch(batchId: string): BatchState | undefined {
    return this.batches.get(batchId)?.state;
  }

  /** Stop starting new cases in a batch; a case already running finishes. False when the batch is unknown. */
  cancelBatch(batchId: string): boolean {
    const b = this.batches.get(batchId);
    if (!b) return false;
    b.cancelled = true;
    return true;
  }

  /**
   * Start a batch over `cases` and return at once; the cases run in the background with at most
   * `concurrency` at a time. The caller has checked the caps (`activeCount`, set size).
   */
  startBatch(opts: {
    readonly kind: "case" | "set";
    readonly setId: string;
    readonly caseIds: readonly string[];
    readonly changes: RunLineageChanges;
    readonly concurrency?: number;
  }): BatchState {
    const batchId = newBatchId();
    const entry = {
      state: { batchId, kind: opts.kind, setId: opts.setId, total: opts.caseIds.length, done: 0, status: "running" as BatchState["status"], changes: opts.changes, startedAt: Date.now() },
      cancelled: false,
    };
    this.batches.set(batchId, entry);
    const width = Math.max(1, Math.min(opts.concurrency ?? 1, MAX_EVAL_CONCURRENCY));
    const queue = [...opts.caseIds];
    const worker = async (): Promise<void> => {
      for (let id = queue.shift(); id !== undefined && !entry.cancelled; id = queue.shift()) {
        const row = getCase(this.deps.db, id);
        if (row) await this.runCase(row, batchId, opts.kind, opts.changes);
        entry.state = { ...entry.state, done: entry.state.done + 1 };
      }
    };
    void Promise.all(Array.from({ length: width }, worker)).then(() => {
      entry.state = { ...entry.state, status: entry.cancelled ? "cancelled" : "done" };
    });
    return entry.state;
  }

  /** Every case of a set, in order. */
  caseIdsOf(setId: string): string[] {
    return listCases(this.deps.db, setId).map((c) => c.id);
  }

  /** Run one case, grade it, store and return the result. Never throws: a failure is an `error` result. */
  async runCase(c: EvalCaseRow, batchId: string, kind: "case" | "set", changes: RunLineageChanges): Promise<EvalResultRow> {
    const startedAt = Date.now();
    const base = { caseId: c.id, setId: c.setId, batchId, batchKind: kind, startedAt, ...(Object.keys(changes).length > 0 ? { override: { ...changes } } : {}) };
    const record = (r: ResultBody): EvalResultRow => {
      const row: NewEvalResult = { ...base, ...r, finishedAt: Date.now() };
      return { ...row, id: insertResult(this.deps.db, row) };
    };
    const failed = (error: string, extra: Partial<ResultBody> = {}): EvalResultRow =>
      record({ verdict: "error", error, checks: [], costUsd: 0, judgeCostUsd: 0, costComplete: true, iterations: 0, ...extra });

    const origin = launchOf(c.launch);
    if (!origin) return failed("This case has no saved launch config.");
    const launch: LaunchParams = applyRunChanges(origin, changes);
    const refused = startChecks(launch);
    if (refused) return failed(refused.error);

    try {
      const program = Effect.gen(function* () {
        const runner = yield* CortexRunnerService;
        const store = yield* CortexStoreService;
        const started = yield* runner.start(launch);
        if (c.sourceRunId && Option.isSome(yield* store.getRun(c.sourceRunId))) {
          const lineage: RunLineage = { kind: "rerun", of: c.sourceRunId, changes };
          yield* store.setRunLineage(started.runId, lineage);
        }
        return started.runId;
      });
      const runId = await Effect.runPromise(program.pipe(Effect.provide(this.both)));
      return await this.settle(c, runId, base.startedAt, record, failed);
    } catch (e) {
      return failed(errorText(e));
    }
  }

  /** Wait for the run to end via runner completion notification (bounded by timeoutMs), then grade it. */
  private async settle(
    c: EvalCaseRow,
    runId: string,
    startedAt: number,
    record: (r: ResultBody) => EvalResultRow,
    failed: (error: string, extra?: Partial<ResultBody>) => EvalResultRow,
  ): Promise<EvalResultRow> {
    const read = Effect.gen(function* () {
      const store = yield* CortexStoreService;
      const runner = yield* CortexRunnerService;
      const run = yield* store.getRun(runId);
      const active = yield* runner.getActive();
      return { run: Option.getOrUndefined(run), active: active.has(runId) };
    });
    const look = () => Effect.runPromise(read.pipe(Effect.provide(this.both)));
    const isSettled = (s: { run: RunSummary | undefined; active: boolean }): boolean =>
      Boolean(s.run && (HELD.has(s.run.status) || (s.run.status !== "live" && !s.active)));

    let seen = await look();
    if (!isSettled(seen)) {
      const remaining = Math.max(0, this.timeoutMs - (Date.now() - startedAt));
      if (remaining > 0) {
        const hasNotifier = await Effect.runPromise(
          Effect.map(CortexRunnerService, (r) => typeof r.onRunSettled === "function").pipe(
            Effect.provide(this.deps.runnerLayer),
          ),
        );
        if (hasNotifier) {
          await new Promise<void>((resolve) => {
            let done = false;
            let unsub: (() => void) | undefined;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              unsub?.();
              resolve();
            };
            const timer = setTimeout(finish, remaining);
            void Effect.runPromise(
              Effect.flatMap(CortexRunnerService, (r) =>
                r.onRunSettled ? r.onRunSettled(runId, finish) : Effect.succeed(() => {}),
              ).pipe(Effect.provide(this.deps.runnerLayer)),
            ).then((u) => {
              if (done) u();
              else unsub = u;
            });
          });
          seen = await look();
        }
        // Fallback safety loop only if a test double omits `onRunSettled` or status write lags slightly.
        while (!isSettled(seen) && Date.now() - startedAt < this.timeoutMs) {
          await sleep(this.pollMs);
          seen = await look();
        }
      }
    }
    const run = seen.run;
    if (!run) return failed("The run's record was not found.", { runId });
    if (run.status === "live" || (!HELD.has(run.status) && seen.active)) {
      await Effect.runPromise(Effect.flatMap(CortexRunnerService, (r) => r.stop(runId as RunId)).pipe(Effect.provide(this.deps.runnerLayer), Effect.catchAll(() => Effect.void)));
      return failed(`The run did not finish within ${Math.round(this.timeoutMs / 1000)}s and was stopped.`, { runId, ...this.summaryOf(run) });
    }
    if (HELD.has(run.status)) {
      return failed(`The run is held at ${run.status === "awaiting-approval" ? "an approval" : "a question"}. Answer it in the run, or save the case with approvals handled by the config.`, { runId, ...this.summaryOf(run) });
    }
    // `failed` runs that abstained or came back partial still have an answer to grade; a real failure, a stop or a block does not.
    const gradable = run.status === "completed" || (run.status === "failed" && (run.ending === "abstained" || run.ending === "partial"));
    if (!gradable) {
      const why = run.status === "failed" ? (run.errorMessage ?? "The run failed.") : run.status === "stopped" ? "The run was stopped." : "A guardrail blocked the run.";
      return failed(why, { runId, ...this.summaryOf(run) });
    }

    const events = await Effect.runPromise(Effect.flatMap(CortexStoreService, (s) => s.getRunEvents(runId)).pipe(Effect.provide(this.deps.storeLayer)));
    const facts = factsOfRun(run, events);
    const ledgerDimensions = computeRunLedgerDimensions(events);
    const tokenUsage = tokenUsageOfRunEvents(events, run.tokensUsed ?? 0);
    const provider = run.provider ?? (typeof c.launch.provider === "string" ? c.launch.provider : undefined);
    const model = run.model ?? (typeof c.launch.model === "string" ? c.launch.model : undefined);
    const judge = provider ? (this.deps.judgeFor ?? makeUtilityRubricJudge)(provider, model) : undefined;
    const grade = await gradeCase(c.expectations, facts, c.task, judge);
    return record({
      runId,
      verdict: grade.verdict,
      checks: grade.checks,
      ...this.summaryOf(run),
      judgeCostUsd: grade.judgeCostUsd,
      outputExcerpt: scrubSecrets(facts.output.slice(0, OUTPUT_EXCERPT_CHARS)),
      ledgerDimensions,
      tokensUsed: tokenUsage.tokensUsed,
      billedTokens: tokenUsage.billedTokens,
      cacheReadTokens: tokenUsage.cacheReadTokens,
    });
  }

  private summaryOf(run: RunSummary): Pick<NewEvalResult, "costUsd" | "costComplete" | "iterations" | "provider" | "model"> {
    return {
      costUsd: run.cost,
      costComplete: run.costComplete !== false,
      iterations: run.iterationCount,
      ...(run.provider ? { provider: run.provider } : {}),
      ...(run.model ? { model: run.model } : {}),
    };
  }
}
