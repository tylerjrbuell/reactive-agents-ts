// File: src/bfcl/types.ts
//
// Effect Schema types, tagged errors, and provenance constants for the pinned
// BFCL v4 (Berkeley Function Calling Leaderboard) subset adapter.
//
// HONEST-CLAIMS LAW: every receipt records the exact upstream commit SHA,
// vendored file checksums, executed runIds, and deterministic pass/fail grades.
// No result is extrapolated, fabricated, or silently coerced to 0%.
import { Data, Schema } from "effect";

/** Upstream GitHub repository for BFCL v4. */
export const BFCL_UPSTREAM_REPO = "https://github.com/ShishirPatil/gorilla";

/** Pinned upstream commit SHA for the vendored BFCL v4 JSONL subset. */
export const BFCL_UPSTREAM_COMMIT = "6ea57973c7a6097fd7c5915698c54c17c5b1b6c8";

/** License of the vendored BFCL v4 dataset files. */
export const BFCL_LICENSE = "Apache-2.0";

/** BFCL v4 categories included in this vendored subset. */
export const BFCL_CATEGORIES = ["simple_python", "multiple", "irrelevance"] as const;

/** Schema for a supported BFCL v4 category. */
export const BfclCategorySchema = Schema.Literal(...BFCL_CATEGORIES);
export type BfclCategory = typeof BfclCategorySchema.Type;

/** Failure of any BFCL step: invalid args, checksum mismatch, corrupt data, or execution error. */
export class BfclError extends Data.TaggedError("BfclError")<{
  readonly message: string;
}> {}

/** Raw chat message inside a BFCL v4 `question` turn. */
export const BfclMessageSchema = Schema.Struct({
  role: Schema.String,
  content: Schema.String,
});
export type BfclMessage = typeof BfclMessageSchema.Type;

/** Raw BFCL v4 function schema declaration. */
export const BfclFunctionSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  parameters: Schema.Struct({
    type: Schema.String,
    properties: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
    required: Schema.optional(Schema.Array(Schema.String)),
  }),
});
export type BfclFunction = typeof BfclFunctionSchema.Type;

/** One raw row from a BFCL v4 question JSONL file. */
export const BfclRawTaskSchema = Schema.Struct({
  id: Schema.String,
  question: Schema.Array(Schema.Array(BfclMessageSchema)),
  function: Schema.Array(BfclFunctionSchema),
});
export type BfclRawTask = typeof BfclRawTaskSchema.Type;

/**
 * One ground-truth entry from `possible_answer/*.json`.
 * Shape: `{ [functionName]: { [paramName]: allowedValues[] } }`.
 */
export const BfclGroundTruthCallSchema = Schema.Record({
  key: Schema.String,
  value: Schema.Record({
    key: Schema.String,
    value: Schema.Array(Schema.Unknown),
  }),
});
export type BfclGroundTruthCall = typeof BfclGroundTruthCallSchema.Type;

/** One raw row from a BFCL v4 `possible_answer/*.json` file. */
export const BfclRawAnswerSchema = Schema.Struct({
  id: Schema.String,
  ground_truth: Schema.Array(BfclGroundTruthCallSchema),
});
export type BfclRawAnswer = typeof BfclRawAnswerSchema.Type;

/** A hydrated BFCL v4 task ready for execution and deterministic grading. */
export interface BfclTask {
  readonly id: string;
  readonly category: BfclCategory;
  readonly prompt: string;
  readonly functions: readonly BfclFunction[];
  /** Expected function calls (empty for `irrelevance`). */
  readonly groundTruth: readonly BfclGroundTruthCall[];
}

/** One tool invocation captured directly from the agent's tool handler. */
export const BfclToolCallSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
});
export type BfclToolCall = typeof BfclToolCallSchema.Type;

/** Deterministic grading verdict for a single BFCL task run. */
export const BfclGradeResultSchema = Schema.Struct({
  passed: Schema.Boolean,
  reason: Schema.String,
  expectedCount: Schema.Number,
  actualCount: Schema.Number,
});
export type BfclGradeResult = typeof BfclGradeResultSchema.Type;

/** Result of running and grading one BFCL task on one model. */
export const BfclTaskResultSchema = Schema.Struct({
  taskId: Schema.String,
  category: BfclCategorySchema,
  runId: Schema.String,
  passed: Schema.Boolean,
  reason: Schema.String,
  durationMs: Schema.Number,
  tokensUsed: Schema.Number,
  timedOut: Schema.optional(Schema.Boolean),
  actualCalls: Schema.Array(BfclToolCallSchema),
});
export type BfclTaskResult = typeof BfclTaskResultSchema.Type;

/** Aggregated summary for one category on one model. */
export const BfclCategorySummarySchema = Schema.Struct({
  category: BfclCategorySchema,
  passed: Schema.Number,
  total: Schema.Number,
  passRate: Schema.Number,
});
export type BfclCategorySummary = typeof BfclCategorySummarySchema.Type;

/** Aggregated results for one model across the vendored BFCL v4 subset. */
export const BfclModelReceiptSchema = Schema.Struct({
  modelId: Schema.String,
  provider: Schema.String,
  passed: Schema.Number,
  total: Schema.Number,
  passRate: Schema.Number,
  meanDurationMs: Schema.Number,
  measuredAt: Schema.String,
  gitSha: Schema.String,
  gitDirty: Schema.optional(Schema.Boolean),
  categories: Schema.Array(BfclCategorySummarySchema),
  results: Schema.Array(BfclTaskResultSchema),
});
export type BfclModelReceipt = typeof BfclModelReceiptSchema.Type;

/** Provenance block pinning the exact vendored BFCL v4 dataset. */
export const BfclProvenanceSchema = Schema.Struct({
  upstreamRepo: Schema.String,
  upstreamCommit: Schema.String,
  license: Schema.String,
  checksumsFile: Schema.String,
  categories: Schema.Array(BfclCategorySchema),
  tasksPerCategory: Schema.Record({ key: Schema.String, value: Schema.Number }),
  totalTasks: Schema.Number,
});
export type BfclProvenance = typeof BfclProvenanceSchema.Type;

/** Committed receipt file (`packages/benchmarks/results/bfcl-receipt.json`). */
export const BfclReceiptSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  generatedAt: Schema.String,
  date: Schema.String,
  gitSha: Schema.String,
  frameworkVersion: Schema.String,
  provenance: BfclProvenanceSchema,
  models: Schema.Array(BfclModelReceiptSchema),
});
export type BfclReceipt = typeof BfclReceiptSchema.Type;
