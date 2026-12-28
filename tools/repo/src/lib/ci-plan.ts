import { parse } from "yaml"

/**
 * Turn `.github/workflows/ci.yml` into the step list `repo ci` runs locally, so ci.yml stays the
 * single source of what CI checks. Every step is either mapped to a local `run`, or skipped with a
 * stated reason, or rejected: a step this file does not know how to mirror throws, so a new CI step
 * can never be silently left out of the local mirror.
 */

/** One shell step to run in the clone. */
export interface CiStep {
  job: string
  name: string
  run: string
  /** Repo-relative working directory (`working-directory`), if any. */
  cwd?: string
  env: Readonly<Record<string, string>>
}

/** A ci.yml step the mirror does not run, and why. */
export interface CiSkip {
  job: string
  name: string
  reason: string
}

/** A job: its runnable steps and its skipped ones, in ci.yml order. */
export interface CiJob {
  id: string
  /** Base ci.yml job id when expanded from `strategy.matrix`. */
  matrixOf?: string
  name: string
  steps: readonly CiStep[]
  skipped: readonly CiSkip[]
}

/** The mirror plan plus the toolchain versions CI pins. */
export interface CiPlan {
  jobs: readonly CiJob[]
  bunVersion?: string
  nodeVersion?: string
}

/** Actions whose effect the mirror reproduces itself (no step runs for them). */
const HANDLED_ACTIONS: Readonly<Record<string, string>> = {
  "actions/checkout": "fresh local clone of the commit",
  "actions/setup-node": "local node (version compared)",
  "oven-sh/setup-bun": "local bun (version compared)",
  "actions/cache": "local bun install cache",
}

/** Actions that cannot run locally: the step is skipped with this reason and shown in the summary. */
const SKIPPED_ACTIONS: Readonly<Record<string, string>> = {
  "lycheeverse/lychee-action": "network link check (lychee action), CI only",
}

/** `if:` conditions the mirror understands. A local run mirrors a push, so PR-only steps/jobs are skipped. */
const PR_ONLY = /^\$?\{?\{?\s*github\.event_name\s*==\s*'pull_request'\s*\}?\}?$/
const PUSH_GUARD = /^\$\{\{\s*!cancelled\(\)\s*&&\s*\(github\.event_name\s*==\s*'push'\s*\|\|[^)]+\)\s*\}\}$/

/** Job and workflow keys that would change how steps run; the mirror rejects them rather than ignore them. */
const UNSUPPORTED_JOB_KEYS = ["defaults", "env", "services", "container"]

/** Strategy keys the mirror understands; `include`/`exclude` or unknown keys are rejected. */
const ALLOWED_STRATEGY_KEYS = new Set(["matrix", "fail-fast", "max-parallel"])

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)

/** Substitute `${{ matrix.<key> }}` placeholders for keys present in `vars`. */
function substMatrix(text: string, vars: Readonly<Record<string, string>>): string {
  return text.replace(/\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g, (match, key: string) => (key in vars ? (vars[key] ?? match) : match))
}

/** Expand a job's `strategy.matrix` into its Cartesian product of variable maps (or `[{}]` if none). */
function expandMatrix(strategy: unknown, jobId: string): { expanded: boolean; combos: Readonly<Record<string, string>>[] } {
  if (strategy === undefined) return { expanded: false, combos: [{}] }
  if (!isObj(strategy)) throw new Error(`ci.yml job ${jobId}: strategy must be a mapping`)
  for (const k of Object.keys(strategy)) {
    if (!ALLOWED_STRATEGY_KEYS.has(k)) throw new Error(`ci.yml job ${jobId}: strategy.${k} is not mirrored; teach tools/repo/src/lib/ci-plan.ts`)
  }
  if (strategy.matrix === undefined) return { expanded: false, combos: [{}] }
  if (!isObj(strategy.matrix)) throw new Error(`ci.yml job ${jobId}: strategy.matrix must be a mapping`)
  let combos: Record<string, string>[] = [{}]
  for (const [axis, vals] of Object.entries(strategy.matrix)) {
    if (axis === "include" || axis === "exclude") {
      throw new Error(`ci.yml job ${jobId}: strategy.matrix.${axis} is not mirrored; teach tools/repo/src/lib/ci-plan.ts`)
    }
    if (!Array.isArray(vals) || vals.length === 0) {
      throw new Error(`ci.yml job ${jobId}: strategy.matrix.${axis} must be a non-empty list`)
    }
    const next: Record<string, string>[] = []
    for (const c of combos) {
      for (const v of vals) {
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
          throw new Error(`ci.yml job ${jobId}: strategy.matrix.${axis} entries must be primitives`)
        }
        next.push({ ...c, [axis]: String(v) })
      }
    }
    combos = next
  }
  return { expanded: true, combos }
}

function strMap(v: unknown, where: string, vars: Readonly<Record<string, string>>): Record<string, string> {
  if (v === undefined) return {}
  if (!isObj(v)) throw new Error(`${where}: env must be a mapping`)
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v)) {
    const s = substMatrix(String(val), vars)
    if (s.includes("${{")) throw new Error(`${where}: env ${k} uses a GitHub expression the mirror cannot evaluate`)
    out[k] = s
  }
  return out
}

/**
 * Parse ci.yml text into a plan. Throws with the job and step name on anything unmappable:
 * an unknown action, an unknown `if:`, a non-bash `shell:`, a `${{ }}` expression in a run step
 * (other than `matrix.<key>`), or a job/workflow key that changes execution (env, defaults, services).
 */
