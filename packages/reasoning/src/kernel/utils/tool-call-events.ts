/**
 * tool-call-events.ts — the one builder of the `ToolCallStarted` /
 * `ToolCallCompleted` events reasoning publishes.
 *
 * Three emitters share it: the kernel hooks (`state/kernel-hooks.ts`), the
 * tool-observe primitive when it publishes for itself (plan-execute,
 * `act/tool-observe.ts`), and the code-action sandbox (`strategies/code-action.ts`).
 * The completion's outcome fields are derived here once, so every emitter marks
 * a call that never ran (`notExecuted`), its typed failure (`failureKind`) and a
 * replaced call (`replaced`: the harness answered the model's call itself
 * instead of running the tool) the same way.
 *
 * Pure, deterministic, NO LLM.
 */
import type { AgentEvent } from "@reactive-agents/core";
import { toolCallFailureFields, type ToolCallOutcome } from "./observation-helpers.js";

/** The `ToolCallStarted` event. */
export type ToolCallStartedEvent = Extract<AgentEvent, { _tag: "ToolCallStarted" }>;
/** The `ToolCallCompleted` event. */
export type ToolCallCompletedEvent = Extract<AgentEvent, { _tag: "ToolCallCompleted" }>;

/** A `ToolCallStarted` event from its fields. */
export const toolCallStartedEvent = (fields: Omit<ToolCallStartedEvent, "_tag">): ToolCallStartedEvent => ({
  _tag: "ToolCallStarted",
  ...fields,
});

/**
 * The fields of a completion an emitter knows directly. The outcome fields
 * (`result` / `error`, `notExecuted`, `failureKind`, `replaced`) come from
 * `content` and `outcome`.
 */
export type ToolCallCompletedFields = Omit<
  ToolCallCompletedEvent,
  "_tag" | "result" | "error" | "notExecuted" | "failureKind" | "replaced"
> & {
  /** What the call returned: the `result` on success, the `error` on failure. */
  readonly content: unknown;
  /** How the call failed or was answered (absent: it ran and the emitter knows nothing more). */
  readonly outcome?: ToolCallOutcome;
};

/**
 * A `ToolCallCompleted` event. `replaced` is kept whether or not the call
 * succeeded: a duplicate replay answers with an earlier successful result.
 */
export function toolCallCompletedEvent(fields: ToolCallCompletedFields): ToolCallCompletedEvent {
  const { content, outcome, ...rest } = fields;
  return {
    _tag: "ToolCallCompleted",
    ...rest,
    ...(rest.success ? { result: content } : { error: typeof content === "string" ? content : JSON.stringify(content) ?? "" }),
    ...toolCallFailureFields(rest.success, outcome),
    ...(outcome?.replaced !== undefined ? { replaced: outcome.replaced } : {}),
  };
}
