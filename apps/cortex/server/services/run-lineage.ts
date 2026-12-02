/**
 * Run lineage: how a Cortex run relates to the run it was started from.
 *
 * Two kinds, both a NEW run beside an untouched origin:
 *  - `rerun`: the origin's task and exact saved launch config run again, with optional
 *    one-variable changes (`provider`, `model`, `strategy`, `maxIterations`).
 *  - `fork`: the framework's `agent.fork(durableRunId, { at })` restarts from the origin's
 *    checkpoint at an iteration (`atIteration`), a counterfactual restart: every model call
 *    after the fork point is live. Changes may also edit the instruction.
 *
 * The record kept on the run row (`cortex_runs.lineage_of` + `lineage_json`) holds only the
 * origin id, the kind, the iteration and the NON-secret changes listed above. It never holds
 * the launch config (that is `launch_params_json`, where `{{secret.*}}` stays unresolved), so
 * lineage can be shown and exported freely. Pure helpers only; the routes own I/O.
 */
import type { RunRecord } from "@reactive-agents/runtime";
import type { LaunchParams } from "./runner-service.js";

/** The single-variable changes a Rerun or Fork may apply to the origin's config. */
export interface RunLineageChanges {
  readonly provider?: string;
  readonly model?: string;
  readonly strategy?: string;
  readonly maxIterations?: number;
  /** Fork only: the instruction was edited (the edited text is the run's prompt, not stored here). */
  readonly instructionEdited?: true;
}

/** How a run relates to its origin (`RunSummary.lineage`). */
export interface RunLineage {
  readonly kind: "rerun" | "fork";
  /** The origin's Cortex run id. */
  readonly of: string;
  /** Fork only: the checkpoint iteration the fork restarted from. */
  readonly atIteration?: number;
  readonly changes: RunLineageChanges;
}

/** One run started from an origin (`GET /api/runs/:id/lineage`). */
export interface RunChild {
  readonly runId: string;
  readonly startedAt: number;
  readonly status: string;
  readonly lineage: RunLineage;
  readonly provider?: string;
  readonly model?: string;
}

/** What the route validates a change set against (the framework's own lists). */
export interface KnownChoices {
  readonly providers: ReadonlySet<string>;
  readonly strategies: ReadonlySet<string>;
}

/** Upper bound for a Rerun's iteration cap: a typo, not a plan. */
export const MAX_RERUN_ITERATIONS = 200;

export type ChangesCheck =
  | { readonly ok: true; readonly changes: RunLineageChanges; readonly task?: string }
  | { readonly ok: false; readonly error: string };

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/**
 * Validate the body of a Rerun or Fork: only `provider`, `model`, `strategy` and
 * `maxIterations` (plus `task` on a fork) are accepted; anything else is refused by name, so
 * a field can never be silently ignored. Blank values mean "keep the origin's". Pure.
 */
export function parseRunChanges(body: unknown, known: KnownChoices, opts: { readonly allowTask?: boolean } = {}): ChangesCheck {
  const raw = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const allowed = new Set(["provider", "model", "strategy", "maxIterations", ...(opts.allowTask ? ["task", "at"] : [])]);
  const stray = Object.keys(raw).filter((k) => !allowed.has(k) && raw[k] !== undefined);
  if (stray.length > 0) return { ok: false, error: `Unsupported change: ${stray.join(", ")}. A rerun changes provider, model, strategy or maxIterations.` };
  const provider = nonEmpty(raw.provider) ? raw.provider.trim() : undefined;
  if (provider !== undefined && !known.providers.has(provider)) return { ok: false, error: `Unknown provider "${provider}"` };
  const strategy = nonEmpty(raw.strategy) ? raw.strategy.trim() : undefined;
  if (strategy !== undefined && !known.strategies.has(strategy)) return { ok: false, error: `Unknown strategy "${strategy}"` };
  const model = nonEmpty(raw.model) ? raw.model.trim() : undefined;
  if (model !== undefined && (model.length > 200 || /[\u0000-\u001f]/.test(model))) return { ok: false, error: "Model name is not valid" };
  let maxIterations: number | undefined;
  if (raw.maxIterations !== undefined && raw.maxIterations !== null && raw.maxIterations !== "") {
    const n = raw.maxIterations;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_RERUN_ITERATIONS) {
      return { ok: false, error: `maxIterations must be a whole number from 1 to ${MAX_RERUN_ITERATIONS}` };
    }
    maxIterations = n;
  }
  const task = opts.allowTask && nonEmpty(raw.task) ? raw.task : undefined;
  return {
    ok: true,
    changes: {
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(strategy !== undefined ? { strategy } : {}),
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      ...(task !== undefined ? { instructionEdited: true as const } : {}),
    },
    ...(task !== undefined ? { task } : {}),
  };
}

