import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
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

/** Runs one prep step with output to a log; `log` is repo-relative. */
export type PrepRunner = (cmd: string, args: readonly string[], logPrefix: string) => Promise<{ code: number; timedOut: boolean; log: string }>

/** Outcome of `prepWorktree`: lines to print, or the failing step and its log. */
export interface PrepResult {
  ok: boolean
  lines: string[]
  failed?: { step: string; log: string }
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
 */
export async function prepWorktree(root: string, build: boolean, run: PrepRunner): Promise<PrepResult> {
  if (!isLinkedWorktree(root)) return { ok: true, lines: [] }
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
    if (r.code !== 0 || r.timedOut) return { ok: false, lines, failed: { step: `turbo ${BUILD_ARGS.join(" ")}`, log: r.log } }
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
export function prepPrefixFor(command: string, cwd: string | undefined): string | undefined {
  if (cwd === undefined || /worktree-prep|\brepo\s+(?:test|verify|check|ci)\b|tools\/repo\/src\/cli\.ts/.test(command)) return undefined
  if (!NEEDS_INSTALL.test(command)) return undefined
  const cd = /^\s*cd\s+(\/\S+)\s*(?:;|&&)/.exec(command)
  const wt = worktreeRootOf(cd?.[1] ?? cwd)
  if (wt === undefined || installFresh(wt)) return undefined
  return `bun ${JSON.stringify(join(wt, "tools", "repo", "src", "cli.ts"))} worktree-prep && ${command}`
}
