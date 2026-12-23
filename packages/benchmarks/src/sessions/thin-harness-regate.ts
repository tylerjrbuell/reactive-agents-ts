// File: src/sessions/thin-harness-regate.ts
//
// Wave 4.1 (Item 315): thinHarness() vs default re-gate on local Ollama models
// ($0.00 only). Tests whether the default-on scaffolding switches that
// `thinHarness()` turns off (`budgetAnswerTurn`, `parallelToolHint`,
// `inputPrefetch`, `autoTick`, `bookkeepingRefund`, `planToolCatalog`,
// `finalTurnThinking: "off"`) earn their keep under the project Lift Rule:
//   >= 3pp accuracy lift AND <= 15% billed-token overhead, cross-tier.
//
// Two arms:
//   - ra-thin    : { tools: true, reasoning: true, workspace: true, thinHarness: true }
//   - ra-default : { tools: true, reasoning: true, workspace: true }
//
// All tasks are deterministic H3 tasks (no LLM judge rubrics), seeded with
// seed base 4100 so run i of both arms decodes identically on Ollama.

import type { BenchmarkSession, BenchmarkTask, HarnessConfig, HarnessVariant } from "../types.js"
import { H3_TASKS } from "../h3/tasks.js"

/** Deterministic H3 tasks chosen to exercise thinHarness() scaffolding switches. */
export const THIN_HARNESS_REGATE_TASK_IDS: readonly string[] = [
  "h3-required-tools",
  "h3-exact-value",
  "h3-plan-only",
  "h3-continuation",
  "h3-todo-heavy",
]

function selectTask(id: string): readonly BenchmarkTask[] {
  return H3_TASKS.filter((t) => t.id === id)
}

const BASE_CONFIG: HarnessConfig = { tools: true, reasoning: true, workspace: true }

export const THIN_HARNESS_VARIANT: HarnessVariant = {
  type: "internal",
  id: "ra-thin",
  label: "RA thin harness preset (thinHarness(): default-on scaffolding off)",
  config: { ...BASE_CONFIG, thinHarness: true },
}

export const DEFAULT_HARNESS_VARIANT: HarnessVariant = {
  type: "internal",
  id: "ra-default",
  label: "RA default path (tools+reasoning+workspace)",
  config: BASE_CONFIG,
}

/**
 * Wave 4.1 thinHarness() vs default re-gate session.
 * Run local Ollama only ($0.00): 2 tiers × 2 arms × 5 deterministic tasks × 3 runs = 60 runs.
 */
export const thinHarnessRegateSession: BenchmarkSession = {
  id: "thin-harness-regate",
  name: "Wave 4.1: thinHarness() vs default re-gate (local Ollama, $0.00)",
  version: "1.0.0",
  taskIds: THIN_HARNESS_REGATE_TASK_IDS,
  tasks: THIN_HARNESS_REGATE_TASK_IDS.flatMap(selectTask),
  models: [
    { id: "qwen3-4b", provider: "ollama", model: "qwen3:4b", contextTier: "local" },
    { id: "cogito-8b", provider: "ollama", model: "cogito:8b", contextTier: "local" },
  ],
  harnessVariants: [THIN_HARNESS_VARIANT, DEFAULT_HARNESS_VARIANT],
  runs: 3,
  seed: 4100,
  traceDir: "benchmark-traces/thin-harness-regate",
  concurrency: 1,
  timeoutMs: 120_000,
  logLevel: "progress",
}