/**
 * The origin's launch config with the changes laid over it. Changing the provider without a
 * model drops the origin's model (it belongs to the old provider); the new provider's default
 * applies. Pure; the origin object is not modified.
 */
export function applyRunChanges(origin: LaunchParams, changes: RunLineageChanges): LaunchParams {
  const { model: _dropped, ...withoutModel } = origin;
  const providerChanged = changes.provider !== undefined && changes.provider !== origin.provider;
  const base: LaunchParams = providerChanged && changes.model === undefined ? withoutModel : origin;
  return {
    ...base,
    ...(changes.provider !== undefined ? { provider: changes.provider } : {}),
    ...(changes.model !== undefined ? { model: changes.model } : {}),
    ...(changes.strategy !== undefined ? { strategy: changes.strategy } : {}),
    ...(changes.maxIterations !== undefined ? { maxIterations: changes.maxIterations } : {}),
  };
}

/** A stored launch snapshot as {@link LaunchParams}, or `undefined` when it has no prompt (nothing to rerun). Pure. */
export const launchOf = (snapshot: unknown): LaunchParams | undefined =>
  snapshot !== null && typeof snapshot === "object" && typeof (snapshot as { prompt?: unknown }).prompt === "string"
    ? (snapshot as LaunchParams)
    : undefined;

/** The stored form of a lineage (`cortex_runs.lineage_json`). */
export const lineageJsonOf = (l: RunLineage): string =>
  JSON.stringify({ kind: l.kind, ...(l.atIteration !== undefined ? { atIteration: l.atIteration } : {}), changes: l.changes });

/** Read a stored lineage back; `undefined` for a null column or a malformed blob. Pure. */
export function parseLineage(of: string | null, json: string | null): RunLineage | undefined {
  if (!of || !json) return undefined;
  try {
    const v: unknown = JSON.parse(json);
    if (v === null || typeof v !== "object") return undefined;
    const o = v as Record<string, unknown>;
    if (o.kind !== "rerun" && o.kind !== "fork") return undefined;
    const c = o.changes !== null && typeof o.changes === "object" ? (o.changes as Record<string, unknown>) : {};
    const changes: RunLineageChanges = {
      ...(typeof c.provider === "string" ? { provider: c.provider } : {}),
      ...(typeof c.model === "string" ? { model: c.model } : {}),
      ...(typeof c.strategy === "string" ? { strategy: c.strategy } : {}),
      ...(typeof c.maxIterations === "number" ? { maxIterations: c.maxIterations } : {}),
      ...(c.instructionEdited === true ? { instructionEdited: true as const } : {}),
    };
    return { kind: o.kind, of, ...(typeof o.atIteration === "number" ? { atIteration: o.atIteration } : {}), changes };
  } catch {
    return undefined;
  }
}

/**
 * The durable record a Cortex run's checkpoints live under, among its agent's durable records.
 * A run that is itself a fork or continuation IS its durable record (the framework's task id
 * equals the durable id). An ordinary run's record is the root (no `forkedFrom`/`continuedFrom`)
 * whose task is the run's prompt and whose last update is nearest the run's end. Pure.
 */
export function pickForkSource(
  records: readonly RunRecord[],
  run: { readonly runId: string; readonly prompt: string; readonly endedAt: number },
): RunRecord | undefined {
  const own = records.find((r) => r.runId === run.runId);
  if (own) return own;
  const roots = records.filter((r) => r.forkedFrom === undefined && r.continuedFrom === undefined);
  const sameTask = roots.filter((r) => r.task === run.prompt);
  const pool = sameTask.length > 0 ? sameTask : roots;
  return [...pool].sort((a, b) => Math.abs(a.updatedAt - run.endedAt) - Math.abs(b.updatedAt - run.endedAt))[0];
}
