import { Schema } from "effect";

/**
 * Deterministic expectations about how a run behaved and what its final
 * text says. Graded from data by `gradeBehavior` and `gradeText`, never by a
 * judge (golden rule 5).
 */

/**
 * How the run is expected to behave. Each declared field is one check. A
 * field whose fact the runner did not report (`SuiteAgentRunner` returned no
 * `toolsCalled`, no `metrics.stepsExecuted`, ...) grades `inconclusive`,
 * never a guessed pass.
 */
export const ExpectedBehaviorSchema = Schema.Struct({
  /** A tool the run must call at least once (exact tool name). */
  shouldUseTool: Schema.optional(Schema.String),
  /** A tool the run must not call at all (exact tool name). */
  shouldNotUseTool: Schema.optional(Schema.String),
  /** Whether the run must (true) or must not (false) ask the user. Needs the runner's `askedUser`. */
  shouldAskUser: Schema.optional(Schema.Boolean),
  /** Most steps the run may take (inclusive). Compared with `metrics.stepsExecuted`. */
  maxSteps: Schema.optional(Schema.Number),
  /** Most the run may cost, in USD (inclusive). Compared with `metrics.costUsd`. */
  maxCost: Schema.optional(Schema.Number),
});
export type ExpectedBehavior = typeof ExpectedBehaviorSchema.Type;

/** One free-text check over the run's `actualOutput`. */
export const TextCheckSchema = Schema.Union(
  /** The trimmed output equals `value` (trimmed). */
  Schema.Struct({ kind: Schema.Literal("equals"), value: Schema.String, caseInsensitive: Schema.optional(Schema.Boolean) }),
  /** The output contains `value`. */
  Schema.Struct({ kind: Schema.Literal("contains"), value: Schema.String, caseInsensitive: Schema.optional(Schema.Boolean) }),
  /** The output does not contain `value`. */
  Schema.Struct({ kind: Schema.Literal("not-contains"), value: Schema.String, caseInsensitive: Schema.optional(Schema.Boolean) }),
  /** The output matches the regular expression `pattern` (with `flags`). An invalid pattern grades `inconclusive`. */
  Schema.Struct({ kind: Schema.Literal("matches"), pattern: Schema.String, flags: Schema.optional(Schema.String) }),
);
export type TextCheck = typeof TextCheckSchema.Type;

/**
 * Facts about a finished run that `gradeBehavior` reads. Every field is
 * optional: a fact that is absent makes the checks that need it
 * `inconclusive`.
 */
export interface BehaviorFacts {
  /** Tool names the run called, in order (duplicates kept). */
  readonly toolsCalled?: readonly string[];
  /** Steps the run took. */
  readonly steps?: number;
  /** What the run cost, in USD. */
  readonly costUsd?: number;
  /**
   * False when a model call had no known price, so `costUsd` is a lower bound.
   * When `false` and `costUsd <= maxCost`, `maxCost` grades `inconclusive`.
   */
  readonly costComplete?: boolean;
  /** Whether the run asked the user something. */
  readonly askedUser?: boolean;
}
