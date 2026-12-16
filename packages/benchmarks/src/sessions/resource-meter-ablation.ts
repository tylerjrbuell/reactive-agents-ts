// File: src/sessions/resource-meter-ablation.ts
//
// Resource meter ablation (GH #329). Question: does a short per-iteration
// resource meter line (context % used, iterations left, last-call prompt-cache
// status; at most 25 tokens) lift completion of multi-step tasks that run under
// a budget that binds, by >= 3pp at <= 15% billed-token overhead?
//
// TWO arms, defined inline (not added to the shared ABLATION_VARIANTS ladder),
// identical except for one env var:
//
//   • ra-meter-off — base config, meter off (the framework default).
//   • ra-meter-on  — base config + `env: { RA_RESOURCE_METER: "1" }`.
//
// Base config `{ tools, reasoning, workspace }` is the bench's closest arm to
// the framework default path: it is H3's long-horizon arm `lh-a0` (run-h3.ts),
// the arm the binding evidence below was recorded under. `workspace` binds the
// cell dir as the run workspace so relative paths stay inside it on a long run.
//
// The env var is applied by run-internal.ts `withConfigEnv` AFTER
// `builder.build()` and before the run starts. The arm therefore flips the
// meter only if the kernel reads RA_RESOURCE_METER per run (for example through
// `resolveHarnessConfig` when the run envelope is built), not at build time.
// The run plan checks this on the first on-arm trace before any gate is read.
//
// ── Why these tasks and this cap (the load-bearing choice) ──────────────────
// If the budget never binds, the ablation measures nothing by construction.
// Zero-token evidence: every recorded H3 / long-horizon cell under
// wiki/Research (345 result files, mixed SHAs and arms) for the two local
// tiers. At each task's frozen cap the iteration budget almost never ends a run
// (`longHorizon.hitCap` 0 everywhere; `max_iterations` only on cogito:8b
// h3-todo-heavy, 49/310). So every task here runs under one tighter cap,
// MAX_ITERATIONS = 7. Share of recorded runs that used MORE than 7 iterations
// (would be cut by the cap), and mean accuracy at the frozen cap:
//
//   task                 frozen cap  cogito:8b          qwen3:4b
//   h3-todo-heavy        14          67% (n=295) 0.45   39% (n=175) 0.89
//   lh-enumerate-audit   24          38% (n=24)  0.08   42% (n=26)  0.27
//   lh-pipeline-stages   22          50% (n=18)  0.07   67% (n=18)  0.15
//   lh-debug-green       24          65% (n=51)  0.05   28% (n=47)  0.30
//   rw-7b                25          85% (n=27)  0.25    0% (n=2; rw-7: 0%, n=105)
//
// rw-7b is the frontier-binding task: frontier proxies (gemini-2.5-flash,
// grok-4, gpt-4o-mini) used more than 7 iterations on rw-7 in 48% of 25 runs,
// but only 10% of 21 runs on h3-todo-heavy. No claude-haiku-5-5 run exists on
// any of these tasks: binding on the frontier tier is UNVERIFIED and is checked
// by the run plan's baseline pilot before the matrix is spent.
//
// The cap leaves room for an efficient plan: every task can be finished in 3-4
// iterations by a model that batches its tool calls (all reads in one
// iteration, all writes in the next), so 7 binds the serial, one-call-per-
// iteration runs the meter is meant to help, not the task itself.
//
// Excluded: rw-9 (2 tool calls, never binds; the runner dispatches on its id),
// rw-4 and lh-1 (need live network), h3-required-tools (3 tool calls, qwen3:4b
// at 0.98 leaves no headroom).
//
// What the meter can show here: the bench sets no token budget and no
// framework time limit (`timeoutMs` is a bench-side abort), so the meter's
// tokens-left and time-left fields stay absent. This session tests the
// context, iterations-left and cache fields only.
//
// Grading is deterministic (hidden-file checks, no judge). Task ids are kept
// unchanged; only `maxIterations` differs from the frozen H3 definitions, and
// `timeoutSec` is dropped so the session wall below applies to every cell.
//
// Fan-out: 3 models × 2 arms × 5 tasks × 3 runs = 90 runs.