export function planFromWorkflow(text: string): CiPlan {
  const doc: unknown = parse(text)
  if (!isObj(doc) || !isObj(doc.jobs)) throw new Error("ci.yml: no jobs mapping")
  for (const k of ["env", "defaults"]) if (k in doc) throw new Error(`ci.yml: workflow-level ${k} is not mirrored; teach tools/repo/src/lib/ci-plan.ts`)
  let bunVersion: string | undefined
  let nodeVersion: string | undefined
  const jobs: CiJob[] = []
  for (const [id, raw] of Object.entries(doc.jobs)) {
    if (!isObj(raw) || !Array.isArray(raw.steps)) throw new Error(`ci.yml job ${id}: no steps`)
    for (const k of UNSUPPORTED_JOB_KEYS)
      if (k in raw) throw new Error(`ci.yml job ${id}: job-level ${k} is not mirrored; teach tools/repo/src/lib/ci-plan.ts`)
    const { expanded, combos } = expandMatrix(raw.strategy, id)
    const rawJobName = typeof raw.name === "string" ? raw.name : id
    if (raw.if !== undefined) {
      if (typeof raw.if === "string" && PR_ONLY.test(raw.if.trim())) {
        jobs.push({ id, name: rawJobName, steps: [], skipped: [{ job: id, name: rawJobName, reason: "pull_request only (the mirror runs as a push)" }] })
        continue
      }
      if (typeof raw.if !== "string" || !PUSH_GUARD.test(raw.if.trim())) {
        throw new Error(`ci.yml job ${id}: job-level if (${String(raw.if)}) is not mirrored; teach tools/repo/src/lib/ci-plan.ts`)
      }
    }
    for (const vars of combos) {
      const jobId = expanded ? `${id}[${Object.values(vars).join(",")}]` : id
      const jobName = substMatrix(rawJobName, vars)
      const steps: CiStep[] = []
      const skipped: CiSkip[] = []
      raw.steps.forEach((s: unknown, i: number) => {
        if (!isObj(s)) throw new Error(`ci.yml job ${jobId} step ${i + 1}: not a mapping`)
        const rawName = typeof s.name === "string" ? s.name : typeof s.run === "string" ? s.run.split("\n")[0] ?? "" : String(s.uses ?? `step ${i + 1}`)
        const name = substMatrix(rawName, vars)
        const where = `ci.yml job ${jobId} step "${name}"`
        if (s.if !== undefined) {
          if (typeof s.if === "string" && PR_ONLY.test(s.if.trim())) {
            skipped.push({ job: jobId, name, reason: "pull_request only (the mirror runs as a push)" })
            return
          }
          throw new Error(`${where}: if: ${String(s.if)} is not understood; teach tools/repo/src/lib/ci-plan.ts`)
        }
        if (typeof s.uses === "string") {
          const action = s.uses.split("@")[0] as string
          const w = isObj(s.with) ? s.with : {}
          if (action === "oven-sh/setup-bun" && w["bun-version"] !== undefined) bunVersion = String(w["bun-version"])
          if (action === "actions/setup-node" && w["node-version"] !== undefined) nodeVersion = String(w["node-version"])
          if (action in HANDLED_ACTIONS) return
          const why = SKIPPED_ACTIONS[action]
          if (why !== undefined) {
            skipped.push({ job: jobId, name, reason: why })
            return
          }
          throw new Error(`${where}: action ${action} cannot be mirrored; teach tools/repo/src/lib/ci-plan.ts`)
        }
        if (typeof s.run !== "string") throw new Error(`${where}: neither run nor uses`)
        if (s.shell !== undefined && s.shell !== "bash") throw new Error(`${where}: shell ${String(s.shell)} is not mirrored`)
        const run = substMatrix(s.run, vars)
        if (run.includes("${{")) throw new Error(`${where}: run uses a GitHub expression the mirror cannot evaluate`)
        const cwd = typeof s["working-directory"] === "string" ? s["working-directory"] : undefined
        steps.push({ job: jobId, name, run: run.trimEnd(), ...(cwd !== undefined ? { cwd } : {}), env: strMap(s.env, where, vars) })
      })
      jobs.push({ id: jobId, ...(expanded ? { matrixOf: id } : {}), name: jobName, steps, skipped })
    }
  }
  return { jobs, ...(bunVersion !== undefined ? { bunVersion } : {}), ...(nodeVersion !== undefined ? { nodeVersion } : {}) }
}

/** Identity of a step for de-duplication across jobs that share one clone. */
export const stepKey = (s: CiStep): string => JSON.stringify([s.run, s.cwd ?? "", Object.entries(s.env).sort()])

/** True when the job runs a root package/workspace build (`bun run build` or `bun run build:packages`). */
const buildsRoot = (j: CiJob): boolean => j.steps.some((s) => s.cwd === undefined && /^bun run build(?::packages)?(\s|$)/.test(s.run))

/**
 * Job run order for one shared clone. CI runs each job on a fresh runner; locally they share a
 * checkout, so a job that builds would leave `dist/` behind for a job that does not. Jobs without a
 * root build therefore run first (stable otherwise), so a "works only because something else built
 * it" failure still shows up.
 */
export function orderJobs(jobs: readonly CiJob[]): CiJob[] {
  return [...jobs.filter((j) => !buildsRoot(j)), ...jobs.filter(buildsRoot)]
}
