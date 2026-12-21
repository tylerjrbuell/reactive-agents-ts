import { Schema } from "effect";
import { FieldCheckSchema } from "./structured-expectation.js";
import type { CaseVerdict } from "./rubric.js";

/**
 * Canonical expectation vocabulary shared by `@reactive-agents/eval` and
 * Cortex Evals (C4: One Instrument). Covers every deterministic check plus
 * rubric judgments and JSON-Schema structured output validation.
 */

export const MAX_EXPECTATIONS = 20;
export const MAX_EXPECTATION_TEXT = 4_000;
export const MAX_REGEX_LENGTH = 500;

export const EXPECTATION_KINDS = [
  "includes",
  "excludes",
  "output-equals",
  "regex",
  "tool-called",
  "tool-not-called",
  "max-iterations",
  "max-cost-usd",
  "rubric",
  "structured-output",
] as const;

export type ExpectationKind = (typeof EXPECTATION_KINDS)[number];

export const ExpectationSchema = Schema.Union(
  Schema.Struct({
    kind: Schema.Literal("output-equals"),
    value: Schema.String,
    caseInsensitive: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("includes"),
    value: Schema.String,
    caseInsensitive: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("excludes"),
    value: Schema.String,
    caseInsensitive: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("regex"),
    pattern: Schema.String,
    flags: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("tool-called"),
    tool: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("tool-not-called"),
    tool: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("max-iterations"),
    value: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("max-cost-usd"),
    value: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("rubric"),
    criterion: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("structured-output"),
    jsonSchema: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
    fields: Schema.optional(Schema.Unknown),
    checks: Schema.optional(Schema.Array(FieldCheckSchema)),
    numericTolerance: Schema.optional(Schema.Number),
  }),
);
export type Expectation = typeof ExpectationSchema.Type;

/** Facts about a finished run offered to the canonical expectation grader. */
export interface ExpectationRunFacts {
  /** The run's final answer text (`""` when it produced none). */
  readonly output: string;
  /** Optional pre-parsed structured output value emitted by the runner. */
  readonly structuredOutput?: unknown;
  /** Tool names called during the run, in order (duplicates preserved). */
  readonly toolsCalled: readonly string[];
  /** Number of reasoning iterations / steps executed. */
  readonly iterations: number;
  /** Total billed cost in USD. */
  readonly costUsd: number;
  /** False when any model call lacked a known price so `costUsd` is a lower bound. */
  readonly costComplete: boolean;
  /** Whether the run asked the user a question. */
  readonly askedUser?: boolean;
}

export type ExpectationCheckVerdict = CaseVerdict | "skipped";

export interface ExpectationCheckResult {
  readonly expectation: Expectation;
  readonly verdict: ExpectationCheckVerdict;
  readonly detail: string;
}

export interface ExpectationRubricAnswer {
  readonly verdict: CaseVerdict;
  readonly reason: string;
  readonly costUsd?: number;
}

export type ExpectationRubricJudge = (input: {
  readonly task: string;
  readonly output: string;
  readonly criterion: string;
}) => Promise<ExpectationRubricAnswer>;

export interface ExpectationCaseGrade {
  readonly verdict: CaseVerdict;
  readonly checks: readonly ExpectationCheckResult[];
  /** Cost of rubric judge calls (0 when none ran). */
  readonly judgeCostUsd: number;
}

export type ExpectationsParseResult =
  | { readonly ok: true; readonly expectations: readonly Expectation[] }
  | { readonly ok: false; readonly error: string };
