import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

/**
 * Linked-worktree preparation (`repo worktree-prep`).
 *
 * A linked worktree under `.claude/worktrees/<x>` starts with no `node_modules`. Module resolution then
 * walks up into the MAIN checkout's `node_modules`, so a worktree silently type-checks and tests against
 * the main checkout's hoisted versions and its `packages/<x>/dist`. Seen 2026-12-02: the root hoists
 * `@opentelemetry/sdk-trace-base@1.30.1` while observability pins `^2.6.0` in its own nested
 * `node_modules`, which the worktree cannot see, so `otlp-exporter.ts` fails with
 * "OTLPTraceExporter is not assignable to SpanExporter"; tests that import `dist` fail with
 * "Cannot find module". The fix is the worktree's own lockfile-exact install, plus a build of every
 * package so each `dist` exists, as in the main checkout. The main checkout is never touched.
 */

/** Stamp written into `node_modules` after a successful install: the `bun.lock` hash it matches. */
export const PREP_STAMP = ".repo-worktree-prep"

/** True when `root` is a linked git worktree (its `.git` is a file pointing at the main repo), never the main checkout. */
export function isLinkedWorktree(root: string): boolean {
  try {
    return statSync(join(root, ".git")).isFile()
  } catch {
    return false
  }
}

/** Nearest ancestor of `dir` (inclusive) that is a linked worktree root, or undefined. */
export function worktreeRootOf(dir: string): string | undefined {
  let cur = dir
  for (;;) {
    if (existsSync(join(cur, ".git"))) return isLinkedWorktree(cur) ? cur : undefined
    const up = dirname(cur)
    if (up === cur) return undefined
    cur = up
  }
}

function lockHash(root: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(join(root, "bun.lock"))).digest("hex")
  } catch {
    return undefined
  }
}

/** True when the worktree's `node_modules` was installed from the current `bun.lock` by `worktree-prep`. */
export function installFresh(root: string): boolean {
  const want = lockHash(root)
  if (want === undefined) return true // no lockfile (fixture root): nothing to install
  try {
    return readFileSync(join(root, "node_modules", PREP_STAMP), "utf8").trim() === want
  } catch {
    return false
  }
}

/** Environment switch: `REPO_WORKTREE_PREP=off` skips the install and the build (session-wide, or as a one-command prefix). */
export const PREP_ENV = "REPO_WORKTREE_PREP"

/**
 * Marker file that switches prep off for one worktree (repo-relative). A parent that cannot set a
 * subagent's environment has the warden create it with the Write tool as its first action (Write does
 * not pass the Bash hook, so no prep runs first). It lives under `.repo-logs/`, which is gitignored,
 * so it never shows in `git status` or in the diff the parent applies.
 */
export const NO_PREP_MARKER = ".repo-logs/no-prep"

/** Where the last failed prep build is recorded (repo-relative), keyed by the tree state it failed on. */
export const PREP_FAILURE_FILE = ".repo-logs/worktree-prep-failed.json"

type Env = Readonly<Record<string, string | undefined>>

/** The switch that turns prep off for `root` (`REPO_WORKTREE_PREP=off` or the marker path), or undefined when prep is on. */
export function prepOff(root: string, env: Env): string | undefined {
  if (env[PREP_ENV] === "off") return `${PREP_ENV}=off`
  return existsSync(join(root, NO_PREP_MARKER)) ? NO_PREP_MARKER : undefined
}

/** What prep would have provided and the worktree lacks: its own install, and (with `build`) each package's `dist`. Empty when nothing is missing. */
export function prepGaps(root: string, build: boolean): string[] {
  const gaps: string[] = []
  if (!installFresh(root)) gaps.push("no node_modules of its own from bun.lock")
  if (!build) return gaps
  const unbuilt: string[] = []
  let names: string[] = []
  try {
    names = readdirSync(join(root, "packages")).sort()
  } catch {
    // no packages dir (fixture root)
  }
  for (const name of names) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8")) as { scripts?: Record<string, string> }
      if (pkg.scripts?.build !== undefined && !existsSync(join(root, "packages", name, "dist"))) unbuilt.push(name)
    } catch {
      // not a package
    }
  }
  if (unbuilt.length > 0) gaps.push(`no dist in ${unbuilt.length} package(s): ${unbuilt.slice(0, 5).join(", ")}${unbuilt.length > 5 ? ", …" : ""}`)
  return gaps
}

/** Runs one prep step with output to a log; `log` is repo-relative. */
export type PrepRunner = (cmd: string, args: readonly string[], logPrefix: string) => Promise<{ code: number; timedOut: boolean; log: string }>

/** A failed prep step: its log, and for a build the failing packages and first error lines. `cached` = not re-run, read from the record. */
export interface PrepFailure {
  step: string
  log: string
  packages?: string[]
  errors?: string[]
  cached?: boolean
}