import type { BenchmarkSession, BenchmarkTask, HarnessConfig, HarnessVariant } from "../types.js"
import { H3_TASKS } from "../h3/tasks.js"
import { LH_TASKS } from "../h3/long-horizon-tasks.js"

/** The env switch kernel-warden's resource meter reads (default off). */
export const RESOURCE_METER_ENV = "RA_RESOURCE_METER"

/** The one iteration cap every task runs under (see the evidence table above). */
export const RESOURCE_METER_MAX_ITERATIONS = 7

/** Task ids, in run order. */
export const RESOURCE_METER_TASK_IDS: readonly string[] = [
  "h3-todo-heavy",
  "lh-enumerate-audit",
  "lh-pipeline-stages",
  "lh-debug-green",
  "rw-7b",
]

/**
 * Frozen H3 / long-horizon definition, capped at the session cap, per-task wall
 * dropped. A missing id yields nothing; the session test pins all five present.
 */
function capped(id: string): readonly BenchmarkTask[] {
  return [...H3_TASKS, ...LH_TASKS]
    .filter((t) => t.id === id)
    .map(({ timeoutSec: _wall, ...rest }) => ({ ...rest, maxIterations: RESOURCE_METER_MAX_ITERATIONS }))
}

const BASE_CONFIG: HarnessConfig = { tools: true, reasoning: true, workspace: true }

const meterOff: HarnessVariant = {
  type: "internal",
  id: "ra-meter-off",
  label: "RA default path, resource meter off",
  config: BASE_CONFIG,
}

const meterOn: HarnessVariant = {
  type: "internal",
  id: "ra-meter-on",
  label: "RA default path, resource meter on (RA_RESOURCE_METER=1)",
  config: { ...BASE_CONFIG, env: { [RESOURCE_METER_ENV]: "1" } },
}

/**
 * Resource meter A/B session (GH #329): two arms that differ only by
 * `RA_RESOURCE_METER=1`, five multi-step tasks under a binding iteration cap,
 * two local tiers and one frontier tier. Run in chunks with `--models`,
 * `--task` and `--variant`, one `--output` per chunk, then merge the chunks
 * with `merge-session-reports.ts` before `rax eval gate`.
 */
export const resourceMeterAblationSession: BenchmarkSession = {
  id: "resource-meter-ablation",
  name: "Resource meter ablation (ra-meter-on vs ra-meter-off, binding iteration cap)",
  version: "1.0.0",
  taskIds: RESOURCE_METER_TASK_IDS,
  tasks: RESOURCE_METER_TASK_IDS.flatMap(capped),
  models: [
    { id: "qwen3-4b", provider: "ollama", model: "qwen3:4b", contextTier: "local" },
    { id: "cogito-8b", provider: "ollama", model: "cogito:8b", contextTier: "local" },
    // Anthropic takes no decoding seed, so this tier's arms pair by run index only.
    { id: "haiku-5-5", provider: "anthropic", model: "claude-haiku-5-5", contextTier: "frontier" },
  ],
  harnessVariants: [meterOff, meterOn],
  runs: 3, // pass^k, N >= 3
  // Paired decoding: run i of both arms uses seed 3290 + i (Ollama tiers).
  seed: 3290,
  traceDir: "benchmark-traces/resource-meter-ablation",
  concurrency: 1,
  // One chunk = one (model, task, arm) cell of 3 runs and must finish inside a
  // 590 s foreground call: 3 × 180 s = 540 s worst case. At 7 iterations the
  // slowest recorded tier (qwen3:4b, about 15-25 s per iteration on these
  // tasks) needs about 105-175 s per run.
  timeoutMs: 180_000,
  logLevel: "progress",
}
