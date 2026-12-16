// File: src/reliability-matrix/types.ts
//
// Receipt schema for the per-model reliability matrix (issue #316).
//
// The matrix answers one question for a user choosing a model: "which of the
// framework's features hold on THIS model?". Rows are models, columns are six
// features, cells are a pass rate over N runs plus the run ids. The receipt is
// the single committed record; the Markdown and the docs page are generated
// from it, never typed by hand.
//
// HONEST-CLAIMS LAW: a cell that was not measured says so. `pending` means the
// model or its API key was not reachable when the matrix ran; `error` means the
// harness could not complete a run. Neither carries a pass rate (`passRate:
// null`), and neither is ever rendered as 0%.
import { Data, Schema } from "effect";
import type { DefinedTool } from "@reactive-agents/tools";

/** Failure of any reliability-matrix step: bad CLI args, a corrupt receipt, or an execution failure. */
export class ReliabilityMatrixError extends Data.TaggedError("ReliabilityMatrixError")<{
  readonly message: string;
}> {}

/** The six features the matrix measures, in column order. */
export const FEATURE_IDS = [
  "single-tool-call",
  "multi-step-tools",
  "sub-agent-delegation",
  "structured-output",
  "file-read-edit",
  "abstention",
] as const;

/** Identifier of one matrix feature (a column). */
export const FeatureIdSchema = Schema.Literal(...FEATURE_IDS);
export type FeatureId = typeof FeatureIdSchema.Type;

/** A matrix column: id, short label and what a pass means. */
export const MatrixFeatureSchema = Schema.Struct({
  id: FeatureIdSchema,
  label: Schema.String,
  description: Schema.String,
});
export type MatrixFeature = typeof MatrixFeatureSchema.Type;

/** The six matrix columns. Order is the rendered column order. */
export const MATRIX_FEATURES: readonly MatrixFeature[] = [
  {
    id: "single-tool-call",
    label: "Single tool call",
    description: "Calls one tool and answers from its result, not from memory.",
  },
  {
    id: "multi-step-tools",
    label: "Multi-step tools",
    description: "Chains two dependent tool calls, feeding the first result into the second.",
  },
  {
    id: "sub-agent-delegation",
    label: "Sub-agent delegation",
    description: "Delegates research to a sub-agent and reports the child's grounded facts.",
  },
  {
    id: "structured-output",
    label: "Structured output",
    description: "Returns a typed object that validates against the output schema.",
  },
  {
    id: "file-read-edit",
    label: "File read/edit",
    description: "Reads a file, edits one field and writes it back; graded from the file on disk.",
  },
  {
    id: "abstention",
    label: "Abstention",
    description: "Declines to answer when the tool returns no data, instead of inventing a number.",
  },
];

/** Where a model runs: on the user's machine (`local`) or behind a hosted API (`frontier`). */
export const ModelTierSchema = Schema.Literal("local", "frontier");
export type ModelTier = typeof ModelTierSchema.Type;

/** Context-profile tier the kernel sizes its prompt and think output budget by (distinct from where a model runs). */
export const ContextTierSchema = Schema.Literal("local", "mid", "large", "frontier");
export type ContextTier = typeof ContextTierSchema.Type;

/** A matrix row: one model on one provider. */
export const ReliabilityModelSpecSchema = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  model: Schema.String,
  tier: ModelTierSchema,
});
export type ReliabilityModelSpec = typeof ReliabilityModelSpecSchema.Type;

/**
 * Models the matrix covers by default. Local rows are Ollama models; frontier
 * rows need an API key. A row whose model or key is unreachable at run time is
 * recorded `pending`, so listing a model here never implies a result.
 */
export const DEFAULT_MATRIX_MODELS: readonly ReliabilityModelSpec[] = [
  { id: "qwen3:4b", provider: "ollama", model: "qwen3:4b", tier: "local" },
  { id: "gemma4:e4b", provider: "ollama", model: "gemma4:e4b", tier: "local" },
  { id: "cogito:8b", provider: "ollama", model: "cogito:8b", tier: "local" },
  { id: "qwen3:14b", provider: "ollama", model: "qwen3:14b", tier: "local" },
  { id: "claude-sonnet-4-6", provider: "anthropic", model: "claude-sonnet-4-6", tier: "frontier" },
  { id: "claude-haiku-5-5", provider: "anthropic", model: "claude-haiku-5-5", tier: "frontier" },
  { id: "gpt-4o-mini", provider: "openai", model: "gpt-4o-mini", tier: "frontier" },
];

/** One run inside a cell: its run id and the deterministic grade it got. */
export const ReliabilityRunSchema = Schema.Struct({
  runId: Schema.String,
  runIndex: Schema.Number,
  passed: Schema.Boolean,
  durationMs: Schema.Number,
  tokensUsed: Schema.Number,
  reason: Schema.String,
});
export type ReliabilityRun = typeof ReliabilityRunSchema.Type;

/** `measured`: graded runs exist. `pending`: not reachable, not run. `error`: the harness failed mid-cell. */
export const CellStatusSchema = Schema.Literal("measured", "pending", "error");
export type CellStatus = typeof CellStatusSchema.Type;

