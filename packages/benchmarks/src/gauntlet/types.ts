/**
 * Shared types and constants for the Path C Wave 8b Dual-Surface Chaos & Cortex Gauntlet.
 */
import { Data } from "effect";
import type { TraceLintCluster, TraceLintClusterSummary, TraceLintReport } from "@reactive-agents/trace";
import type { ScenarioId } from "../spikes/catalyst-reality/types.js";

/** Tagged error raised by the Dual-Surface Chaos & Cortex Gauntlet. */
export class GauntletError extends Data.TaggedError("GauntletError")<{
  readonly message: string;
}> {}

/**
 * Extract a human-readable message from an unknown thrown value using
 * structural property inspection.
 */
export function errorMessage(err: unknown): string {
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof err.message === "string"
  ) {
    return err.message;
  }
  return String(err);
}

/** Execution surface for a Gauntlet cell. */
export type GauntletSurface = "sdk" | "cortex";

/** Surface selector accepted by CLI and programmatic runner. */
export type GauntletSurfaceSelection = GauntletSurface | "both";

/** Pre-configured local Ollama model tiers. */
export type GauntletTier = "B" | "C";

/** Identifiers of the 7 local deterministic Chaos Fixtures. */
export type ChaosFixtureId =
  | "chaos-large-stdout"
  | "chaos-http-429"
  | "chaos-parallel-fetch"
  | "chaos-shell-repair"
  | "chaos-policy-refusal"
  | "messy-github-commits-120kb"
  | "messy-api-jq-scratch-agg";

/** Task identifier union across Chaos Fixtures and Catalyst Reality scenarios. */
export type GauntletTaskId = ChaosFixtureId | ScenarioId;

/** Category of a Gauntlet task. */
export type GauntletTaskKind = "chaos" | "reality";

/** Tool posture required by a task on the Cortex surface. */
export type GauntletToolPosture = "auto" | "read-only";

/** Tier B default local Ollama models (fast daily matrix). */
export const TIER_B_MODELS: readonly string[] = [
  "qwen3:4b",
  "mimo-v2.6:latest",
  "cogito:8b",
  "qwen3:14b",
];

/** Additional local Ollama models included in Tier C (broad weekly matrix). */
export const TIER_C_EXTRA_MODELS: readonly string[] = [
  "gemma4:12b",
  "llama3.1:latest",
  "qwen2.5:14b",
  "granite4:tiny-h",
];

/** Tier C full local Ollama matrix (`TIER_B_MODELS` + `TIER_C_EXTRA_MODELS`). */
export const TIER_C_MODELS: readonly string[] = [
  ...TIER_B_MODELS,
  ...TIER_C_EXTRA_MODELS,
];

/** Cloud providers refused unless `--allow-cloud` is explicitly passed. */
export const CLOUD_PROVIDERS: ReadonlySet<string> = new Set([
  "anthropic",
  "openai",
  "gemini",
  "litellm",
]);

/** Environment variables that indicate cloud API keys are present. */
export const CLOUD_API_KEY_ENV_VARS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
];

import type { ModelVariant } from "../types.js";

/** Supported provider names matching `ModelVariant["provider"]`. */
export type GauntletProvider = ModelVariant["provider"];

/** Resolved model specification for a Gauntlet run. */
export interface GauntletModelSpec {
  readonly id: string;
  readonly provider: GauntletProvider;
  readonly model: string;
  readonly numCtx?: number;
  readonly ollamaKeepAlive?: string;
}

/** Task descriptor resolved from `--tasks all|chaos|reality|<csv>`. */
export interface GauntletTaskDescriptor {
  readonly id: GauntletTaskId;
  readonly kind: GauntletTaskKind;
  readonly name: string;
  readonly toolPosture: GauntletToolPosture;
}

/** Deterministic grading result returned by a Chaos Fixture. */
export interface ChaosGradeResult {
  readonly solved: boolean;
  readonly accuracy: number;
  readonly details: string;
}

