// packages/trace/src/replay.ts

import { readFile } from "node:fs/promises"
import { checkTraceEvent, type TraceEvent, type TraceSkipReason } from "./events"
import { verdictRejected } from "./verdict-severity"
import { upgradeLegacyLine } from "./legacy-lines"

/** Lines `parseTrace` did not load, counted by reason. A reason with no skipped line is absent. */
export type TraceSkipCounts = Readonly<Partial<Record<TraceSkipReason, number>>>

export interface Trace {
  readonly runId: string
  readonly events: readonly TraceEvent[]
  /**
   * Non-empty lines `parseTrace` skipped, by reason (see {@link TraceSkipReason}).
   * `{}` when every line loaded. Absent on a `Trace` built by hand rather than parsed.
   */
  readonly skipped?: TraceSkipCounts
}

/**
 * Load a JSONL trace and parse it into a Trace object: from a file path, or
 * from JSONL text already in hand (`{ text }`, e.g. a trace a server read or
 * received). Parsing is {@link parseTrace}.
 *
 * @param source A `.jsonl` file path, or `{ text }` holding the JSONL itself.
 */
export async function loadTrace(source: string | { readonly text: string }): Promise<Trace> {
  return parseTrace(typeof source === "string" ? await readFile(source, "utf8") : source.text)
}

/**
 * Parse JSONL trace text into a Trace object. Synchronous and pure.
 * Each line must be valid JSON representing a TraceEvent whose payload matches
 * its kind's schema (`checkTraceEvent`: base fields, known `kind`, field types
 * and nested shapes), after `upgradeLegacyLine` fills fields older writers
 * left out that the current writer derives. Other lines are skipped and counted by reason on
 * `Trace.skipped`, so a reader can say how much of the file it did not see.
 *
 * @param text JSONL, one TraceEvent per line.
 */
export function parseTrace(text: string): Trace {
  // A run that is cut off (cell timeout) can flush its sink twice, writing every
  // event again; `seq` is unique within a run, so the first copy wins.
  const seen = new Set<string>()
  const skipped: Partial<Record<TraceSkipReason, number>> = {}
  const skip = (reason: TraceSkipReason): readonly TraceEvent[] => {
    skipped[reason] = (skipped[reason] ?? 0) + 1
    return []
  }
  const events = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line): readonly TraceEvent[] => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return skip("invalid-json")
      }
      const check = checkTraceEvent(upgradeLegacyLine(parsed))
      if (!check.ok) return skip(check.reason)
      const key = `${check.event.runId}:${check.event.seq}`
      if (seen.has(key)) return skip("duplicate-seq")
      seen.add(key)
      return [check.event]
    })
  const runId = events[0]?.runId ?? "unknown"
  return { runId, events, skipped }
}

/** Skipped-line counts summed over several traces (see {@link sumSkippedLines}). */
export interface SkippedLineTotals {
  /** Skipped lines across all traces. */
  readonly total: number
  /** Traces with at least one skipped line. */
  readonly traces: number
  /** Skipped lines by reason; a reason with no skipped line is absent. */
  readonly byReason: TraceSkipCounts
}

/**
 * Sum `Trace.skipped` over several traces, so a reader that diagnoses a whole
 * directory can say how many lines it did not see, in how many traces, and why.
 *
 * @param counts One entry per trace (`undefined` for a hand-built trace).
 */
export function sumSkippedLines(counts: readonly (TraceSkipCounts | undefined)[]): SkippedLineTotals {
  const byReason: Partial<Record<TraceSkipReason, number>> = {}
  let total = 0
  let traces = 0
  for (const c of counts) {
    let inTrace = 0
    for (const [reason, n] of Object.entries(c ?? {}) as [TraceSkipReason, number | undefined][]) {
      if ((n ?? 0) <= 0) continue
      byReason[reason] = (byReason[reason] ?? 0) + (n ?? 0)
      inTrace += n ?? 0
    }
    total += inTrace
    if (inTrace > 0) traces++
  }
  return { total, traces, byReason }
}

