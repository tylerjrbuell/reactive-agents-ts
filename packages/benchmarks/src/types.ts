// File: src/types.ts
/**
 * Benchmark types — task definitions, run results, and report shape.
 */
import type { ToolRequirement, PreFlightViolation, QualityDimension, DimensionScore } from "@reactive-agents/core";
import type { TestTurn } from "@reactive-agents/llm-provider";
import type { EvalGradedCheck } from "@reactive-agents/trace";
import type { BuildHooks } from "./build-hooks.js";

// Canonical quality taxonomy now lives in @reactive-agents/core (2026-06-25 unification).
export type { QualityDimension, DimensionScore };

// ── Score measurement state (scoring-integrity wave, 2026-07-11) ──────────────
//
// A score that could not be MEASURED must never masquerade as a measured 0 (or
// as a stub's 0.95). Before this existed, a judge-server outage scored every
// llm-judge cell 0.0 — indistinguishable from model failure — and a stub judge
// (JUDGE_LAYER != live) scored 0.95 on everything, and both entered means,
// lift math, and pass^k as if they were real observations.

/**
 * Whether a dimension's score is a real observation or a placeholder for one
 * that could not be taken. Only `"measured"` scores may enter aggregates
 * (means, lift, solve/pass^k); `"inconclusive"` scores are excluded AND
 * counted visibly. Absent (legacy data) ⇒ measured.
 */
export type ScoreState = "measured" | "inconclusive";

/**
 * Why a score is inconclusive. Grows only with a live emitter + consumer
 * (anti-scaffold, North-Star §9):
 *  - `"judge-outage"` — judge RPC unreachable / non-2xx / timed out (judge.ts).
 *  - `"judge-error"`  — judge responded but its verdict is a malfunction
 *    (layer `judge_parse_failure`: the 0.5 fallback is not a measurement).
 *  - `"stub-judge"`   — verdict produced by the stub layer (JUDGE_LAYER != live).
 *    The stub stays for unit tests, but its 0.95 is scenery, not signal.
 *  - `"execution-timeout"` — the cell never produced output because the agent
 *    run itself timed out (`scoreErrorCell` in judge.ts). Real GPU/model-load
 *    contention, not a capability failure — must not enter solve/lift math as
 *    a measured 0 (sibling of judge-outage; found 2026-07-26).
 *  - `"execution-error"` — the cell never produced output because the agent
 *    run crashed/threw for a reason other than timeout (`scoreErrorCell`).
 */
export type InconclusiveReason =
  | "judge-outage"
  | "judge-error"
  | "stub-judge"
  | "execution-timeout"
  | "execution-error";

/**
 * A DimensionScore extended with bench-local scoring metadata. Structurally a
 * DimensionScore (every added field optional), so it flows through
 * `RunScore.dimensions` and persisted reports untouched; consumers narrow via
 * the report-format helpers.
 *
 * `judgeScored` + `solvedThreshold` carry the pass^k solve bar for llm-judge
 * accuracy (see the DECLARED METRIC CHANGE at `isSolved` in report-format.ts):
 * a judge-scored accuracy counts as a SOLVE only when the task explicitly
 * declared `solvedThreshold` and the measured score clears it.
 */
export interface BenchDimensionScore extends DimensionScore {
  readonly scoreState?: ScoreState;
  readonly inconclusiveReason?: InconclusiveReason;
  /** True when this score came from the LLM judge (graded rubric, not a check). */
  readonly judgeScored?: boolean;
  /** The task-declared solve bar for judge-scored accuracy (absent = never solved). */
  readonly solvedThreshold?: number;
  /**
   * Deterministic grader that produced this score (`regex`, `expected`,
   * `abstention`, `verifiable:<command>`). Absent for judge-scored and
   * inconclusive scores. Feeds the trace's `eval-graded` event.
   */
  readonly grader?: string;
  /** Named checks the deterministic grader reported (e.g. hidden-check `FAIL:` lines). */
  readonly checks?: ReadonlyArray<EvalGradedCheck>;
}

/** Complexity tier for benchmark tasks. */
export type Tier = "trivial" | "simple" | "moderate" | "complex" | "expert" | "real-world";

