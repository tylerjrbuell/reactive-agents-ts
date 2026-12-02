/**
 * Rerun and Fork of a desk run, and the lineage a run shows (`services/run-lineage.ts`).
 *
 *  - `POST /api/runs/:runId/rerun`  the origin's task and exact saved config run again as a NEW run,
 *    with optional one-variable changes `{ provider?, model?, strategy?, maxIterations? }`.
 *  - `POST /api/runs/:runId/fork`   a NEW run restarted from the origin's durable checkpoint at
 *    iteration `at` (framework `agent.fork`), with the same changes and an optional edited `task`.
 *  - `GET  /api/runs/:runId/lineage` what this run was started from, the runs started from it, and
 *    whether it can be forked.
 *
 * Both starts take the rails a new run takes: the stored config is re-checked (workspace still
 * exists, Code Action vs approval gate), approvals and the safety hold come from that config, and
 * the runner's own start path applies. The lineage record holds only the origin id, the kind, the
 * iteration and the non-secret changes: never the config, so `{{secret.*}}` stays unresolved.
 */
import { Elysia, t } from "elysia";
import { Effect, Layer, Option } from "effect";
import { getCapabilityManifest } from "@reactive-agents/runtime";
import { CortexStoreService } from "../services/store-service.js";
import { CortexRunnerService, type LaunchParams } from "../services/runner-service.js";
import { checkWorkspaceDir } from "../services/workspace-dir.js";
import { strategyConflictBodyOf } from "../services/strategy-conflict-guard.js";
import { forkPointsOf, resolveForkSource } from "../services/fork-source.js";
import { applyRunChanges, launchOf, parseRunChanges, type KnownChoices, type RunLineage } from "../services/run-lineage.js";
import { listProviders } from "./models.js";
import { errorText } from "../services/loop-stop-resume.js";
import { BUDGET_OVERRIDE_HEADER, blockedAsValue, checkRunStart } from "../services/budget-gate.js";
import type { RunSummary } from "../types.js";

/** The framework's own provider and strategy names (and aliases): a change is validated against them. */
export const knownChoices = (): KnownChoices => ({
  providers: new Set(listProviders().map((p) => p.id)),
  strategies: new Set(getCapabilityManifest().strategies.flatMap((s) => [s.name, ...(s.aliases ?? [])])),
});

export type Failure = { readonly status: number; readonly error: string; readonly body?: Record<string, unknown> };
export const refuse =(status: number, error: string, body?: Record<string, unknown>): Failure => ({ status, error, ...(body ? { body } : {}) });

/** The origin's row and launch snapshot, or why a Rerun / Fork cannot start from it. */
const originOf = (runId: string) =>
  Effect.gen(function* () {
    const store = yield* CortexStoreService;
    const run = yield* store.getRun(runId);
    if (Option.isNone(run)) return refuse(404, "Run not found");
    const launch = launchOf(yield* store.getLaunchParams(runId));
    if (!launch) {
      // 400 (the contract the rerun route has always had): the request names a run that cannot be started again.
      return refuse(400, "This run has no saved config to start from (it was recorded as a trace only).");
    }
    return { run: run.value, launch };
  });

/** The re-checks a new run's config passes before it starts: the workspace still exists, Code Action vs approvals. */
export function startChecks(launch: LaunchParams): Failure | undefined {
  if (launch.workspace) {
    const ws = checkWorkspaceDir(launch.workspace);
    if (!ws.ok) return refuse(400, ws.error);
  }
  const conflict = strategyConflictBodyOf({ ...launch });
  return conflict ? refuse(409, conflict.error, { ...conflict }) : undefined;
}

