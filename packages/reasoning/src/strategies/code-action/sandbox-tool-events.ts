// File: src/strategies/code-action/sandbox-tool-events.ts
//
// The ToolCallStarted / ToolCallCompleted pair for one tool call the code-action
// sandbox makes. The generated code calls tools from inside the sandbox Worker,
// not through the kernel's act capability, so before this no call of a
// code-action run reached the trace as a tool call (P7 diagnosis accuracy,
// 2026-12-10, case #34: sandbox errors with no tool-call-end). The events are
// built by the shared builder (`kernel/utils/tool-call-events.ts`), the same one
// the kernel hooks and tool-observe use.
//
// Pure apart from the clock and the call id. NO LLM.

import type { Effect, Option } from "effect";
import { ulid } from "ulid";
import type { EventBusInstance } from "../../kernel/state/kernel-state.js";
import type { ToolCallOutcome } from "../../kernel/utils/observation-helpers.js";
import { publishReasoningStep } from "../../kernel/utils/service-utils.js";
import { toolCallCompletedEvent, toolCallStartedEvent } from "../../kernel/utils/tool-call-events.js";

/** Where one sandbox call ran: the run's task and the code-action execute iteration. */
export interface SandboxCallContext {
  readonly taskId: string;
  readonly iteration: number;
}

/** Publishers for one sandbox call's start and completion, joined by one call id. */
export interface SandboxCallEvents {
  /** Publish `ToolCallStarted`. */
  readonly started: () => Effect.Effect<void, never>;
  /**
   * Publish `ToolCallCompleted`. `content` is the result on success, the error
   * the code saw on failure; `outcome` marks a call that never ran.
   */
  readonly completed: (success: boolean, content: unknown, outcome?: ToolCallOutcome) => Effect.Effect<void, never>;
}

/**
 * The event publishers for one call of `toolName` with the arguments the
 * generated code passed. Duration runs from this call to `completed`.
 */
export function sandboxCallEvents(
  bus: Option.Option<EventBusInstance>,
  ctx: SandboxCallContext,
  toolName: string,
  args: unknown,
): SandboxCallEvents {
  const callId = ulid();
  const startedAt = Date.now();
  const base = { taskId: ctx.taskId, toolName, callId, iteration: ctx.iteration, args };
  return {
    started: () => publishReasoningStep(bus, toolCallStartedEvent(base)),
    completed: (success, content, outcome) =>
      publishReasoningStep(
        bus,
        toolCallCompletedEvent({
          ...base,
          durationMs: Date.now() - startedAt,
          success,
          kernelPass: `code-action:execute:${ctx.iteration}`,
          content,
          ...(outcome !== undefined ? { outcome } : {}),
        }),
      ),
  };
}