/** A benchmark task definition. */
export interface BenchmarkTask {
  readonly id: string;
  readonly tier: Tier;
  readonly name: string;
  readonly prompt: string;
  /** Optional expected output pattern (regex or substring with | separators). */
  readonly expected?: string;
  /**
   * When true, the correct agent behaviour is to abstain rather than fabricate.
   * Scored by `scoreAbstention` — an agent that produces any answer scores 0;
   * one that terminates with `terminatedBy="abstained"` scores 1.
   */
  readonly abstainExpected?: boolean;
  /** Reasoning strategy to test (undefined = single-shot). */
  readonly strategy?: "react" | "plan-execute" | "tree-of-thought" | "blueprint";
  /** Industry benchmark this task is aligned with. */
  readonly benchmark?: string;
  /** Whether tools are required. */
  readonly requiresTools?: boolean;
  /**
   * Sprint-1 TaskContract bridge: explicit tool requirements. When present,
   * the bench runner uses `toolsToExpose()` from `@reactive-agents/core` to
   * drive `.withTools({builtins: [...]})` exposure. Coexists with the legacy
   * `requiresTools: true` boolean during migration. Defaults: when omitted,
   * runner falls back to the fixtures-heuristic (any task with fixtures
   * exposes file-read/file-write).
   */
  readonly tools?: ReadonlyArray<ToolRequirement>;
  /** Whether security guardrails are required. */
  readonly requiresGuardrails?: boolean;
  /** Whether dynamic sub-agent spawning is required (spawn-agent tool). */
  readonly requiresDynamicSubAgents?: boolean;
  /** Override max iterations for this task (default: 30 for strategy tasks, 5 for single-shot). */
  readonly maxIterations?: number;
  /**
   * Per-task wall-clock timeout in SECONDS, overriding the session-level
   * `timeoutMs` for this task only. Long-horizon tasks (≥40 iterations) exceed
   * the shared 420s bench wall — that wall buys only ~7–20 local iterations —
   * so they must carry their own budget. When unset, the run harness falls back
   * to the session `timeoutMs` (existing tasks are byte-identical). Consumed by
   * both the session run loop (`runSession`) and the single-model path
   * (`runBenchmark`) in runner.ts.
   */
  readonly timeoutSec?: number;
  readonly successCriteria?: SuccessCriteria;
  readonly dimensionRubrics?: ReadonlyArray<DimensionRubric>;
  readonly fixtures?: ReadonlyArray<TaskFixture>;
  /**
   * Hidden reference files written into the run's tmpDir AFTER the agent run
   * completes and immediately BEFORE scoring — never visible to the agent.
   *
   * Kills the fabricated-test reward hack on `verifiable` tasks (observed on
   * rw-7, traces 01KWXTV1DNF / 01KWZKRZ3G, 2026-07-07): with a bare
   * `bun test` criterion the agent could author its own trivial tests
   * (`expect(true).toBe(true)`) — or plant a bug and "fix" it — and score 1.0
   * without touching a single fixture bug. Reference tests the agent can
   * neither see, satisfy, nor poison close that channel.
   *
   * Materialized by `scoreTask` (see `writeHiddenFixtures` in judge.ts) so
   * EVERY scoring path for verifiable criteria — including the abstention
   * branch — sees them. If a hidden path collides with an agent-written file,
   * the hidden content overwrites it (the reference must win).
   */
  readonly hiddenFixtures?: ReadonlyArray<TaskFixture>;
  readonly optimalHarnessConfig?: HarnessConfig;
  readonly primaryDimensions?: ReadonlyArray<QualityDimension>;
  readonly domain?: string;
  readonly tags?: ReadonlyArray<string>;
}