export const runLineageRouter = (
  storeLayer: Layer.Layer<CortexStoreService>,
  runnerLayer: Layer.Layer<CortexRunnerService>,
  /** Test hook: the home dir the framework's default durable dir resolves under. */
  home?: string,
) => {
  const both = Layer.merge(storeLayer, runnerLayer);
  return new Elysia()
    .post("/:runId/rerun", async ({ params, body, set, headers }) => {
      const checked = parseRunChanges(body, knownChoices());
      if (!checked.ok) {
        set.status = 400;
        return { error: checked.error };
      }
      const override = headers[BUDGET_OVERRIDE_HEADER];
      const program = Effect.gen(function* () {
        const origin = yield* originOf(params.runId);
        if ("status" in origin) return origin;
        const launch = { ...applyRunChanges(origin.launch, checked.changes), ...(override ? { budgetOverrideToken: override } : {}) };
        const refused = startChecks(launch);
        if (refused) return refused;
        const runner = yield* CortexRunnerService;
        const store = yield* CortexStoreService;
        const started = yield* blockedAsValue(runner.start(launch));
        if ("budgetBlocked" in started) return started;
        const lineage: RunLineage = { kind: "rerun", of: params.runId, changes: checked.changes };
        yield* store.setRunLineage(started.runId, lineage);
        return { ...started, lineage };
      });
      try {
        const out = await Effect.runPromise(program.pipe(Effect.provide(both)));
        if ("budgetBlocked" in out) {
          set.status = 402;
          return out.budgetBlocked;
        }
        if ("status" in out) {
          set.status = out.status;
          return { error: out.error, ...out.body };
        }
        return out;
      } catch (e) {
        set.status = 400;
        return { error: errorText(e) };
      }
    }, { body: t.Optional(t.Unknown()) })
    .post("/:runId/fork", async ({ params, body, set, headers }) => {
      const raw: Record<string, unknown> = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const at = raw.at;
      if (typeof at !== "number" || !Number.isInteger(at) || at < 0) {
        set.status = 400;
        return { error: "Fork needs `at`: the iteration to restart from (a whole number, 0 or more)." };
      }
      const checked = parseRunChanges(raw, knownChoices(), { allowTask: true });
      if (!checked.ok) {
        set.status = 400;
        return { error: checked.error };
      }
      const program = Effect.gen(function* () {
        const origin = yield* originOf(params.runId);
        if ("status" in origin) return origin;
        const runner = yield* CortexRunnerService;
        if (!runner.forkRun) return refuse(501, "Fork is not available on this server.");
        if ((yield* runner.getActive()).has(params.runId)) {
          return refuse(409, "This run is still running. Stop it, or wait for it to end, before forking.");
        }
        // An edited instruction is the new run's task, so a Rerun of the fork repeats the fork, not the origin.
        const changed = applyRunChanges(origin.launch, checked.changes);
        const launch: LaunchParams = checked.task !== undefined ? { ...changed, prompt: checked.task } : changed;
        const refused = startChecks(launch);
        if (refused) return refused;
        // A fork spends like a start: a used-up day or month budget refuses it (402), overridable once.
        const block = checkRunStart({ provider: launch.provider ?? "test", ...(launch.model ? { model: launch.model } : {}) }, headers[BUDGET_OVERRIDE_HEADER]);
        if (block) return refuse(402, block.message, { blocked: block });
        // The checkpoint is read from the ORIGIN's store; the config the new run builds with has the changes.
        const found = yield* resolveForkSource(origin.run, origin.launch, at, home).pipe(
          Effect.map((r) => ({ ok: true as const, ...r })),
          Effect.catchAll((e) => Effect.succeed({ ok: false as const, error: e.message })),
        );
        if (!found.ok) return refuse(422, found.error);
        const lineage: RunLineage = { kind: "fork", of: params.runId, atIteration: found.iteration, changes: checked.changes };
        const started = yield* runner.forkRun({ ...found.source, launch }, { at, ...(checked.task !== undefined ? { task: checked.task } : {}), lineage });
        return { ...started, lineage };
      });
      try {
        const out = await Effect.runPromise(program.pipe(Effect.provide(both)));
        if ("status" in out) {
          set.status = out.status;
          return { error: out.error, ...out.body };
        }
        return out;
      } catch (e) {
        set.status = 400;
        return { error: errorText(e) };
      }
    }, { body: t.Unknown() })
    .get("/:runId/lineage", async ({ params, set }) => {
      const program = Effect.gen(function* () {
        const store = yield* CortexStoreService;
        const run = yield* store.getRun(params.runId);
        if (Option.isNone(run)) return undefined;
        const children = yield* store.getRunChildren(params.runId);
        const launch = launchOf(yield* store.getLaunchParams(params.runId));
        const summary: RunSummary = run.value;
        const forkable = launch
          ? yield* forkPointsOf(summary, launch, home)
          : ({ available: false, reason: "This run has no saved config." } as const);
        return { ...(summary.lineage ? { lineage: summary.lineage } : {}), children, fork: forkable };
      });
      try {
        const out = await Effect.runPromise(program.pipe(Effect.provide(storeLayer)));
        if (!out) {
          set.status = 404;
          return { error: "Run not found" };
        }
        return out;
      } catch (e) {
        set.status = 500;
        return { error: String(e) };
      }
    });
};
