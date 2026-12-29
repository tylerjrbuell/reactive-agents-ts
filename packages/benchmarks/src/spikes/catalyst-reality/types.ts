// File: src/spikes/catalyst-reality/types.ts
//
// Shapes shared by the five catalyst-reality scenarios, the trace lint and the runner.
// A scenario is a FACTORY over a per-cell scratch dir (`cellDir`): the runner's own
// working dir is made inside `runSession`, so anything a hidden check or a stub tool
// must know up front (a call log, a throwaway git repo, an out-of-root path) lives
// under `cellDir`, which the factory receives before the run starts.
import type { TestTurn } from "@reactive-agents/llm-provider"
import type { ReactiveAgentBuilder } from "@reactive-agents/runtime"
import type { BenchmarkTask } from "../../types.js"

export type ScenarioId =
  | "cr-scratch-report"
  | "cr-subagent-continue"
  | "cr-spill-recall"
  | "cr-shell-exploration"
  | "cr-mcp-schema"

/** A file a correct run leaves behind, used to prove a scenario's hidden check accepts it. */
export interface GoldenFile {
  /** Relative to the run's working dir, or absolute (a file under `cellDir`). */
  readonly path: string
  readonly content: string
}

/** What the trace lint should hold this scenario to, beyond the rules every scenario gets. */
export interface LintExpectations {
  /** Tools the run must have called at least once (a scripted tool turn eaten by the classifier shows up here). */
  readonly requiredTools: ReadonlyArray<string>
  /** True when a spilled tool result is expected, so the recall rules carry weight. */
  readonly expectsSpill?: boolean
  /** True when sub-agents are expected, so the continuation-identity rule carries weight. */
  readonly expectsSubagents?: boolean
}

export interface ScenarioInstance {
  readonly id: ScenarioId
  /** The bench task: prompt, fixtures, hidden deterministic grader. */
  readonly task: BenchmarkTask
  /** Last builder step (MCP servers, terminal, sub-agents). Absent when the task's own tools suffice. */
  readonly configure?: (builder: ReactiveAgentBuilder) => void
  /** Scripted passing run for the deterministic `test` provider. Static: it cannot know run-time handles. */
  readonly script: ReadonlyArray<TestTurn>
  readonly golden: ReadonlyArray<GoldenFile>
  /** Files outside the working dir the grader reads (absolute), seeded before the run. */
  readonly cellSeed: ReadonlyArray<GoldenFile>
  /** Side-effecting setup that is not a plain file (a throwaway git repo). Runs once, inside `cellDir`. */
  readonly prepare?: () => void
  readonly lint: LintExpectations
  /**
   * Accuracy the SCRIPTED run reaches (default 1). Below 1 only where a check needs behavior a
   * script cannot produce (scenario 2: a real sub-agent calling the dead MCP source).
   */
  readonly scriptedAccuracy?: number
}

export interface Scenario {
  readonly id: ScenarioId
  readonly name: string
  /** The QA-round failure this scenario reproduces, in one line. */
  readonly reproduces: string
  readonly make: (ctx: { readonly cellDir: string }) => ScenarioInstance
}

/** Deterministic PRNG (mulberry32): fixtures must be byte-identical on every machine. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