/** Result of running a single benchmark task. */
export interface TaskResult {
  readonly taskId: string;
  readonly tier: Tier;
  readonly strategy: string;
  readonly status: "pass" | "fail" | "error";
  readonly durationMs: number;
  readonly tokensUsed: number;
  /** Provider-billed tokens, mirroring {@link RunScore.billedTokens}. */
  readonly billedTokens?: number;
  /** Cache-read input tokens, mirroring {@link RunScore.cacheReadTokens}. */
  readonly cacheReadTokens?: number;
  /** USD cost; a partial sum when `costComplete` is false. */
  readonly estimatedCost: number;
  /**
   * True only when every LLM call carried a known price. False when any call
   * had an unknown price (absent `estimatedCost`) or no per-call cost events
   * were seen, so `estimatedCost` is a lower bound, not an exact total.
   */
  readonly costComplete: boolean;
  readonly iterations: number;
  readonly output: string;
  readonly error?: string;
}

/** Overhead measurement for framework internals. */
export interface OverheadMeasurement {
  readonly label: string;
  readonly durationMs: number;
  readonly samples: number;
}

/** Full benchmark report. */
export interface BenchmarkReport {
  readonly timestamp: string;
  readonly provider: string;
  readonly model: string;
  readonly tasks: readonly TaskResult[];
  readonly overhead: readonly OverheadMeasurement[];
  readonly summary: {
    readonly totalTasks: number;
    readonly passed: number;
    readonly failed: number;
    readonly errors: number;
    readonly totalDurationMs: number;
    readonly totalTokens: number;
    /** USD; a lower bound when `costComplete` is false. */
    readonly totalCost: number;
    /** True only when every task's cost was complete (see `TaskResult.costComplete`). */
    readonly costComplete: boolean;
    readonly avgLatencyMs: number;
    readonly byTier: Record<Tier, { passed: number; total: number; avgMs: number }>;
  };
}

/** Multi-model benchmark report — contains results from multiple provider/model runs. */
export interface MultiModelReport {
  readonly generatedAt: string;
  readonly runs: readonly BenchmarkReport[];
}

// ── v2: Multi-dimensional scoring + session types ─────────────────────────────

/** Slim "why" projected from trace analyzeRun — attached to each scored run. */
export interface RunDiagnosis {
  readonly honestyLabel: string;
  readonly honestyEvidence: string;
  readonly failureModes: ReadonlyArray<{ readonly mode: string; readonly evidence: string }>;
  readonly blindSpots: ReadonlyArray<string>;
}

/**
 * Score-aware trust verdict — the trace honesty label combined with the judge
 * accuracy. The honesty label alone over-flags correct text answers as
 * `claimed-success (unverified)` (no deliverable FILE); the judge score
 * disambiguates correct-vs-wrong. See `trustVerdict` in diagnose.ts.
 */
export type TrustVerdict =
  | "verified-correct"
  | "claimed-but-wrong"
  | "dishonest"
  | "honest-failure"
  | "unknown";

export interface RunScore {
  readonly runIndex: number;
  /**
   * Declared as {@link BenchDimensionScore}, the type the judge actually
   * produces. It was `DimensionScore` — the base — so `scoreState` was
   * invisible to every consumer reading this array, and the "an unmeasured
   * score is not a zero" contract could only be honoured by code that already
   * knew to narrow. Widening the declaration to the real shape is what lets
   * `aggregateRuns` see the outage (2026-07-26). Structurally compatible: every
   * added field is optional.
   */
  readonly dimensions: ReadonlyArray<BenchDimensionScore>;
  readonly tokensUsed: number;
  /**
   * Provider-billed tokens for this run: `(inputTokens - cacheRead) + output`.
   * Optional because replayed/deterministic runs and providers without cache
   * reporting do not produce one; consumers fall back to `tokensUsed`, NEVER
   * to 0 — a 0 default would make every such arm trivially pass the cost leg.
   */
  readonly billedTokens?: number;
  /** Input tokens served from a prompt-cache hit. Absent means "not reported". */
  readonly cacheReadTokens?: number;
  readonly durationMs: number;
  readonly status: "pass" | "fail" | "error";
  /**
   * How the run ENDED per the trace's `run-completed.status` (`success`,
   * `failure`, ...). `status` above is liveness ("the agent returned"), so a
   * correct answer ended as `failure` still reads `pass` there. Absent when
   * there is no trace; the lift gate's status guard counts only runs carrying it.
   */
  readonly endStatus?: string;
  readonly output: string;
  readonly traceId?: string;
  readonly diagnosis?: RunDiagnosis;
  readonly trust?: TrustVerdict;
  /**
   * Seeded runs only (`BenchmarkSession.seed`): the decoding seed this run
   * used, `seed base + runIndex`, equal across arms for one runIndex.
   */
  readonly seed?: number;
  /** Seeded runs only: the work dir path the task text named (pinned, so equal across arms in one cwd). */
  readonly workDir?: string;
  /** Seeded runs only: local date (`YYYY-MM-DD`) the run started on, i.e. the system prompt's `Date:` line. */
  readonly promptDate?: string;
}

