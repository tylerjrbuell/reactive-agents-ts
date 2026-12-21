/**
 * /api/evals — saved eval cases: pin a finished run's task, config and expected behaviour as a named
 * case in a case set, run cases, and read pass/fail per expectation with history.
 *
 *  - `GET/POST /sets`, `GET/PATCH/DELETE /sets/:id`        case sets (detail carries each case's latest result, recent history and the pass-rate trend)
 *  - `GET /sets/:id/export`                                 the set as a framework `EvalSuite` (+ what did not map)
 *  - `GET /draft?runId=` or `?sessionId=&turnId=`           what "Save as eval case" would store, before saving (task, config summary, what was left out, suggested expectations)
 *  - `POST /sets/:id/cases`, `PATCH/DELETE /cases/:id`      cases; a case is saved from a desk run or a chat turn, or typed in
 *  - `POST /cases/:id/run`, `POST /sets/:id/run`            start a graded run (optionally with provider/model/strategy/maxIterations changed, the Rerun mechanism); answers a batch to poll
 *  - `GET /batches/:id`, `POST /batches/:id/cancel`         progress of a run; results are the batch's rows
 *  - `GET /cases/:id/results`                               a case's history, newest first
 *
 * What a case stores is secret-free (`services/eval-case-source.ts`); a run starts through the runner's own
 * start path with the same checks a Rerun takes (`services/eval-runner.ts`).
 */
import { Elysia, t } from "elysia";
import { Effect, Layer, Option } from "effect";
import { CortexStoreService } from "../services/store-service.js";
import type { CortexRunnerService } from "../services/runner-service.js";
import { knownChoices } from "./run-lineage-routes.js";
import { parseRunChanges, launchOf } from "../services/run-lineage.js";
import { evalSuiteOf, parseExpectations, type Expectation, type RunFacts, type RubricJudge } from "../services/eval-expectations.js";
import { caseNameOf, factsOfRun, launchSnapshotOf, redactExpectations, suggestedExpectations, taskOfRunEvents } from "../services/eval-case-source.js";
import { EvalRunService, MAX_ACTIVE_BATCHES, MAX_EVAL_CONCURRENCY } from "../services/eval-runner.js";
import { evaluateEvalSetGate, type EvalSetGateOptions } from "../services/eval-gate.js";
import { getChatSession, getChatTurns } from "../db/chat-queries.js";
import {
  MAX_CASES_PER_SET, MAX_DESCRIPTION, MAX_NAME, MAX_SETS, batchResults, countCases, countSets, deleteCase, deleteSet, getCase, getSet,
  insertCase, insertSet, latestResultsOfSet, listCases, listResults, listSets, setTrend, updateCase, updateSet, type EvalCaseRow,
} from "../db/eval-queries.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { emitResourceChanged } from "../services/resource-events.js";

const newId = (prefix: string): string => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() !== "" && v.length <= max ? v.trim() : undefined);

/** The config facts a person recognises a case by (the stored launch itself is not returned). */
function launchSummaryOf(launch: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const tools = Array.isArray(launch.tools) ? launch.tools.length : 0;
  return {
    ...(typeof launch.provider === "string" ? { provider: launch.provider } : {}),
    ...(typeof launch.model === "string" ? { model: launch.model } : {}),
    ...(typeof launch.strategy === "string" ? { strategy: launch.strategy } : {}),
    ...(typeof launch.maxIterations === "number" ? { maxIterations: launch.maxIterations } : {}),
    tools,
    ...(typeof launch.workspace === "string" ? { workspace: launch.workspace } : {}),
  };
}

const caseOut = (c: EvalCaseRow) => ({
  id: c.id, setId: c.setId, name: c.name, task: c.task, expectations: c.expectations,
  ...(c.sourceRunId ? { sourceRunId: c.sourceRunId } : {}), createdAt: c.createdAt, updatedAt: c.updatedAt,
  config: launchSummaryOf(c.launch),
});

type Source = { readonly runId: string } | { readonly sessionId: string; readonly turnId: number };
/** Shown with a case saved from a run Cortex did not start: only provider, model and strategy are pinned. */
const EXTERNAL_RUN_TOOLS_NOTE =
  "This run was reported from outside Cortex, so only its provider, model and strategy are pinned. The case runs with the default tool set, not the tools the run had: a case that depends on a tool may behave differently.";

