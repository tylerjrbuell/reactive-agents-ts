/**
 * Rerun and Fork from a finished run: the client and the wording over the server's
 * `POST /api/runs/:id/rerun`, `POST /api/runs/:id/fork` and `GET /api/runs/:id/lineage`
 * (`server/api/run-lineage-routes.ts`).
 *
 * A Rerun repeats the run's task and saved config as a NEW run, changing only what the person
 * set (provider, model, strategy, iteration cap). A Fork restarts a NEW run from the run's
 * checkpoint at an iteration (the framework's `agent.fork`), with the same changes and an
 * optionally edited instruction. Both name their origin; the origin lists its children.
 *
 * Iterations: the framework numbers a checkpoint by its 0-based kernel loop (checkpoint `k` is
 * the state after loop `k`), the run view numbers iterations from 1. `forkAtOf` and
 * `iterationOfCheckpoint` are the one place that offset lives. Pure apart from the fetchers.
 */
import { CORTEX_SERVER_URL } from "$lib/constants.js";
import { shortRunId } from "$lib/run-view.js";

/** The single-variable changes a Rerun or Fork applies (mirrors the server's `RunLineageChanges`). */
export interface RunChanges {
  readonly provider?: string;
  readonly model?: string;
  readonly strategy?: string;
  readonly maxIterations?: number;
  /** Fork only: the instruction was edited. */
  readonly instructionEdited?: true;
}

/** How a run relates to its origin (`RunSummary.lineage`). */
export interface RunLineage {
  readonly kind: "rerun" | "fork";
  readonly of: string;
  /** Fork only: the framework's checkpoint iteration (0-based kernel loop). */
  readonly atIteration?: number;
  readonly changes: RunChanges;
}

/** One run started from an origin. */
export interface RunChild {
  readonly runId: string;
  readonly startedAt: number;
  readonly status: string;
  readonly lineage: RunLineage;
  readonly provider?: string;
  readonly model?: string;
}

/** Whether a run can be forked, and up to which checkpoint (framework 0-based iteration). */
export type ForkPoints =
  | { readonly available: true; readonly latestIteration: number }
  | { readonly available: false; readonly reason: string };

/** What `GET /api/runs/:id/lineage` answers. */
export interface RunLineageInfo {
  readonly lineage?: RunLineage;
  readonly children: readonly RunChild[];
  readonly fork: ForkPoints;
}