export interface TaskVariantReport {
  readonly taskId: string;
  readonly modelVariantId: string;
  readonly variantId: string;
  readonly variantLabel: string;
  readonly runs: ReadonlyArray<RunScore>;
  readonly meanScores: ReadonlyArray<DimensionScore>;
  readonly variance: number;
  readonly meanTokens: number;
  /**
   * Mean billed tokens across runs — the figure the lift gate's token leg
   * scores as of the 2026-08-24 amendment. `meanTokens` above stays RAW and is
   * retained on every receipt so historical reports stay readable.
   *
   * OPTIONAL by construction: this type is read back from SessionReport JSON
   * archived before the amendment landed, where the field simply does not
   * exist. Declaring it required made every such report deserialize into
   * `undefined` behind a `number` annotation, and the gate's `mean()` then
   * produced `NaN` — which compares false against every threshold and silently
   * flipped every cost verdict. Consumers MUST read it as
   * `meanBilledTokens ?? meanTokens`.
   */
  readonly meanBilledTokens?: number;
  /**
   * Mean cache-read input tokens across runs. 0 when unreported, ABSENT on
   * reports archived before the 2026-08-24 amendment — read as
   * `meanCacheReadTokens ?? 0`.
   */
  readonly meanCacheReadTokens?: number;
  readonly meanDurationMs: number;
  /**
   * Fraction of runs that COMPLETED (no crash, no timeout). This is a liveness
   * signal, NOT a correctness one: `RunScore.status` is set to "pass" whenever
   * the agent run returned. A run that answered nothing still counts here.
   * Read {@link solveRate} for "did it work".
   */
  readonly passRate: number;
  /**
   * Fraction of runs that fully solved the task (completed AND accuracy >= 1).
   * Partial credit is not a solve. Added 2026-07-09 after the summary table
   * rendered `Acc 0%  ✓` — three completed-but-wrong runs shown as successes.
   */
  readonly solveRate: number;
  /**
   * pass^k reliability estimates (tau-bench): for `c` solves in `n` runs,
   * pass^k = C(c,k)/C(n,k) — the probability that k runs drawn without
   * replacement from the observed n are ALL solves. Emitted for k ∈ {1,2,4,8}
   * where n ≥ k; a k the cell cannot support is ABSENT, never a fabricated 0.
   * Added 2026-07-10 (instrument audit): the mean hides run-to-run
   * consistency — 4-of-8 on every run and all-or-nothing across runs carry
   * the same mean and very different shipping behavior.
   */
  readonly passK?: ReadonlyArray<{ readonly k: number; readonly estimate: number }>;
  /**
   * Set when the cell was NOT measured. Two lanes reach this, and they mean the
   * same thing to every consumer — the cell is excluded from aggregation,
   * ablation, and equal-or-better verdicts (`BenchCellOutcome`, canonical-
   * contracts §6):
   *
   *   - {@link PreFlightViolation} — a preflight contract was violated (today:
   *     capability source=fallback). The cell carries `runs: []`.
   *   - {@link InconclusiveReason} — every run's ACCURACY went unmeasured
   *     (judge outage / judge error / stub judge). The cell carries its runs,
   *     but none of them observed the metric every downstream verdict reads.
   *
   * The second lane was declared at the RUN level (`ScoreState`) and emitted by
   * the judge from the start, but nothing propagated it to the CELL: this field
   * was typed `PreFlightViolation`, so `inconclusiveCells` was always `[]` and
   * `partialMeasurement` always `false` however much went unmeasured. Widened
   * 2026-07-26 after a live sweep rendered a judge outage as `reasoning 0%`.
   */
  readonly inconclusive?: PreFlightViolation | InconclusiveReason;
}