type SourceRead =
  | { readonly ok: true; readonly task: string; readonly config: Record<string, unknown>; readonly sourceRunId?: string; readonly facts?: RunFacts; readonly notes?: readonly string[] }
  | { readonly ok: false; readonly status: number; readonly error: string };

export const evalsRouter = (
  db: CortexDb,
  storeLayer: Layer.Layer<CortexStoreService>,
  runnerLayer: Layer.Layer<CortexRunnerService>,
  opts: { readonly judgeFor?: (provider: string, model: string | undefined) => RubricJudge; readonly pollMs?: number; readonly caseTimeoutMs?: number } = {},
) => {
  const runs = new EvalRunService({ db, storeLayer, runnerLayer, ...opts });
  const runStore = <A>(f: (s: CortexStoreService["Type"]) => Effect.Effect<A, unknown>): Promise<A> =>
    Effect.runPromise(Effect.flatMap(CortexStoreService, f).pipe(Effect.provide(storeLayer)));

  /** The task, config and (when the run exists) facts a case would be saved from. */
  async function readSource(src: Source): Promise<SourceRead> {
    if ("runId" in src) {
      const run = await runStore((s) => s.getRun(src.runId));
      if (Option.isNone(run)) return { ok: false, status: 404, error: "Run not found" };
      const launch = launchOf(await runStore((s) => s.getLaunchParams(src.runId)));
      const events = await runStore((s) => s.getRunEvents(src.runId));
      const facts = factsOfRun(run.value, events);
      if (launch) return { ok: true, task: launch.prompt, config: { ...launch }, sourceRunId: src.runId, facts };
      // No launch snapshot (a run reported from outside Cortex): the case input is the run's own task,
      // and the config is what the run row recorded, so the case runs with framework defaults otherwise.
      const task = taskOfRunEvents(events);
      if (!task) return { ok: false, status: 400, error: "This run has no task input to pin (no saved config and no recorded task, or the task was clipped)." };
      const config: Record<string, unknown> = {
        ...(run.value.provider ? { provider: run.value.provider } : {}),
        ...(run.value.model ? { model: run.value.model } : {}),
        ...(run.value.strategy ? { strategy: run.value.strategy } : {}),
      };
      // The run's tool set is not on the run row (only which tools it called), and a called tool is not
      // the set it was offered: pinning one would invent a config. The case says so instead.
      return { ok: true, task, config, sourceRunId: src.runId, facts, notes: [EXTERNAL_RUN_TOOLS_NOTE] };
    }
    const session = getChatSession(db, src.sessionId);
    if (!session) return { ok: false, status: 404, error: "Chat session not found" };
    const turns = getChatTurns(db, src.sessionId);
    const at = turns.findIndex((x) => x.id === src.turnId);
    const turn = at >= 0 ? turns[at] : undefined;
    if (!turn) return { ok: false, status: 404, error: "Chat turn not found" };
    const user = turn.role === "user" ? turn : turns.slice(0, at).reverse().find((x) => x.role === "user");
    if (!user) return { ok: false, status: 400, error: "That turn has no user message before it." };
    const answered = turn.role === "assistant" ? turn : turns.slice(at + 1).find((x) => x.role === "assistant");
    const config: Record<string, unknown> = {
      ...session.agentConfig,
      ...(answered?.provider ? { provider: answered.provider } : {}),
      ...(answered?.model ? { model: answered.model } : {}),
    };
    let facts: RunFacts | undefined;
    if (answered?.runId) {
      const run = await runStore((s) => s.getRun(answered.runId ?? ""));
      if (Option.isSome(run)) facts = factsOfRun(run.value, await runStore((s) => s.getRunEvents(answered.runId ?? "")));
    }
    return { ok: true, task: user.content, config, ...(answered?.runId ? { sourceRunId: answered.runId } : {}), ...(facts ? { facts } : {}) };
  }

  const sourceOfQuery = (q: Record<string, string | undefined>): Source | undefined => {
    if (q.runId) return { runId: q.runId };
    const turnId = Number(q.turnId);
    return q.sessionId && Number.isInteger(turnId) ? { sessionId: q.sessionId, turnId } : undefined;
  };

  const startRun = (kind: "case" | "set", setId: string, caseIds: readonly string[], rawBody: unknown, set: { status?: number | string }) => {
    const body: Record<string, unknown> = rawBody !== null && typeof rawBody === "object" ? { ...(rawBody as Record<string, unknown>) } : {};
    const concurrency = typeof body.concurrency === "number" && Number.isInteger(body.concurrency) ? Math.max(1, Math.min(body.concurrency, MAX_EVAL_CONCURRENCY)) : 1;
    delete body.concurrency;
    const checked = parseRunChanges(body, knownChoices());
    if (!checked.ok) {
      set.status = 400;
      return { error: checked.error };
    }
    if (caseIds.length === 0) {
      set.status = 400;
      return { error: "This set has no cases to run." };
    }
    if (runs.activeCount() >= MAX_ACTIVE_BATCHES) {
      set.status = 429;
      return { error: `${MAX_ACTIVE_BATCHES} eval runs are already going. Wait for one to finish, or cancel it.` };
    }
    return runs.startBatch({ kind, setId, caseIds, changes: checked.changes, concurrency });
  };

  return new Elysia({ prefix: "/api/evals" })
    .get("/sets", () => ({
      sets: listSets(db).map((s) => {
        const trend = setTrend(db, s.id, 1);
        return { ...s, caseCount: countCases(db, s.id), ...(trend[0] ? { lastRun: trend[0] } : {}) };
      }),
    }))
    .post("/sets", ({ body, set }) => {
      const name = text(body.name, MAX_NAME);
      if (!name) {
        set.status = 400;
        return { error: `A set needs a name (at most ${MAX_NAME} characters).` };
      }
      const description = body.description === undefined ? "" : text(body.description, MAX_DESCRIPTION);
      if (description === undefined) {
        set.status = 400;
        return { error: `The description is too long (at most ${MAX_DESCRIPTION} characters).` };
      }
      if (countSets(db) >= MAX_SETS) {
        set.status = 409;
        return { error: `At most ${MAX_SETS} case sets. Delete one first.` };
      }
      const id = newId("es");
      insertSet(db, { id, name, description });
      emitResourceChanged("evals", "create-set", id);
      return { id };
    }, { body: t.Object({ name: t.String(), description: t.Optional(t.String()) }) })
    .get("/sets/:id", ({ params, set }) => {
      const row = getSet(db, params.id);
      if (!row) {
        set.status = 404;
        return { error: "Case set not found" };
      }
      const latest = latestResultsOfSet(db, row.id);
      return {
        set: row,
        cases: listCases(db, row.id).map((c) => ({
          ...caseOut(c),
          ...(latest.get(c.id) ? { latest: latest.get(c.id) } : {}),
          history: listResults(db, c.id, 12).map((r) => ({ id: r.id, at: r.startedAt, verdict: r.verdict, ...(r.model ? { model: r.model } : {}) })),
        })),
        trend: setTrend(db, row.id),
        limits: { maxCases: MAX_CASES_PER_SET, maxConcurrency: MAX_EVAL_CONCURRENCY },
      };
    })
    .patch("/sets/:id", ({ params, body, set }) => {
      const name = body.name === undefined ? undefined : text(body.name, MAX_NAME);
      const description = body.description === undefined ? undefined : (body.description.trim() === "" ? "" : text(body.description, MAX_DESCRIPTION));
      if ((body.name !== undefined && !name) || (body.description !== undefined && description === undefined)) {
        set.status = 400;
        return { error: "The name or description is empty or too long." };
      }
      if (!updateSet(db, params.id, { ...(name ? { name } : {}), ...(description !== undefined ? { description } : {}) })) {
        set.status = 404;
        return { error: "Case set not found" };
      }
      emitResourceChanged("evals", "update-set", params.id);
      return { ok: true };
    }, { body: t.Object({ name: t.Optional(t.String()), description: t.Optional(t.String()) }) })
    .delete("/sets/:id", ({ params, set }) => {
      if (!deleteSet(db, params.id)) {
        set.status = 404;
        return { error: "Case set not found" };
      }
      emitResourceChanged("evals", "delete-set", params.id);
      return { ok: true };
    })
    .get("/sets/:id/export", ({ params, set }) => {
      const row = getSet(db, params.id);
      if (!row) {
        set.status = 404;
        return { error: "Case set not found" };
      }
      return evalSuiteOf(row, listCases(db, row.id));
    })
    .get("/draft", async ({ query, set }) => {
      const src = sourceOfQuery(query);
      if (!src) {
        set.status = 400;
        return { error: "Give runId, or sessionId and turnId." };
      }
      const read = await readSource(src);
      if (!read.ok) {
        set.status = read.status;
        return { error: read.error };
      }
      const snap = launchSnapshotOf(read.config, read.task);
      if (!snap.ok) {
        set.status = 400;
        return { error: snap.error };
      }
      return {
        task: snap.task,
        name: caseNameOf(snap.task),
        config: launchSummaryOf(snap.launch),
        dropped: snap.dropped,
        ...(read.notes?.length ? { notes: read.notes } : {}),
        ...(read.sourceRunId ? { sourceRunId: read.sourceRunId } : {}),
        ...(read.facts ? { output: read.facts.output.slice(0, 2_000), iterations: read.facts.iterations, costUsd: read.facts.costUsd, toolsCalled: [...new Set(read.facts.toolsCalled)] } : {}),
        suggested: read.facts ? suggestedExpectations(read.facts) : [],
      };
    })
    .post("/sets/:id/cases", async ({ params, body, set }) => {
      const row = getSet(db, params.id);
      if (!row) {
        set.status = 404;
        return { error: "Case set not found" };
      }
      if (countCases(db, row.id) >= MAX_CASES_PER_SET) {
        set.status = 409;
        return { error: `A set holds at most ${MAX_CASES_PER_SET} cases.` };
      }
      const exp = parseExpectations(body.expectations);
      if (!exp.ok) {
        set.status = 400;
        return { error: exp.error };
      }
      const src = body.runId ? { runId: body.runId } : body.sessionId && body.turnId !== undefined ? { sessionId: body.sessionId, turnId: body.turnId } : undefined;
      let config: Record<string, unknown> = {};
      let task = body.task ?? "";
      let sourceRunId: string | undefined;
      let notes: readonly string[] = [];
      if (src) {
        const read = await readSource(src);
        if (!read.ok) {
          set.status = read.status;
          return { error: read.error };
        }
        config = read.config;
        task = body.task ?? read.task;
        sourceRunId = read.sourceRunId;
        notes = read.notes ?? [];
      } else {
        // Typed in: only the choices a Rerun may change; everything else is the runner's default.
        for (const k of ["provider", "model", "strategy", "maxIterations"] as const) if (body[k] !== undefined && body[k] !== "") config[k] = body[k];
      }
      const snap = launchSnapshotOf(config, task);
      if (!snap.ok) {
        set.status = 400;
        return { error: snap.error };
      }
      const name = text(body.name, MAX_NAME) ?? caseNameOf(snap.task);
      const id = newId("ec");
      insertCase(db, { id, setId: row.id, name, task: snap.task, launch: snap.launch, expectations: redactExpectations(exp.expectations), ...(sourceRunId ? { sourceRunId } : {}) });
      emitResourceChanged("evals", "create-case", id);
      return { id, dropped: snap.dropped, ...(notes.length > 0 ? { notes } : {}) };
    }, {
      body: t.Object({
        name: t.Optional(t.String()), task: t.Optional(t.String()), expectations: t.Unknown(),
        runId: t.Optional(t.String()), sessionId: t.Optional(t.String()), turnId: t.Optional(t.Number()),
        provider: t.Optional(t.String()), model: t.Optional(t.String()), strategy: t.Optional(t.String()), maxIterations: t.Optional(t.Number()),
      }),
    })
    .patch("/cases/:id", ({ params, body, set }) => {
      const cur = getCase(db, params.id);
      if (!cur) {
        set.status = 404;
        return { error: "Case not found" };
      }
      let expectations: readonly Expectation[] | undefined;
      if (body.expectations !== undefined) {
        const exp = parseExpectations(body.expectations);
        if (!exp.ok) {
          set.status = 400;
          return { error: exp.error };
        }
        expectations = redactExpectations(exp.expectations);
      }
      let task: string | undefined;
      let launch: Record<string, unknown> | undefined;
      if (body.task !== undefined) {
        const snap = launchSnapshotOf(cur.launch, body.task);
        if (!snap.ok) {
          set.status = 400;
          return { error: snap.error };
        }
        task = snap.task;
        launch = snap.launch;
      }
      const name = body.name === undefined ? undefined : text(body.name, MAX_NAME);
      if (body.name !== undefined && !name) {
        set.status = 400;
        return { error: `A case needs a name (at most ${MAX_NAME} characters).` };
      }
      updateCase(db, cur.id, { ...(name ? { name } : {}), ...(task !== undefined ? { task } : {}), ...(launch ? { launch } : {}), ...(expectations ? { expectations } : {}) });
      emitResourceChanged("evals", "update-case", cur.id);
      return { ok: true };
    }, { body: t.Object({ name: t.Optional(t.String()), task: t.Optional(t.String()), expectations: t.Optional(t.Unknown()) }) })
    .delete("/cases/:id", ({ params, set }) => {
      if (!deleteCase(db, params.id)) {
        set.status = 404;
        return { error: "Case not found" };
      }
      emitResourceChanged("evals", "delete-case", params.id);
      return { ok: true };
    })
    .get("/cases/:id/results", ({ params, query, set }) => {
      if (!getCase(db, params.id)) {
        set.status = 404;
        return { error: "Case not found" };
      }
      const limit = Math.max(1, Math.min(Number(query.limit) || 30, 100));
      return { results: listResults(db, params.id, limit) };
    })
    .post("/cases/:id/run", ({ params, body, set }) => {
      const c = getCase(db, params.id);
      if (!c) {
        set.status = 404;
        return { error: "Case not found" };
      }
      const res = startRun("case", c.setId, [c.id], body, set);
      if ("batchId" in res) emitResourceChanged("evals", "run-case", c.id);
      return res;
    }, { body: t.Optional(t.Unknown()) })
    .post("/sets/:id/run", ({ params, body, set }) => {
      const row = getSet(db, params.id);
      if (!row) {
        set.status = 404;
        return { error: "Case set not found" };
      }
      const res = startRun("set", row.id, runs.caseIdsOf(row.id), body, set);
      if ("batchId" in res) emitResourceChanged("evals", "run-set", row.id);
      return res;
    }, { body: t.Optional(t.Unknown()) })
    .post("/sets/:id/gate", ({ params, body, set }) => {
      const raw = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const opts: EvalSetGateOptions = {
        ...(typeof raw.baselineBatchId === "string" ? { baselineBatchId: raw.baselineBatchId } : {}),
        ...(typeof raw.candidateBatchId === "string" ? { candidateBatchId: raw.candidateBatchId } : {}),
        ...(typeof raw.metric === "string" ? { metric: raw.metric } : {}),
        ...(typeof raw.maxRegressionPp === "number" ? { maxRegressionPp: raw.maxRegressionPp } : {}),
        ...(typeof raw.maxTokenOverheadPct === "number" ? { maxTokenOverheadPct: raw.maxTokenOverheadPct } : {}),
        ...(typeof raw.minLiftPp === "number" ? { minLiftPp: raw.minLiftPp } : {}),
      };
      const outcome = evaluateEvalSetGate(db, params.id, opts);
      if (!outcome.ok) {
        set.status = outcome.status;
        return { error: outcome.error };
      }
      return outcome.data;
    }, { body: t.Optional(t.Unknown()) })
    .get("/batches/:id", ({ params, set }) => {
      const state = runs.getBatch(params.id);
      const results = batchResults(db, params.id);
      if (!state && results.length === 0) {
        set.status = 404;
        return { error: "Batch not found (the server may have restarted; finished results are in each case's history)." };
      }
      return { batch: state ?? null, results };
    })
    .post("/batches/:id/cancel", ({ params, set }) => {
      if (!runs.cancelBatch(params.id)) {
        set.status = 404;
        return { error: "Batch not found" };
      }
      emitResourceChanged("evals", "cancel-batch", params.id);
      return { ok: true };
    });
};
