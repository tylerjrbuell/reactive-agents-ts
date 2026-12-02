// File: src/build-hooks.ts
/**
 * Per-run build hook for an internal bench cell: the seam the fork-replay
 * counterfactual (`src/fork/`) uses to rebuild a recorded cell's agent exactly
 * as the bench does, then swap the base LLMService (`.withReplayLLM`) for a
 * recorded-prefix / live-suffix layer and toggle one mechanism through a
 * public wither.
 *
 * Absent on every normal session, so existing arms build byte-identically.
 * Not serialized: it holds a function, never data.
 */
import type { ReactiveAgentBuilder } from "@reactive-agents/runtime"

export interface BuildHooks {
  /**
   * Last builder step before `build()`. Called once per run inside the run's
   * seeded scope, so a stateful layer built here (a dispense cursor) starts
   * fresh for each run and a live provider reads that run's seed.
   */
  readonly configure?: (builder: ReactiveAgentBuilder) => void
}