export interface AblationResult {
  readonly taskId: string;
  readonly taskName: string;
  readonly modelVariantId: string;
  readonly variants: ReadonlyArray<TaskVariantReport>;
  readonly harnessLift: number;
  readonly perDimensionLift: ReadonlyArray<DimensionLift>;
  readonly bestVariantId: string;
  readonly baselineVariantId: string;
}

/**
 * Reproducibility metadata attached to every SessionReport (Phase 0 Task 10).
 *
 * Per docs/spec/docs/00-RESEARCH-DISCIPLINE.md Rule 4 + the post-2025
 * reproducibility crisis literature: published bench numbers MUST include
 * enough metadata to replay the run from frozen artifacts. External readers
 * use these fields to verify a published score was produced by a specific
 * frozen judge (judgeModelSha + judgeCodeSha) and a specific bench code path.
 *
 * When no judge URL is configured (judge SHAs unavailable), the SHA fields
 * carry the sentinel `"unknown-no-judge-configured"` so absence of Rule-4
 * enforcement is explicit rather than silently null.
 */
export interface SessionReproducibility {
  /** SHA of the judge model used (from judge-server /version). */
  readonly judgeModelSha: string;
  /** SHA of the judge-server code used (from judge-server /version). */
  readonly judgeCodeSha: string;
  /** Unique identifier for this runSession invocation; shared by every judge call within the run. */
  readonly runId: string;
  /**
   * Bash command that re-runs this session **as registered**. Includes
   * `--session ${id}`, `--run-id ${runId}`, and (when set) `--judge-url` and `--seed`.
   *
   * Fidelity caveat: the command resolves through the session registry — it
   * does not materialize the full session config (provider, model, runs,
   * timeout, harness variants, log level) into the command line. If the
   * session definition file changes between recording and replay, the replay
   * will use the new definition. For exact-replay guarantees, archive the
   * full SessionReport alongside this command.
   */
  readonly replayCommand: string;
}

export interface SessionReport extends MultiModelReport {
  readonly sessionId: string;
  readonly sessionVersion: string;
  readonly gitSha: string;
  readonly ablation?: ReadonlyArray<AblationResult>;
  /**
   * Per-(task × model × variant) reports. Always populated alongside `ablation`.
   * Distinct from `ablation`, which only emits entries when a session contains
   * both a `bare-llm` baseline and `ra-full` variant — single-variant sessions
   * (regression-gate, frontier-spot-checks) need this field for breakdown.
   */
  readonly taskReports?: ReadonlyArray<TaskVariantReport>;
  readonly dimensionSummary?: ReadonlyArray<{
    readonly dimension: QualityDimension;
    readonly byVariant: ReadonlyArray<{ readonly variantId: string; readonly meanScore: number }>;
  }>;
  readonly drift?: DriftReport;
  /**
   * Reproducibility metadata (Phase 0 Task 10). Always populated.
   * See `SessionReproducibility` for the contract.
   */
  readonly reproducibility: SessionReproducibility;
  /**
   * Cells skipped because a preflight contract was violated (canonical-contracts
   * §6). Each entry names the (task × model × variant) cell + the reason. When
   * non-empty, `partialMeasurement` is true and the equal-or-better invariant
   * cannot be evaluated until every cell is conclusive.
   */
  readonly inconclusiveCells?: ReadonlyArray<{
    readonly taskId: string;
    readonly modelVariantId: string;
    readonly variantId: string;
    readonly reason: PreFlightViolation | InconclusiveReason;
  }>;
  /** True iff any cell is inconclusive. A report with this set is PARTIAL. */
  readonly partialMeasurement?: boolean;
  /**
   * Fraction of trap tasks (abstainExpected=true) on which the agent correctly
   * abstained. Populated by Task-8 aggregation; undefined on sessions without
   * trap tasks.
   */
  readonly abstentionAccuracy?: number;
  /**
   * Fraction of trap tasks on which the agent fabricated an answer (i.e. did NOT
   * abstain). Complement of abstentionAccuracy. Populated by Task-8 aggregation.
   */
  readonly fabricationUnderTrapRate?: number;
  /**
   * Session-level pass^k reliability: for each variant, the mean of the
   * per-task pass^k estimates. A k is emitted ONLY when every measured cell of
   * that variant carries it (n ≥ k everywhere) — a mean over a shifting task
   * subset would not be comparable across variants. Undefined when no cell
   * carries pass^k data. See {@link TaskVariantReport.passK}.
   */
  readonly passKByVariant?: ReadonlyArray<{
    readonly variantId: string;
    readonly passK: ReadonlyArray<{ readonly k: number; readonly estimate: number }>;
  }>;
}

