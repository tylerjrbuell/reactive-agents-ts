// packages/trace/src/paths.ts
import { resolveReactiveAgentsHome } from "@reactive-agents/core"
import { tmpdir } from "node:os"
import { join } from "node:path"

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Canonical default trace directory: `<resolveReactiveAgentsHome(env)>/traces`.
 *
 * Delegates to `resolveReactiveAgentsHome(env)` at call time so runtime
 * overrides (`REACTIVE_AGENTS_HOME`, `HOME`, `USERPROFILE`) are always honored.
 */
export function defaultTraceDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveReactiveAgentsHome(env), "traces")
}

/**
 * Single canonical trace-directory resolver.
 *
 * Resolution order:
 * 1. `REACTIVE_AGENTS_TRACE_DIR` (trimmed, when non-empty)
 * 2. `join(REACTIVE_AGENTS_HOME, "traces")` (trimmed, when non-empty)
 * 3. `testTraceDir()` under `NODE_ENV=test`
 * 4. `defaultTraceDir(env)` (`HOME` → `USERPROFILE` → `os.homedir()` via `resolveReactiveAgentsHome`)
 */
export function resolveTraceDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicitTraceDir = nonEmptyTrimmed(env.REACTIVE_AGENTS_TRACE_DIR)
  if (explicitTraceDir !== undefined) return explicitTraceDir
  const explicitHome = nonEmptyTrimmed(env.REACTIVE_AGENTS_HOME)
  if (explicitHome !== undefined) return join(resolveReactiveAgentsHome(env), "traces")
  return underTestRunner(env) ? testTraceDir() : defaultTraceDir(env)
}

/** True under `bun test` / vitest-style runners (NODE_ENV=test). */
function underTestRunner(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "test"
}

/**
 * Per-process temp dir used when running under a test runner with no explicit
 * override. Needed because `bunfig.toml` preloads only apply when `bun test`
 * runs from the repo root; turbo runs each package's tests from the package
 * dir, where the root preload never loads. Guarding at the recorder boundary
 * works regardless of cwd.
 */
export function testTraceDir(): string {
  return join(tmpdir(), `ra-test-traces-${process.pid}`)
}

/**
 * Boundary redirect applied by the recorder: a caller that hard-codes the
 * default home dir (e.g. `.withTracing()` with no dir) still honors the env
 * override (and, under a test runner, a per-process temp dir). Explicit
 * non-default dirs are never redirected.
 */
export function effectiveTraceDir(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const unoverriddenEnv: NodeJS.ProcessEnv = { ...env, REACTIVE_AGENTS_HOME: undefined }
  if (
    dir === defaultTraceDir(env) ||
    dir === defaultTraceDir(unoverriddenEnv) ||
    dir === defaultTraceDir({})
  ) {
    return resolveTraceDir(env)
  }
  return dir
}