export interface TraceStats {
  readonly totalEvents: number
  readonly iterations: number
  readonly interventionsDispatched: number
  readonly interventionsSuppressed: number
  readonly maxEntropy: number
  readonly avgEntropy: number
  readonly toolCalls: number
  readonly durationMs: number
  readonly totalTokens: number
  // Diagnostic stats (Sprint 3.6)
  readonly llmExchanges: number
  readonly verifierVerdicts: number
  readonly verifierRejections: number
  readonly guardsFired: number
  readonly harnessSignalsInjected: number
  readonly stateSnapshots: number
}

/**
 * Compute summary statistics from a trace.
 * Aggregates entropy, interventions, tool calls, and completion metrics.
 */
export function traceStats(trace: Trace): TraceStats {
  let interventionsDispatched = 0
  let interventionsSuppressed = 0
  let maxEntropy = 0
  let entropySum = 0
  let entropyCount = 0
  let toolCalls = 0
  // Loop count sources, best first (see `iterations` below).
  let progressLoops = 0
  let lastProgressIter: number | undefined
  let maxSnapshotIter = -1
  let maxEntropyIter = -1
  let durationMs = 0
  let totalTokens = 0
  let llmExchanges = 0
  let verifierVerdicts = 0
  let verifierRejections = 0
  let guardsFired = 0
  let harnessSignalsInjected = 0
  let stateSnapshots = 0

  for (const ev of trace.events) {
    switch (ev.kind) {
      case "intervention-dispatched":
        interventionsDispatched++
        break
      case "intervention-suppressed":
        interventionsSuppressed++
        break
      case "entropy-scored":
        if (ev.composite > maxEntropy) maxEntropy = ev.composite
        if (ev.iter > maxEntropyIter) maxEntropyIter = ev.iter
        entropySum += ev.composite
        entropyCount++
        break
      case "tool-call-end":
        toolCalls++
        break
      case "run-completed":
        durationMs = ev.durationMs
        totalTokens = ev.totalTokens
        break
      case "run-paused":
        durationMs = ev.durationMs
        break
      case "llm-exchange":
        llmExchanges++
        break
      case "verifier-verdict":
        verifierVerdicts++
        if (verdictRejected(ev)) verifierRejections++
        break
      case "guard-fired":
        guardsFired++
        break
      case "harness-signal-injected":
        harnessSignalsInjected++
        break
      case "kernel-state-snapshot":
        stateSnapshots++
        if (ev.iter > maxSnapshotIter) maxSnapshotIter = ev.iter
        break
      case "iteration-exit":
        // A repeated report of the same iteration is one loop.
        if (ev.iter !== lastProgressIter) progressLoops++
        lastProgressIter = ev.iter
        break
      default:
        break
    }
  }

  // Loops, in the event stream's numbering (core `ReasoningIterationProgress`,
  // 1-based, one per finished loop). Canonical: the `iteration-exit` records of
  // those events. Traces recorded before they were kept fall back to the larger
  // of the highest kernel snapshot `iter` (the kernel's post-increment
  // `state.iteration`, the same numbering) and the 0-based entropy iteration + 1
  // (a run whose only snapshot is the opening one): 44/45 Cortex runs with a
  // stored event stream agreed, 2026-11-11. The old `max(iter) + 1` also took
  // snapshots as 0-based and counted one loop too many on every kernel run.
  const iterations =
    progressLoops > 0 ? progressLoops : Math.max(0, maxSnapshotIter, maxEntropyIter + 1)

  return {
    totalEvents: trace.events.length,
    iterations,
    interventionsDispatched,
    interventionsSuppressed,
    maxEntropy,
    avgEntropy: entropyCount > 0 ? entropySum / entropyCount : 0,
    toolCalls,
    durationMs,
    totalTokens,
    llmExchanges,
    verifierVerdicts,
    verifierRejections,
    guardsFired,
    harnessSignalsInjected,
    stateSnapshots,
  }
}