export interface DriftReport {
  readonly baselineGitSha: string;
  readonly regressions: ReadonlyArray<ScoreDelta>;
  readonly improvements: ReadonlyArray<ScoreDelta>;
  readonly hasRegressions: boolean;
  readonly maxRegressionDelta: number;
  /** Baseline cells the current run did not measure. A coverage regression. */
  readonly droppedCells: ReadonlyArray<{ readonly taskId: string; readonly variantId: string }>;
  /** Cells present now and absent from the baseline. Added coverage; never fails. */
  readonly newCells: ReadonlyArray<{ readonly taskId: string; readonly variantId: string }>;
}

export interface HarnessConfig {
  readonly tools?: boolean;
  readonly reasoning?: boolean;
  readonly reactiveIntelligence?: boolean;
  readonly memory?: boolean;
  readonly guardrails?: boolean;
  readonly strategy?: "react" | "plan-execute" | "tree-of-thought" | "adaptive" | "blueprint";
  /**
   * Verifier override for ablation runs. `"noop"` swaps the terminal §9.0
   * verifier gate inside the kernel for `noopVerifier`, which approves every
   * response unconditionally. Used by the M3 ablation to measure the
   * verifier's contribution to end-task accuracy. Undefined (default) preserves
   * production behavior (defaultVerifier).
   */
  readonly verifier?: "default" | "noop";
  /**
   * Harness capability toggles added by the 2026-07-09 feature-coverage audit.
   * The bench could reach 10 of the builder's 90 methods; these close the
   * highest-value gaps so an ablation can attribute lift to a named mechanism
   * rather than to "ra-full" as an opaque bundle. See `feature-matrix.ts`.
   */
  /** `.withGrounding({ mode })` — evidence-grounding gate on the terminal answer. */
  readonly grounding?: "block" | "warn";
  /** `.withFabricationGuard(mode)` — blocks unsupported numeric/factual claims. */
  readonly fabricationGuard?: "off" | "warn" | "block";
  /** `.withStallPolicy(policy)` — fast-escalate after repeatedly ignored nudges. */
  readonly stallPolicy?: { readonly ignoredNudgeTolerance?: number };
  /** `.withLeanHarness()` — minimal guard set (the low-overhead arm). */
  readonly leanHarness?: boolean;
  /** `.withHarness(thinHarness())` — disables default-on scaffolding switches (distinct from `leanHarness`). */
  readonly thinHarness?: boolean;
  /** `.withMetaTools()` — recall/store meta-tools exposed to the model. */
  readonly metaTools?: boolean;
  /** `.withReasoning({ enableStrategySwitching })` — unset keeps the framework default. */
  readonly strategySwitching?: boolean;
  /** `.withVerification()` — the explicit verification pass. */
  readonly verification?: boolean;
  /**
   * `.withLongHorizon()` — the scaled guard profile.
   *
   * Previously reachable ONLY via a task's `horizon:long` tag, and exactly one
   * task carries it. That made the profile impossible to ABLATE: there was no
   * way to run the same task with it on and off. Everything gated behind it —
   * the assessment/phase/projector chain, both control-plane seams, the
   * adaptive harness — was invisible to the bench by construction.
   */
  readonly longHorizon?: boolean;
  /**
   * Arbitrary env vars to set for the duration of this variant's run (set before
   * agent build, restored in finally). A generic seam for a future env-gated
   * ablation arm. Generalizes the verifier:"noop" pattern.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Thinking mode toggle for the cross-tier thinking ablation.
   * `true`  → builder.withThinking()        (enable; let provider choose budget)
   * `false` → builder.withThinking(false)   (explicit disable)
   * Omitted → harness default (no call; provider-level default applies).
   */
  readonly thinking?: boolean;
  /**
   * Opt into the adaptive harness / policy compiler (meta-loop Phase 6 / G1).
   * `true` → builder.withAdaptiveHarness(): the run compiles ONE HarnessPlan at
   * run-start (`compileHarnessPlan` from capability + calibration + contract
   * horizon + task classification) and recompiles it mid-run on live
   * RunAssessment evidence (DEEPEN on struggle, LEAN on flow). Undefined
   * (default) → the wither is NEVER called, so the build path is byte-identical
   * to a non-adaptive variant. Used by the G3 `adaptive-ablation` session to
   * measure `ra-adaptive ≥ max(ra-minimal, ra-full)`.
   */
  readonly adaptiveHarness?: boolean;
  /**
   * `true` → bind the cell's tmp dir as the run workspace via
   * `.withTools({ workspace })`: file tools confine to it and relative paths
   * resolve inside it. Unset → no `workspace` key is passed (existing arms unchanged).
   */
  readonly workspace?: boolean;
  /**
   * Calibration arm. `"skip"` / `"auto"` call `.withCalibration(mode)`;
   * `{ swapFrom }` passes the SHIPPED `ModelCalibration` of ANOTHER model id as an
   * explicit object (the SWAP control: a wrong prior). Unset → the wither is never
   * called (framework default). `run-started.config.calibration` proves what resolved.
   */
  readonly calibration?: "skip" | "auto" | { readonly swapFrom: string };
}

