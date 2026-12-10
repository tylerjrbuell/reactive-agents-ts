/**
 * Why the harness answered a model's tool call itself instead of running the
 * tool (`ToolCallCompleted.replaced`). A replaced call reaches the trace as an
 * ordinary tool outcome; this field tells a reader the tool never produced it.
 * - `"duplicate-replay"`: an identical earlier call's result was returned again.
 * - `"duplicate-refusal"`: this call was refused because it repeats an identical earlier call.
 * - `"repetition-guard"`: the repetition guard blocked a repeated call.
 * - `"write-before-read"`: a write was refused because the target was not read first.
 * - `"tool-policy"`: the run's tool policy refused the call.
 */
export type ToolCallReplacedReason =
  | "duplicate-replay"
  | "duplicate-refusal"
  | "repetition-guard"
  | "write-before-read"
  | "tool-policy";
