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

/** Options for {@link rotateHeldOutSplit}. */
export interface HeldOutRotationOptions {
  /** Rotation seed. When omitted, the pool is returned unrotated with an empty held-out set. */
  readonly seed?: number
  /** Exact number of items to place in `heldOut` (clamped to `[0, pool.length]`). */
  readonly heldOutCount?: number
  /** Fraction of the pool to place in `heldOut` when `heldOutCount` is omitted (default 0.2). */
  readonly heldOutFraction?: number
}

/** Disjoint dev / held-out partition returned by {@link rotateHeldOutSplit}. */
export interface HeldOutSplit<T> {
  readonly seed: number | undefined
  readonly dev: readonly T[]
  readonly heldOut: readonly T[]
}

/** Mulberry32 deterministic 32-bit PRNG returning values in `[0, 1)`. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Pure, deterministic held-out seed rotation over a task pool.
 *
 * - Does not mutate `pool` or any frozen default constant.
 * - When `options.seed` is `undefined`, returns `{ seed: undefined, dev: [...pool], heldOut: [] }`
 *   so existing frozen default behavior is untouched.
 * - With a seed, performs a Fisher-Yates shuffle driven by a deterministic PRNG
 *   and splits into disjoint `heldOut` and `dev` arrays covering every element once.
 */
export function rotateHeldOutSplit<T>(
  pool: readonly T[],
  options: HeldOutRotationOptions = {},
): HeldOutSplit<T> {
  if (options.seed === undefined) {
    return { seed: undefined, dev: [...pool], heldOut: [] }
  }
  const rawCount =
    options.heldOutCount !== undefined
      ? options.heldOutCount
      : Math.round(pool.length * (options.heldOutFraction ?? 0.2))
  const count = Math.min(pool.length, Math.max(0, Math.floor(rawCount)))
  const shuffled = [...pool]
  const nextRand = mulberry32(options.seed)
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1))
    const tmp = shuffled[i]!
    shuffled[i] = shuffled[j]!
    shuffled[j] = tmp
  }
  return {
    seed: options.seed,
    heldOut: shuffled.slice(0, count),
    dev: shuffled.slice(count),
  }
}