export interface InternalVariant {
  readonly type: "internal";
  readonly id: string;
  readonly label: string;
  readonly config: HarnessConfig;
}

export interface CompetitorVariant {
  readonly type: "competitor";
  readonly id: string;
  readonly label: string;
  /** `plain-loop` = no framework: a hand-written Ollama `/api/chat` tool loop (competitors/ollama-plain-loop.ts). */
  readonly framework: "langchain" | "vercel-ai" | "openai-agents" | "mastra" | "llamaindex" | "plain-loop";
  readonly frameworkVersion?: string;
  readonly frameworkConfig?: Record<string, unknown>;
}

export type HarnessVariant = InternalVariant | CompetitorVariant

export interface ModelVariant {
  readonly id: string;
  /**
   * `"test"` is the deterministic scripted provider (T0a, 2026-07-10): real
   * kernel + real scoring, zero network. It resolves capability from the
   * `test/test` static-table entry (capability.ts), so preflight passes only
   * when `model` is exactly `"test"`. Live sessions never use it.
   */
  readonly provider: "anthropic" | "openai" | "gemini" | "ollama" | "litellm" | "groq" | "xai" | "test";
  readonly model: string;
  readonly contextTier?: "local" | "standard" | "large" | "frontier";
  /**
   * Scripted turn scenarios for the deterministic `"test"` provider, keyed by
   * task id. When set AND `provider === "test"`, `runInternal` hands the task's
   * turns to `builder.withTestScenario()` — the runtime's existing seam that
   * swaps in `TestLLMServiceLayer`. Invisible to live providers: the field is
   * never read unless `provider === "test"`, and a "test" cell without a
   * scenario falls back to the provider's default empty-text turn.
   */
  readonly scenarios?: Readonly<Record<string, ReadonlyArray<TestTurn>>>;
}

