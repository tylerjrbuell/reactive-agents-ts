# @reactive-agents/benchmarks

> **Private package — not published to npm.** Internal evaluation suite for the [Reactive Agents](https://docs.reactiveagents.dev/) framework.

In-repo benchmark suite that measures real-world agent performance against live LLM providers — latency, token usage, cost, and correctness. Drives the regression gate, ablation matrix, drift detection, and competitor-comparison sessions on `refactor/overhaul`.

The package is `private: true` and is consumed only by in-tree scripts and CI. The v1 surface (`runBenchmarks`, `BENCHMARK_TASKS`) is stable for in-repo callers; the v2 surface (sessions, ablation, drift, real-world tasks) is `@unstable` per `AUDIT-overhaul-2026.md` §11 #15 (verdict DEFER).

## Usage

### Via CLI (rax)

```bash
rax bench --provider anthropic --model claude-sonnet-4-6
rax bench --provider openai     --tiers simple,moderate
rax bench --provider ollama     --model qwen3:14b --tiers trivial,simple
```

### v1 — Programmatic

```typescript
import { runBenchmarks, getTasksByTier, BENCHMARK_TASKS } from "@reactive-agents/benchmarks";

const report = await runBenchmarks({
  provider: "anthropic",
  model: "claude-sonnet-4-6",
  tiers: ["simple", "moderate"],
  timeoutMs: 120_000,
});

console.log(`Passed: ${report.summary.passed}/${report.summary.totalTasks}`);
console.log(`Total tokens: ${report.summary.totalTokens}`);
console.log(`Avg latency: ${report.summary.avgLatencyMs}ms`);

// Filter tasks
const simpleTasks = getTasksByTier("simple"); // BenchmarkTask[]
```

### v2 — Sessions, Ablation, Drift (unstable)

```typescript
import {
  runSession,
  aggregateRuns,
  computeAllAblation,
  summarizeDimensions,
  scoreTask,
  computeDrift,
  loadBaseline,
  saveBaseline,
  REAL_WORLD_TASKS,
  ABLATION_VARIANTS,
  regressionGateSession,
  realWorldFullSession,
  competitorComparisonSession,
  localModelsSession,
} from "@reactive-agents/benchmarks";
```

Sessions describe a full benchmark run (tasks × ablations × judges × drift checks). The `regressionGateSession` is the canonical CI session.

## Tasks

- **20 v1 tasks** across 5 complexity tiers — `trivial`, `simple`, `moderate`, `complex`, `expert`
- **Real-world v2 tasks** — `REAL_WORLD_TASKS` extends the suite with longer-form, multi-step scenarios

## Competitor Runners

`COMPETITOR_RUNNERS` wraps reference implementations from common frameworks for head-to-head comparison: AI SDK, LangChain/LangGraph, Mastra, OpenAI Agents, LlamaIndex. Used by `competitorComparisonSession`.

## Key Features

- **5 complexity tiers** — trivial, simple, moderate, complex, expert
- **Overhead measurement** — `OverheadMeasurement` isolates framework internals from raw LLM latency
- **Multi-model reports** — `MultiModelReport` compares results across providers and models
- **Per-tier breakdown** — pass rate and average latency grouped by complexity
- **Dimensional rubrics** — v2 sessions score on multiple judge dimensions, not just pass/fail
- **Drift detection** — `computeDrift` compares to a saved baseline; `exceedsThreshold` gates CI
- **CLI integration** — `rax bench` with provider, model, and tier filters
- **Lift gate** — `evaluateLiftGate` (`rax eval gate`) scores accuracy lift and billed-token overhead per tier. It also reads how runs ENDED: `RunScore.endStatus` (trace `run-completed.status`, recorded by `runSession`). If a tier's non-success rate rises by at least `DEFAULT_STATUS_REGRESSION_PP` (25pp) and `DEFAULT_STATUS_REGRESSION_RUNS` (2) excess runs, the verdict is `reject` whatever the accuracy says (a correct answer ended as `failure` is invisible to accuracy; commit 795a51884 ended 12/12 H3 runs that way). Thresholds live in `src/gate/types.ts` and are overridable per `LiftPolicy`. A per-task read closes the dilution gap: a task whose non-success rate goes from near 0 to at least `DEFAULT_TASK_STATUS_REGRESSION_RATE` (0.67, i.e. 3/3 at k=3) with at least `DEFAULT_TASK_STATUS_MIN_RUNS` (3) runs per arm rejects the tier on its own, compared against that task's own baseline (abstention tasks already non-success at base never trip); the receipt lists the task ids. Both are overridable per `LiftPolicy` (`taskStatusRegressionRate`, `minTaskStatusRuns`). Reports without `endStatus` skip the guard. Each tier also prints the billed-token ratio per run.

## Running live benches without disturbance

Live benches share one GPU and one checkout with other sessions. Three things keep a run stable and readable:

- **Contention preflight names who holds the GPU.** When `run-h3.ts`, `src/run.ts` or `bench:drive` refuses (or warns under `--allow-contention`), it lists each process holding `:11434` connections: pid, connection count, a shortened command line, cwd, what it likely is (Cortex dev stack, a `bun test` run and whether `bun run repo ci` started it, another bench, `ollama run`, unknown) and the exact stop command. It never stops anything. It reads Linux `/proc` with node built-ins; connections no visible process holds are counted, with the `sudo ss` command that lists them. The committed provenance keeps only pid, kind and count (`src/ollama-holders.ts`).
- **Pinned bench worktree.** `bun run packages/benchmarks/src/bench-worktree.ts --sha <sha>` creates or reuses `.claude/worktrees/bench-<shortsha>` at that commit, runs `bun install` and builds the bench's dependency packages there once, and prints the commands that run H3, an adaptive arm, the adaptive gate and the verdict from it. Run them from the main checkout's root so bun loads its `.env`. `run-h3.ts` started from the main checkout with uncommitted edits in behavior packages warns loudly but still runs; every pass records `provenance.checkout` (`main` or `worktree`) and the dirty-package list.
- **Per-pass SHAs.** Each H3 cell records the `gitSha` of the code that ran it (the checkout holding `run-h3.ts`, not the shell's cwd), and `provenance.passes` lists every pass. `h3/verdict.ts` and `gate/adaptive-cli.ts` print a `MIXED SHA` report when the files they read span commits. It names which cells came from which SHA and whether behavior packages differ between those SHAs (`BEHAVIOR_PATHS` in `src/bench-checkout.ts`). It reports only; it does not accept or reject the comparison.

## Report Output

Each run produces a `BenchmarkReport` with per-task results and an aggregate summary including total duration, token usage, estimated cost, and pass/fail counts broken down by tier. v2 sessions emit richer reports with per-dimension scores, ablation deltas, and drift summaries.

## Key Exports

### v1 (stable in-repo)

| Export                                                    | Purpose                          |
| --------------------------------------------------------- | -------------------------------- |
| `runBenchmarks`                                           | Top-level v1 runner              |
| `BENCHMARK_TASKS`, `getTasksByTier`                       | Task registry                    |
| `BenchmarkTask`, `TaskResult`, `OverheadMeasurement`, `BenchmarkReport`, `MultiModelReport`, `Tier`, `RunnerOptions` | Schemas + types |

### v2 (unstable)

| Export                                                                                  | Purpose                            |
| --------------------------------------------------------------------------------------- | ---------------------------------- |
| `runSession`, `aggregateRuns`, `computeAllAblation`, `summarizeDimensions`              | Session runner                     |
| `REAL_WORLD_TASKS`, `ABLATION_VARIANTS`, `resolveTasks`, `mergeConfigs`, `getVariant`   | Real-world tasks + ablation matrix |
| `scoreTask`, `computeReliability`, `matchSuccessCriteria`, `parsePartialCreditScore`    | Judging                            |
| `computeDrift`, `exceedsThreshold`, `saveBaseline`, `loadBaseline`                      | Drift detection                    |
| `regressionGateSession`, `realWorldFullSession`, `competitorComparisonSession`, `localModelsSession` | Pre-built sessions       |
| `COMPETITOR_RUNNERS`, `CompetitorRunner`                                                | Competitor framework wrappers      |

## Documentation

- Full docs: [docs.reactiveagents.dev](https://docs.reactiveagents.dev/)
- Benchmarking notes: see `harness-reports/` and `docs/superpowers/debriefs/` for empirical data per release

## License

MIT