/** Telemetry extracted per cell from run score, trace events, and trace lint report. */
export interface GauntletCellTelemetry {
  readonly acc: number;
  readonly clean: boolean;
  readonly lintErrors: number;
  readonly lintWarns: number;
  readonly turn0Tools: number | null;
  readonly turn0PromptTokens: number | null;
  readonly prefixHashes: readonly string[];
  readonly childPrefixHashes?: readonly string[];
  readonly utilityCalls: number;
  readonly tokens: number;
  readonly billedTokens: number | null;
  readonly durationMs: number;
}

/** Result of executing one `(surface, model, task)` cell. */
export interface GauntletCellResult {
  readonly surface: GauntletSurface;
  readonly model: string;
  readonly provider: string;
  readonly taskId: GauntletTaskId;
  readonly taskKind: GauntletTaskKind;
  readonly solved: boolean;
  readonly status: string;
  readonly error: string | null;
  readonly output: string;
  readonly gradeDetails: string;
  readonly traceFile: string | null;
  readonly lintReport: TraceLintReport;
  readonly telemetry: GauntletCellTelemetry;
}

/** Pooled metrics for a slice of cells (overall, by surface, or by model). */
export interface GauntletSliceStats {
  readonly totalCells: number;
  readonly solvedCells: number;
  readonly accMean: number | null;
  readonly cleanPct: number | null;
  readonly lintFreePct: number | null;
  readonly btps: number | null;
  readonly sps: number | null;
}

/** Cohort-wide Gauntlet summary with leak audit and ranked lint clusters. */
export interface GauntletSummary extends GauntletSliceStats {
  readonly leakedTraces: number;
  readonly leakedFiles: readonly string[];
  readonly foreignTraceFiles: readonly string[];
  readonly topClusters: readonly TraceLintCluster[];
  readonly clusterSummary: TraceLintClusterSummary;
  readonly bySurface: Readonly<Record<string, GauntletSliceStats>>;
  readonly byModel: Readonly<Record<string, GauntletSliceStats>>;
}

/** Complete structured JSON report produced by {@link runGauntlet}. */
export interface GauntletReport {
  readonly version: "1.0.0";
  readonly dryRun: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly surfaces: readonly GauntletSurface[];
  readonly models: readonly GauntletModelSpec[];
  readonly tasks: readonly GauntletTaskDescriptor[];
  readonly cells: readonly GauntletCellResult[];
  readonly summary: GauntletSummary;
}

/** Options for {@link runGauntlet}. */
export interface GauntletOptions {
  /** Which surface(s) to execute (`sdk`, `cortex`, or `both`). Defaults to `"both"`. */
  readonly surface?: GauntletSurfaceSelection;
  /** Model tier (`"B"` or `"C"`), used when `models` is not provided. Defaults to `"B"`. */
  readonly tier?: GauntletTier;
  /** Explicit models (`provider/model` or bare Ollama model names). Overrides `tier`. */
  readonly models?: readonly string[];
  /** Task selector: `"all"`, `"chaos"`, `"reality"`, or comma-separated task IDs. Defaults to `"all"`. */
  readonly tasks?: string;
  /** Optional absolute path to write the structured JSON report. */
  readonly outPath?: string;
  /** Optional absolute path to write the rendered Markdown scorecard. */
  readonly markdownOutPath?: string;
  /** Optional directory where collected trace JSONL files are copied. */
  readonly traceRoot?: string;
  /** Explicitly opt in to cloud providers / cloud API keys. Defaults to `false`. */
  readonly allowCloud?: boolean;
  /** Run `ollama stop <model>` between models when running live Ollama. Defaults to `true`. */
  readonly stopBetweenModels?: boolean;
  /** Plan the matrix without running any cells or booting Cortex. Defaults to `false`. */
  readonly dryRun?: boolean;
  /** Per-cell timeout in milliseconds. Defaults to `180_000`. */
  readonly timeoutMs?: number;
  /** Cortex boot timeout in milliseconds. Defaults to `20_000`. */
  readonly cortexBootTimeoutMs?: number;
  /** Optional repo root override (for tests or custom layouts). */
  readonly repoRoot?: string;
  /** Optional environment map override (for cloud-refusal tests). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}