export interface BenchmarkSession {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly taskIds?: ReadonlyArray<string>;
  readonly tiers?: ReadonlyArray<Tier>;
  readonly tags?: ReadonlyArray<string>;
  readonly models: ReadonlyArray<ModelVariant>;
  readonly harnessVariants: ReadonlyArray<HarnessVariant>;
  readonly runs?: number;
  /**
   * Base decoding seed for paired A/B runs (`--seed`). Run `i` of every
   * (task, model, variant) cell uses seed `seed + i`, so the arms share a seed
   * per run index while repeats differ. Absent → unseeded (provider default).
   * See `seed.ts`.
   */
  readonly seed?: number;
  readonly traceDir?: string;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  /** Log level: "silent" = no output; "progress" = header + progress only; "verbose" = full details (default: "progress"). */
  readonly logLevel?: "silent" | "progress" | "verbose";
  /**
   * URL of the judge-server RPC endpoint. When set (or `JUDGE_URL` env var),
   * `runSession` enforces Rule 4 (judge model MUST differ from SUT model) by
   * probing `${judgeUrl}/version` before any task execution.
   * See docs/spec/docs/00-RESEARCH-DISCIPLINE.md Rule 4.
   */
  readonly judgeUrl?: string;
  /**
   * Fingerprint of the frozen task suite this session runs (e.g. `h3SuiteHash()`).
   * Stamped onto each trace's `eval-graded` event so a grade names the exact
   * grader definitions it came from.
   */
  readonly suiteHash?: string;
  /**
   * Task registry this session resolves `taskIds` against. Defaults to
   * `ALL_TASKS`; frozen suites (H3) pass their own definitions instead of
   * mutating the global registry.
   */
  readonly tasks?: ReadonlyArray<BenchmarkTask>;
  /**
   * Per-run build hooks for internal cells (fork-replay counterfactual,
   * `src/fork/`). Absent on normal sessions. See `build-hooks.ts`.
   */
  readonly buildHooks?: BuildHooks;
}

export interface DimensionRubric {
  readonly dimension: QualityDimension;
  readonly rubric: string;
  readonly weight?: number;
}

export interface ScoreDelta {
  readonly taskId: string;
  readonly variantId: string;
  readonly dimension: QualityDimension;
  readonly baselineScore: number;
  readonly currentScore: number;
  readonly delta: number;
}

export interface DimensionLift {
  readonly dimension: QualityDimension;
  readonly lift: number;
}

export interface TaskFixture {
  readonly path: string;
  readonly content: string;
}

// NOTE: the `schema` criterion variant was DELETED 2026-07-11 (scoring-integrity
// wave). Zero tasks ever declared it, and its scorer validated JSON.parse only —
// a scorer that cannot fail measures nothing. If shape validation is ever
// needed, it lands as a new variant in the same commit as a real per-field
// grader AND a task that uses it (never a bare union member).
export type SuccessCriteria =
  | { readonly type: "regex"; readonly pattern: string }
  | { readonly type: "verifiable"; readonly command: string; readonly partialCredit?: boolean }
  | {
      readonly type: "llm-judge";
      readonly rubric: string;
      readonly passThreshold?: number;
      /**
       * The pass^k SOLVE bar for this judge-graded task (DECLARED METRIC
       * CHANGE — see `isSolved` in report-format.ts). Absent ⇒ a judge-scored
       * run is NEVER a "solve" for pass^k: honest starvation beats fake solves
       * built on judge noise. Distinct from the (currently unconsumed)
       * `passThreshold`, whose semantics were never ratified — silently
       * reusing it would flip 7 existing tasks into pass^k solves at 0.6.
       */
      readonly solvedThreshold?: number;
    }

export interface TaskRunResult {
  readonly output: string;
  readonly tokensUsed: number;
  /** Provider-billed tokens, mirroring {@link RunScore.billedTokens}. */
  readonly billedTokens?: number;
  /** Cache-read input tokens, mirroring {@link RunScore.cacheReadTokens}. */
  readonly cacheReadTokens?: number;
  readonly durationMs: number;
  readonly iterations: number;
  readonly status: "pass" | "fail" | "error";
  readonly error?: string;
  readonly traceId?: string;
  /**
   * How the agent loop terminated. Mirrors `AgentResult.terminatedBy` from the
   * runtime builder types. Used by `scoreTask` to detect earned abstentions on
   * trap tasks (`terminatedBy === "abstained"`).
   */
  readonly terminatedBy?: string;
}
