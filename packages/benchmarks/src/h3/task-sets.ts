// File: src/h3/task-sets.ts
//
// Which H3 tasks count toward a lift or regression verdict, and which seeds
// and tasks are reserved for gating.
//
// Lift math = the cells `verdict.ts` and the adaptive gate (`gate/adaptive-cli.ts`)
// read. Two kinds of task stay selectable by id but out of it:
//   - LEGACY: a task replaced because it measured the instrument, not the
//     harness (rw-7 asked for `bun test` with no shell on its tool surface).
//     Its history stays readable; its cells never decide a verdict.
//   - PILOT: a candidate task (`pilot-tasks.ts`) until a live pilot puts it in
//     the 20-80% band on cogito:8b and qwen3:14b.
//
// Held-out rule (2026-12-02): a mechanism's activation predicate is DESIGNED on
// dev evidence (recorded corpora and any run with a seed base below
// HELD_OUT_SEED_BASE) and GATED on the held-out set: the gate task list below,
// run with a seed base at or above HELD_OUT_SEED_BASE that no design work read.
// After a gate reads a held-out run, that run is dev evidence for the next
// predicate change: re-gate on a fresh base (8000, then 9000, ...). The adaptive
// gate warns when an arm was not run on held-out seeds.
import { H3_TASKS } from "./tasks.js"
import { H3_PILOT_IDS } from "./pilot-tasks.js"

/** Replaced tasks: selectable by id for history, never in the lift math. */
export const H3_LEGACY: ReadonlyArray<{ readonly id: string; readonly replacedBy: string; readonly reason: string }> = [
  {
    id: "rw-7",
    replacedBy: "rw-7b",
    reason: "its prompt demands `bun test` but its tools had no shell (code-execute runs JS/TS source only): false failures and unverifiable 'tests pass' claims",
  },
]

const LEGACY_IDS: ReadonlySet<string> = new Set(H3_LEGACY.map((l) => l.id))
const PILOT_IDS: ReadonlySet<string> = new Set(H3_PILOT_IDS)

/** True when a task's cells count toward a lift or regression verdict. */
export const inLiftMath = (taskId: string): boolean => !LEGACY_IDS.has(taskId) && !PILOT_IDS.has(taskId)

/** Cells split into the lift-math set and the dropped task ids (sorted, distinct). */
export function liftCells<C extends { readonly taskId: string }>(cells: readonly C[]): { readonly kept: C[]; readonly dropped: string[] } {
  const kept = cells.filter((c) => inLiftMath(c.taskId))
  const dropped = [...new Set(cells.filter((c) => !inLiftMath(c.taskId)).map((c) => c.taskId))].sort()
  return { kept, dropped }
}

/** First seed base reserved for gating; design work reads only runs below it. */
export const HELD_OUT_SEED_BASE = 8000

/** True when a results file's seed base is a held-out (gating) base. Unseeded is never held-out. */
export const isHeldOutSeedBase = (seedBase: number | undefined): boolean =>
  seedBase !== undefined && seedBase >= HELD_OUT_SEED_BASE

/** The gate task list: the frozen suite (rw-7b in place of rw-7). Pilots join only when promoted. */
export const H3_GATE_TASK_IDS: readonly string[] = H3_TASKS.map((t) => t.id)