/** Outcome of `prepWorktree`: lines to print, the failing step, or (prep off and the worktree unprepared) the switch and what is missing. */
export interface PrepResult {
  ok: boolean
  lines: string[]
  failed?: PrepFailure
  off?: { by: string; gaps: string[] }
}

/** Knobs for `prepWorktree`; the defaults are the real environment and git. */
export interface PrepOptions {
  env?: Env
  /** Identity of the tree state a build depends on; undefined disables the failure record. */
  treeKey?: (root: string) => string | undefined
  /** Ignore a recorded build failure and build again (`repo worktree-prep` itself). */
  force?: boolean
}

/** Paths whose content decides a packages build. */
const BUILD_INPUTS = ["packages", "bun.lock", "package.json", "turbo.json"] as const

/**
 * HEAD plus the uncommitted state of the build inputs, hashed. A recorded build failure is replayed only
 * while this is unchanged, so any edit under `packages/` (or a new commit) builds again.
 */
export function gitTreeKey(root: string): string | undefined {
  const git = (args: readonly string[]): string | undefined => {
    const r = spawnSync("git", [...args], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    return r.status === 0 ? r.stdout : undefined
  }
  const head = git(["rev-parse", "HEAD"])
  const status = git(["status", "--porcelain", "--", ...BUILD_INPUTS])
  const diff = git(["diff", "HEAD", "--", ...BUILD_INPUTS])
  if (head === undefined || status === undefined || diff === undefined) return undefined
  return createHash("sha256").update(head).update(status).update(diff).digest("hex")
}

/** Error lines shown from a failed build before the log path. */
const BUILD_ERROR_LINES = 3

/** The failing packages and first error lines of a turbo build log (`<pkg>#build` failures, `<pkg>:build:` output). */
export function buildFailureDetail(log: string): { packages: string[]; errors: string[] } {
  const packages = new Set<string>()
  for (const m of log.matchAll(/(\S+)#build\b/g)) packages.add(m[1] as string)
  const errors: string[] = []
  for (const line of log.split("\n")) {
    const m = /^\s*(\S+):build:\s*(.*\berror\b.*)$/i.exec(line)
    if (m === null) continue
    if (packages.size === 0 || packages.has(m[1] as string)) {
      if (errors.length < BUILD_ERROR_LINES) errors.push(`${m[1]}: ${(m[2] as string).trim().slice(0, 200)}`)
    }
  }
  if (packages.size === 0) for (const e of errors) packages.add(e.slice(0, e.indexOf(": ")))
  return { packages: [...packages], errors }
}

function recordedFailure(root: string, key: string): PrepFailure | undefined {
  try {
    const doc = JSON.parse(readFileSync(join(root, PREP_FAILURE_FILE), "utf8")) as { key?: string; failed?: PrepFailure }
    return doc.key === key && doc.failed !== undefined ? { ...doc.failed, cached: true } : undefined
  } catch {
    return undefined
  }
}

/**
 * The turbo argv that builds every `packages/*` dist, as the main checkout has them. All packages, not the
 * one under test: tests import across packages (`tools/repo` tests load cortex, which loads `ui-core`).
 * Measured 2026-12-02: 44 s cold, 0.35 s cached.
 */
export const BUILD_ARGS: readonly string[] = ["run", "build", "--concurrency=3", "--output-logs=errors-only", "--filter=./packages/*"]

/**
 * Make a linked worktree self-contained: `bun install --frozen-lockfile` when the stamp does not match
 * `bun.lock`, then (with `build`) a turbo build of every package (cached after the first run).
 * No-op outside a linked worktree, so the main checkout's `node_modules` and `dist` are never touched.
 *
 * Prep off (`prepOff`): nothing is installed or built. A worktree that already has what prep provides
 * continues with one line; one that does not gets `off` (callers refuse the run: it would resolve
 * modules from the main checkout).
 *
 * A failed build is recorded with its tree state (`gitTreeKey`); while that state is unchanged the
 * failure is returned from the record instead of building again. Timeouts are not recorded.
 */
export async function prepWorktree(root: string, build: boolean, run: PrepRunner, opts: PrepOptions = {}): Promise<PrepResult> {
  if (!isLinkedWorktree(root)) return { ok: true, lines: [] }
  const by = prepOff(root, opts.env ?? process.env)
  if (by !== undefined) {
    const gaps = prepGaps(root, build)
    const line = `worktree-prep: off (${by}): no install, no build; packages/* dist is not rebuilt after your edits`
    return gaps.length === 0 ? { ok: true, lines: [line] } : { ok: false, lines: [], off: { by, gaps } }
  }
  const key = build ? (opts.treeKey ?? gitTreeKey)(root) : undefined
  if (key !== undefined && opts.force !== true) {
    const failed = recordedFailure(root, key)
    if (failed !== undefined) return { ok: false, lines: [], failed }
  }
  const lines: string[] = []
  if (!installFresh(root)) {
    const t0 = Date.now()
    const step = "bun install --frozen-lockfile"
    const r = await run("bun", ["install", "--frozen-lockfile"], "worktree-install")
    if (r.code !== 0 || r.timedOut) return { ok: false, lines, failed: { step, log: r.log } }
    const hash = lockHash(root)
    if (hash !== undefined) {
      mkdirSync(join(root, "node_modules"), { recursive: true })
      writeFileSync(join(root, "node_modules", PREP_STAMP), `${hash}\n`)
    }
    lines.push(`worktree-prep: ${step} (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
  }
  if (build) {
    const t0 = Date.now()
    const turbo = join(root, "node_modules", ".bin", "turbo")
    const r = await run(existsSync(turbo) ? turbo : "turbo", BUILD_ARGS, "worktree-build")
    if (r.code !== 0 || r.timedOut) {
      const failed: PrepFailure = { step: `turbo ${BUILD_ARGS.join(" ")}`, log: r.log }
      try {
        const detail = buildFailureDetail(readFileSync(join(root, r.log), "utf8"))
        if (detail.packages.length > 0) failed.packages = detail.packages
        if (detail.errors.length > 0) failed.errors = detail.errors
      } catch {
        // no readable log: the step and log path still report the failure
      }
      if (key !== undefined && !r.timedOut) {
        try {
          mkdirSync(dirname(join(root, PREP_FAILURE_FILE)), { recursive: true })
          writeFileSync(join(root, PREP_FAILURE_FILE), `${JSON.stringify({ key, failed })}\n`)
        } catch {
          // an unwritable record only costs a rebuild next time
        }
      }
      return { ok: false, lines, failed }
    }
    rmSync(join(root, PREP_FAILURE_FILE), { force: true })
    const s = (Date.now() - t0) / 1000
    if (s >= 2) lines.push(`worktree-prep: built packages/* dist (${s.toFixed(1)}s)`)
  }
  return { ok: true, lines }
}

/** Commands that resolve workspace modules (and so need the worktree's own install) when run raw. */
const NEEDS_INSTALL = /(?:^|[\s;&|(])(?:bunx\s+turbo|turbo|bunx\s+tsc|tsc|bun\s+test|bun\s+run\s+(?:build|typecheck|test)\b|bun\s+run\s+--cwd\s+\S+\s+(?:build|typecheck|test)\b)/

/**
 * Hook rewrite for a raw build/typecheck/test command whose cwd is a linked worktree not yet installed:
 * prefix `bun <worktree>/tools/repo/src/cli.ts worktree-prep && `. `bun run repo …` self-prepares, so it is left alone.
 * Undefined when no rewrite applies.
 */
export function prepPrefixFor(command: string, cwd: string | undefined, env: Env = {}): string | undefined {
  const wt = uninstalledWorktreeFor(command, cwd)
  if (wt === undefined || prepOff(wt, env) !== undefined) return undefined
  return `bun ${JSON.stringify(join(wt, "tools", "repo", "src", "cli.ts"))} worktree-prep && ${command}`
}

/**
 * Hook advice for the same call when prep is off: the command runs as written (no install, no build) and
 * the agent is told what that means. Undefined when prep is on or the call needs no install.
 */
export function prepOffNote(command: string, cwd: string | undefined, env: Env = {}): string | undefined {
  const wt = uninstalledWorktreeFor(command, cwd)
  const by = wt === undefined ? undefined : prepOff(wt, env)
  if (by === undefined) return undefined
  return (
    `[repo hook] worktree-prep is off (${by}): ran as written, no install, no build. This worktree has no node_modules of its own, ` +
    "so modules resolve from the main checkout (wrong hoisted versions, its dist); do not trust a build, typecheck or test result from it."
  )
}

/** Quoted text is an argument, not a command (`grep "repo\|turbo" .gitignore` ran a 79 s prep on 2026-12-03). */
const QUOTED_ARG = /"(?:[^"\\]|\\.)*"|'[^']*'/g

/** The linked worktree a raw build/typecheck/test command would run in without its own install, or undefined. */
function uninstalledWorktreeFor(command: string, cwd: string | undefined): string | undefined {
  if (cwd === undefined || /worktree-prep|\brepo\s+(?:test|verify|check|ci)\b|tools\/repo\/src\/cli\.ts/.test(command)) return undefined
  if (!NEEDS_INSTALL.test(command.replace(QUOTED_ARG, '""'))) return undefined
  const cd = /^\s*cd\s+(\/\S+)\s*(?:;|&&)/.exec(command)
  const wt = worktreeRootOf(cd?.[1] ?? cwd)
  return wt === undefined || installFresh(wt) ? undefined : wt
}