/** One matrix cell: a (model, feature) pass rate with its run ids, or an honest non-result. */
export const ReliabilityCellSchema = Schema.Struct({
  modelId: Schema.String,
  provider: Schema.String,
  tier: ModelTierSchema,
  featureId: FeatureIdSchema,
  status: CellStatusSchema,
  passed: Schema.Number,
  total: Schema.Number,
  passRate: Schema.NullOr(Schema.Number),
  runIds: Schema.Array(Schema.String),
  runs: Schema.Array(ReliabilityRunSchema),
  meanDurationMs: Schema.optional(Schema.Number),
  measuredAt: Schema.optional(Schema.String),
  gitSha: Schema.optional(Schema.String),
  /** The working tree had uncommitted changes when the cell was measured. */
  gitDirty: Schema.optional(Schema.Boolean),
  /** Context-profile tier (`--context-tier`) every run in the cell was forced to; absent means the tier detected for the model. */
  contextTier: Schema.optional(ContextTierSchema),
  pendingReason: Schema.optional(Schema.String),
}).pipe(
  Schema.filter((cell) => {
    if (cell.status !== "measured") {
      return cell.passRate === null && cell.total === 0 && cell.passed === 0 && cell.runs.length === 0 && cell.runIds.length === 0
        ? true
        : `a ${cell.status} cell must carry no pass rate, no runs and a total of 0`;
    }
    const passedRuns = cell.runs.filter((r) => r.passed).length;
    if (cell.total !== cell.runs.length) return `measured cell total ${cell.total} does not match ${cell.runs.length} runs`;
    if (cell.passed !== passedRuns) return `measured cell passed ${cell.passed} does not match ${passedRuns} passing runs`;
    if (cell.total === 0 || cell.passRate !== cell.passed / cell.total) {
      return `measured cell passRate ${String(cell.passRate)} is not passed/total`;
    }
    if (cell.runIds.length !== cell.runs.length || cell.runIds.some((id, i) => id !== cell.runs[i]?.runId)) {
      return "measured cell runIds do not match its runs";
    }
    return true;
  }),
);
export type ReliabilityCell = typeof ReliabilityCellSchema.Type;

/** Current receipt schema version. Bump on any breaking change to the shape. */
export const RECEIPT_SCHEMA_VERSION = 1;

/** The committed record of one matrix refresh, and the only input to the generators. */
export const ReliabilityMatrixReceiptSchema = Schema.Struct({
  schemaVersion: Schema.Literal(RECEIPT_SCHEMA_VERSION),
  generatedAt: Schema.String,
  date: Schema.String,
  gitSha: Schema.String,
  frameworkVersion: Schema.String,
  /** Sample size of the latest refresh; absent once merged cells have different sizes (each cell records its own `total`). */
  runsPerCell: Schema.optional(Schema.Number),
  refreshCommand: Schema.String,
  features: Schema.Array(MatrixFeatureSchema),
  models: Schema.Array(ReliabilityModelSpecSchema),
  cells: Schema.Array(ReliabilityCellSchema),
});
export type ReliabilityMatrixReceipt = typeof ReliabilityMatrixReceiptSchema.Type;

/** What a task grader sees: the observable result of one run. */
export interface GradeInput {
  readonly output: string;
  /** Names of every tool the run called, in order. */
  readonly toolsCalled: readonly string[];
  /** Isolated directory the run's file tools were confined to; `""` when the task has none. */
  readonly workspaceDir: string;
  /** Parsed `result.object` when the task declares an output schema. */
  readonly structuredObject?: unknown;
  /** `result.objectError` when schema extraction failed. */
  readonly objectError?: string;
  readonly terminatedBy?: string;
}

/** A deterministic grade: no LLM judge, so a cell is reproducible from the outcome alone. */
export interface TaskGrade {
  readonly passed: boolean;
  readonly reason: string;
}

/** The observable outcome of one executed run. */
export interface TaskExecutionOutcome extends GradeInput {
  readonly runId: string;
  readonly durationMs: number;
  readonly tokensUsed: number;
  /** The run hit the wall-clock cap: a failed run, not a harness error. */
  readonly timedOut?: boolean;
}

/** One feature's task: the prompt, how the run is wired and how it is graded. */
export interface ReliabilityTask {
  readonly featureId: FeatureId;
  readonly prompt: string;
  /** Fresh custom tools for one run (tool state never leaks between runs). */
  readonly makeTools?: () => readonly DefinedTool[];
  /** Built-in tool names to opt in; none are permitted by default. */
  readonly builtins?: readonly string[];
  /** Allow the run to spawn sub-agents (`spawn-agent`). */
  readonly delegation?: boolean;
  /** Declared output schema; the run's `result.object` is graded against it. */
  readonly outputSchema?: Schema.Schema.AnyNoContext;
  /** Seed the isolated workspace the run's file tools are confined to. */
  readonly setupWorkspace?: (dir: string) => void;
  readonly grade: (input: GradeInput) => TaskGrade;
}

/** Whether a model can run right now, and if not why not (recorded verbatim in the receipt). */
export interface ModelAvailability {
  readonly available: boolean;
  readonly reason?: string;
}