/** The values a Rerun or Fork form edits; an empty string is "keep the original". */
export interface RerunDraft {
  readonly provider: string;
  readonly model: string;
  readonly strategy: string;
  readonly maxIterations: string;
  /** Fork only: the instruction, prefilled with the original task. */
  readonly task: string;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The form's starting point: the original run's own values. */
export function draftOfLaunch(launch: Readonly<Record<string, unknown>> | null): RerunDraft {
  const cap = launch?.maxIterations;
  return {
    provider: text(launch?.provider),
    model: text(launch?.model),
    strategy: text(launch?.strategy),
    maxIterations: typeof cap === "number" ? String(cap) : "",
    task: text(launch?.prompt),
  };
}

/** What differs between the original and the form, as the request's changes. A blank or unchanged field is "keep". */
export function changesOfDraft(original: RerunDraft, draft: RerunDraft): RunChanges {
  const cap = draft.maxIterations.trim() === "" ? undefined : Number(draft.maxIterations);
  const differs = (a: string, b: string): boolean => b.trim() !== "" && a.trim() !== b.trim();
  return {
    ...(differs(original.provider, draft.provider) ? { provider: draft.provider.trim() } : {}),
    ...(differs(original.model, draft.model) ? { model: draft.model.trim() } : {}),
    ...(differs(original.strategy, draft.strategy) ? { strategy: draft.strategy.trim() } : {}),
    ...(cap !== undefined && String(cap) !== original.maxIterations.trim() ? { maxIterations: cap } : {}),
  };
}

/** The whole-number cap the form allows, or why not. `undefined` for a blank field (keep). */
export function maxIterationsProblem(raw: string): string | undefined {
  if (raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 200 ? undefined : "Use a whole number from 1 to 200.";
}

/** One row of "what will change": the setting, the original value and the new one. */
export interface ChangeRow {
  readonly label: string;
  readonly from: string;
  readonly to: string;
}

/**
 * The hint under the cap field. A Rerun's cap is the run's total; a Fork gets the forking agent's cap
 * counted past the fork point (framework rule: a fork forked at iteration 4 with a cap of 3 can run 3 more).
 */
export const iterationCapHint = (fork: boolean): string =>
  fork ? "Blank keeps the original cap. A fork may run this many more iterations after the fork point." : "Blank keeps the original cap.";

/** The "what will change versus the original" rows; empty when nothing differs. `fork` words the cap row for a Fork. */
export function changeRows(original: RerunDraft, changes: RunChanges, editedTask = false, fork = false): ChangeRow[] {
  const keep = (v: string): string => (v === "" ? "default" : v);
  return [
    ...(changes.provider !== undefined ? [{ label: "Provider", from: keep(original.provider), to: changes.provider }] : []),
    // A provider change without a model drops the original model: the new provider's default applies.
    ...(changes.model !== undefined
      ? [{ label: "Model", from: keep(original.model), to: changes.model }]
      : changes.provider !== undefined
        ? [{ label: "Model", from: keep(original.model), to: "the new provider's default" }]
        : []),
    ...(changes.strategy !== undefined ? [{ label: "Strategy", from: keep(original.strategy), to: changes.strategy }] : []),
    ...(changes.maxIterations !== undefined ? [{ label: fork ? "Iterations after the fork point" : "Iteration cap", from: keep(original.maxIterations), to: String(changes.maxIterations) }] : []),
    ...(editedTask ? [{ label: "Instruction", from: "original", to: "edited" }] : []),
  ];
}

/** The framework's checkpoint to fork from for run-view iteration `n` (checkpoint `k` is the state after loop `k`). */
export const forkAtOf = (n: number): number => Math.max(0, n - 1);

/** The run-view iteration a checkpoint is the end of. */
export const iterationOfCheckpoint = (checkpoint: number): number => checkpoint + 1;

/** Can the run be forked from run-view iteration `n`? */
export const canForkFrom = (fork: ForkPoints | undefined, n: number): boolean => fork?.available === true && forkAtOf(n) <= fork.latestIteration;

/** The chip words for a run's origin: "Rerun of 1a2b3c4d" / "Forked from 1a2b3c4d at iteration 3". */
export function lineageWords(l: RunLineage): string {
  const { before, after } = lineageParts(l);
  return `${before}${shortRunId(l.of)}${after}`;
}

/** The chip words around the origin's id link: `before` ("Rerun of ") and `after` (" at iteration 3"). */
export function lineageParts(l: RunLineage): { readonly before: string; readonly after: string } {
  if (l.kind === "rerun") return { before: "Rerun of ", after: "" };
  return { before: "Forked from ", after: l.atIteration !== undefined ? ` at iteration ${iterationOfCheckpoint(l.atIteration)}` : "" };
}

/** The changes a run's lineage records, as short words ("model llama3, iteration cap 4"); empty when none. */
export function changesWords(c: RunChanges, fork = false): string {
  return [
    ...(c.provider ? [`provider ${c.provider}`] : []),
    ...(c.model ? [`model ${c.model}`] : []),
    ...(c.strategy ? [`strategy ${c.strategy}`] : []),
    // A fork's cap counts iterations past the fork point, not the run's total.
    ...(c.maxIterations !== undefined ? [fork ? `${c.maxIterations} iterations after the fork point` : `iteration cap ${c.maxIterations}`] : []),
    ...(c.instructionEdited ? ["instruction edited"] : []),
  ].join(", ");
}

/** The heading over an origin's children: "Reruns (2)", "Forks (1)" or "Reruns and forks (3)". */
export function childrenHeading(children: readonly RunChild[]): string {
  const forks = children.filter((c) => c.lineage.kind === "fork").length;
  const reruns = children.length - forks;
  const name = forks === 0 ? "Reruns" : reruns === 0 ? "Forks" : "Reruns and forks";
  return `${name} (${children.length})`;
}

type FetchFn = typeof fetch;

/** The run's lineage, children and fork points; `null` when the server does not answer. */
export async function fetchRunLineage(runId: string, fetchFn: FetchFn = fetch): Promise<RunLineageInfo | null> {
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/lineage`);
    return res.ok ? ((await res.json()) as RunLineageInfo) : null;
  } catch {
    return null;
  }
}

/** The result of starting a Rerun or Fork: the new run's id, or the server's reason in words. */
export type StartResult = { readonly ok: true; readonly runId: string } | { readonly ok: false; readonly error: string };

async function post(path: string, body: unknown, fetchFn: FetchFn): Promise<StartResult> {
  try {
    const res = await fetchFn(`${CORTEX_SERVER_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = (await res.json().catch(() => ({}))) as { runId?: string; error?: string };
    if (res.ok && typeof out.runId === "string") return { ok: true, runId: out.runId };
    return { ok: false, error: out.error ?? `The server answered ${res.status}.` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Start a Rerun of `runId` with `changes`. */
export const startRerun = (runId: string, changes: RunChanges, fetchFn: FetchFn = fetch): Promise<StartResult> =>
  post(`/api/runs/${encodeURIComponent(runId)}/rerun`, changes, fetchFn);

/** Start a Fork of `runId` from the framework checkpoint `at`, with `changes` and an optional edited `task`. */
export const startFork = (runId: string, at: number, changes: RunChanges, task: string | undefined, fetchFn: FetchFn = fetch): Promise<StartResult> =>
  post(`/api/runs/${encodeURIComponent(runId)}/fork`, { at, ...changes, ...(task !== undefined ? { task } : {}) }, fetchFn);
