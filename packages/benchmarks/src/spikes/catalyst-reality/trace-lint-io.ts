// File: src/spikes/catalyst-reality/trace-lint-io.ts
//
// Disk side of the trace lint: read a trace directory as run trees, lint it, account for
// files leaked into the REAL trace dir, and isolate a run's home + trace dir in a temp dir.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defaultTraceDir, parseTrace, type RunStartedEvent, type TraceEvent } from "@reactive-agents/trace"
import { lintEvents, type LintOptions, type LintViolation } from "./trace-lint.js"

/** Every `*.jsonl` under `dir` (one level of nesting allowed), as `{file, events}`. */
export function readTraceFiles(dir: string): Array<{ readonly file: string; readonly events: ReadonlyArray<TraceEvent> }> {
  if (!existsSync(dir)) return []
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".jsonl")).sort()
  return files.map((f) => ({ file: join(dir, f), events: parseTrace(readFileSync(join(dir, f), "utf8")).events }))
}

/**
 * Group events into run trees. Only a run's `run-started` / `run-completed` rows carry `rootRunId`;
 * its other rows (tool calls, guards, exchanges) leave it unset, so the root is resolved once per run
 * id from those rows and applied to every row of that run. A run with no root row is its own root.
 */
export function runTrees(dir: string): Map<string, TraceEvent[]> {
  const trees = new Map<string, TraceEvent[]>()
  const files = readTraceFiles(dir)
  const rootOf = new Map<string, string>()
  for (const { events } of files) for (const e of events) if (e.rootRunId !== undefined) rootOf.set(e.runId, e.rootRunId)
  for (const { events } of files) {
    for (const e of events) {
      const root = rootOf.get(e.runId) ?? e.runId
      trees.set(root, [...(trees.get(root) ?? []), e])
    }
  }
  for (const [k, v] of trees) trees.set(k, [...v].sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq))
  return trees
}

/** Lint every run tree in `dir`. `optsFor` picks per-tree options (a scenario's expectations). */
export function lintDir(dir: string, optsFor: (rootRunId: string) => LintOptions = () => ({})): LintViolation[] {
  return [...runTrees(dir)].flatMap(([root, events]) => lintEvents(events, optsFor(root)))
}

/** File names (relative) currently in `dir`; empty set when it does not exist. */
export function snapshotTraceDir(dir: string): ReadonlySet<string> {
  return new Set(existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".jsonl")) : [])
}

/** Every root and child run id the given trace dirs recorded. */
export function runIdsOf(dirs: ReadonlyArray<string>): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const d of dirs) for (const f of readTraceFiles(d)) for (const e of f.events) { ids.add(e.runId); if (e.rootRunId !== undefined) ids.add(e.rootRunId) }
  return ids
}

export interface SuiteIdentity {
  /** Root and child run ids the suite's own (isolated) trace dir recorded. */
  readonly runIds: ReadonlySet<string>
  /** Prompt prefixes of the suite's tasks; a trace whose `run-started.task` contains one is the suite's. */
  readonly taskMarkers: ReadonlyArray<string>
}

export interface LeakReport {
  /** New files in the watched dir that belong to this suite: each is a violation. */
  readonly leaked: ReadonlyArray<string>
  /** New files from other writers (another agent sharing the real dir): reported, not a violation. */
  readonly foreign: ReadonlyArray<string>
}

/**
 * Diff a watched trace dir (normally `defaultTraceDir()`) against its pre-run snapshot. A raw
 * "+0 files" would fail whenever another agent writes there during the run, so only new files
 * that identify as this suite's count as leaks.
 */
export function leakReport(before: ReadonlySet<string>, watchedDir: string, suite: SuiteIdentity): LeakReport {
  const leaked: string[] = []
  const foreign: string[] = []
  for (const f of snapshotTraceDir(watchedDir)) {
    if (before.has(f)) continue
    const events = parseTrace(readFileSync(join(watchedDir, f), "utf8")).events
    const started = events.find((e): e is RunStartedEvent => e.kind === "run-started")
    const ours =
      events.some((e) => suite.runIds.has(e.runId) || (e.rootRunId !== undefined && suite.runIds.has(e.rootRunId))) ||
      (started !== undefined && suite.taskMarkers.some((m) => started.task.includes(m)))
    ;(ours ? leaked : foreign).push(f)
  }
  return { leaked, foreign }
}

/** Leak violations in lint shape, so the runner reports them with every other rule. */
export function leakViolations(report: LeakReport): LintViolation[] {
  return report.leaked.map((f) => ({ rule: "trace-leak" as const, runId: f, detail: `suite trace leaked into the real trace dir: ${f}` }))
}

export function realTraceDir(): string {
  return defaultTraceDir()
}

/**
 * Run `fn` with `REACTIVE_AGENTS_HOME` AND `REACTIVE_AGENTS_TRACE_DIR` pointed at a temp dir.
 * Both are needed: the default trace dir comes from `homedir()`, which the first variable does not move.
 * Restores both and removes the dir, also on throw.
 */
export async function withIsolatedHome<T>(fn: (h: { readonly home: string; readonly traceDir: string }) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "cr-home-"))
  const traceDir = join(home, "traces")
  const prev = { home: process.env["REACTIVE_AGENTS_HOME"], trace: process.env["REACTIVE_AGENTS_TRACE_DIR"] }
  process.env["REACTIVE_AGENTS_HOME"] = home
  process.env["REACTIVE_AGENTS_TRACE_DIR"] = traceDir
  try {
    return await fn({ home, traceDir })
  } finally {
    if (prev.home === undefined) delete process.env["REACTIVE_AGENTS_HOME"]; else process.env["REACTIVE_AGENTS_HOME"] = prev.home
    if (prev.trace === undefined) delete process.env["REACTIVE_AGENTS_TRACE_DIR"]; else process.env["REACTIVE_AGENTS_TRACE_DIR"] = prev.trace
    rmSync(home, { recursive: true, force: true })
  }
}
