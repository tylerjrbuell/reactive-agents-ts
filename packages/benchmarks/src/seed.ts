// File: src/seed.ts
/**
 * Seeded paired runs for A/B bench measurement (`--seed <base>`).
 *
 * Repeat `i` of a (tier, task, arm) cell runs with decoding seed `base + i`, so
 * arm A run i and arm B run i share one seed and follow the same decoding path
 * until a mechanism changes the request. A single fixed seed for every repeat
 * would make the k repeats identical, which is why the seed varies by repeat
 * index and never by arm.
 *
 * The seed reaches the provider through `LLM_DEFAULT_SEED` (llm-provider
 * `LLMConfig.defaultSeed`, read when the LLM layer is built). The bench builds
 * one agent (and so one LLM layer) per run, so the env var is scoped to that
 * run's dispatch and restored after it. The builder has no seed option yet
 * (runtime `createRuntime` does not forward `modelParams.seed`).
 *
 * `RA_BENCH_SEED` is set alongside it: the runtime copies `RA_*` vars into the
 * `run-started` trace event's `config.env`, so each trace names the seed its
 * run asked for. The bench sets both, so a trace that shows `RA_BENCH_SEED`
 * ran with `LLM_DEFAULT_SEED` at the same value.
 *
 * Seeding pins the decoding seed only. Two other inputs differ between runs
 * unless pinned:
 * - the per-run work dir, which fixture tasks put in the task text: under a
 *   seed it is `<cwd>/.bench-run-seed<seed>-<task>` (see {@link seededWorkDir}),
 *   so both arms see the same path when they run from the same cwd;
 * - the `Date:` line of the system prompt (reasoning
 *   `context/context-engine.ts` `buildEnvironmentContext`, `new Date()`), which
 *   the bench cannot pin. Each seeded run records the local date it started on
 *   (`promptDate`) so a pair that straddles midnight can be detected.
 */
import { mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"

/** Env var llm-provider reads for the run-level decoding seed. */
export const LLM_SEED_ENV = "LLM_DEFAULT_SEED"
/** `RA_*` echo of the seed so it lands in the trace's `run-started.config.env`. */
export const RA_SEED_ENV = "RA_BENCH_SEED"

/** Largest accepted seed (Ollama and OpenAI take a signed 32-bit int). */
export const MAX_SEED = 2_147_483_647

/** Result of parsing a `--seed` value. */
export type SeedArg =
  | { readonly ok: true; readonly seed: number | undefined }
  | { readonly ok: false; readonly error: string }

/**
 * Parse a `--seed <base>` CLI value. Absent → `{ ok: true, seed: undefined }`
 * (unseeded, unchanged behavior). Accepts a non-negative integer that leaves
 * room for `repeats` more seeds below {@link MAX_SEED}.
 */
export function parseSeedArg(raw: string | undefined, repeats = 0): SeedArg {
  if (raw === undefined) return { ok: true, seed: undefined }
  const n = Number(raw)
  if (raw.trim() === "" || !Number.isInteger(n) || n < 0 || n + Math.max(0, repeats - 1) > MAX_SEED) {
    return { ok: false, error: `--seed: expected an integer in 0..${MAX_SEED - Math.max(0, repeats - 1)}, got "${raw}"` }
  }
  return { ok: true, seed: n }
}

/** Seed for repeat `runIndex` of a cell: `base + runIndex`; no base → unseeded. */
export const seedForRun = (base: number | undefined, runIndex: number): number | undefined =>
  base === undefined ? undefined : base + runIndex

/**
 * Run `fn` with the decoding seed set for its duration (`LLM_DEFAULT_SEED`,
 * plus the `RA_BENCH_SEED` trace echo); restore both after, on success or
 * failure. `seed === undefined` runs `fn` untouched.
 *
 * Process-global env: callers must not run two seeded dispatches at once in
 * one process (runSession dispatches cells one at a time).
 */
export async function withRunSeed<T>(seed: number | undefined, fn: () => Promise<T>): Promise<T> {
  if (seed === undefined) return fn()
  const prev = { llm: process.env[LLM_SEED_ENV], ra: process.env[RA_SEED_ENV] }
  process.env[LLM_SEED_ENV] = String(seed)
  process.env[RA_SEED_ENV] = String(seed)
  try {
    return await fn()
  } finally {
    if (prev.llm === undefined) delete process.env[LLM_SEED_ENV]
    else process.env[LLM_SEED_ENV] = prev.llm
    if (prev.ra === undefined) delete process.env[RA_SEED_ENV]
    else process.env[RA_SEED_ENV] = prev.ra
  }
}

/**
 * The decoding seed in effect, read the way llm-provider reads it
 * (`LLM_DEFAULT_SEED`, integers only). For arms that call a model without the
 * framework's LLM layer (the plain-loop baseline), so they get the same seed.
 */
export function envSeed(env: Readonly<Record<string, string | undefined>> = process.env): number | undefined {
  const raw = env[LLM_SEED_ENV]
  if (raw === undefined || raw.trim() === "") return undefined
  const n = Number(raw)
  return Number.isInteger(n) ? n : undefined
}

/** Deterministic work-dir path for a seeded run: no pid, no random suffix. */
export const seededWorkDirPath = (baseDir: string, seed: number, taskId: string): string =>
  join(baseDir, `.bench-run-seed${seed}-${taskId.replace(/[^\w.-]/g, "_")}`)

/**
 * Create the seeded run's work dir, fresh. A dir left at this path is a
 * leftover from a killed run with the same seed and task (cells run one at a
 * time per host: the contention preflight refuses a second bench client), so
 * it is removed first. The name starts `.bench-run-`, so the stale-dir sweep
 * covers it too.
 */
export function seededWorkDir(baseDir: string, seed: number, taskId: string): string {
  const dir = seededWorkDirPath(baseDir, seed, taskId)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Local calendar date (`YYYY-MM-DD`), the day the system prompt's `Date:` line renders. */
export function localDateOf(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
