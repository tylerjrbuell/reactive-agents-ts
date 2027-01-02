import { normalizeContent, type MessageContent } from "@reactive-agents/core";
import type { ToolCallSpec } from "@reactive-agents/tools";

/**
 * Provider-agnostic conversation message for the kernel's native FC conversation history.
 *
 * `content` is `MessageContent` (Plan 9 Phase 4, principle 8): a string, or
 * typed parts when a non-text part is present. Producers go through
 * `normalizeContent`, so text-only content is always ONE string (same bytes,
 * same replay hash). Readers that need text call `contentText`.
 *
 * Leaf module — extracted from kernel-state.ts so synthesis-types.ts (which
 * needs this type) doesn't import the module that itself references
 * synthesis-types.ts's `SynthesisConfig`/`SynthesizedContext` types.
 */
export type KernelMessage =
  | {
      readonly role: "assistant";
      readonly content: MessageContent;
      readonly toolCalls?: readonly ToolCallSpec[];
      /**
       * Tool-grounded identifier strings carried from a prior session assistant
       * turn (GH #611). When present, `identifierGroundingText` grounds only
       * these identifiers instead of scanning freeform assistant text. An empty
       * array explicitly denotes zero tool-grounded ids; absent keeps legacy
       * behavior.
       */
      readonly groundedIds?: readonly string[];
      /**
       * Marks a carried prior session turn so multi-turn assembly renders the
       * conversation thread in exact chronological order without conflating
       * prior turns with the current turn's goal.
       */
      readonly sessionTurn?: true;
    }
  | {
      readonly role: "tool_result";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly content: MessageContent;
      readonly isError?: boolean;
      readonly storedKey?: string;
      /**
       * The tool gate kept this call out of Act (decide/tool-call-refusals.ts):
       * the tool never ran. `isError` stays true for the model, but failure
       * counters must skip it: a refusal is neither a failure nor a success.
       */
      readonly refused?: true;
      /** Marks a carried prior session tool result in a multi-turn thread. */
      readonly sessionTurn?: true;
    }
  | {
      readonly role: "user";
      readonly content: MessageContent;
      /**
       * Set on a steering message: user input queued onto the live run and
       * applied at an iteration boundary (`kernel/loop/steering-drain.ts`). Its
       * value is the `SteeringMessage.id`. Absent on the goal turn and on
       * harness-authored user turns. Projection renders only marked user turns
       * after the goal, and compaction never drops them.
       */
      readonly steeringId?: string;
      /**
       * Marks a durable harness-authored report appended mid-run (e.g. settled
       * `background_auto_join` sub-agent results). Never treated as the goal;
       * projected chronologically in both non-session and session turns.
       */
      readonly durableReport?: true;
      /** Marks a carried prior session user turn in a multi-turn thread. */
      readonly sessionTurn?: true;
    };

/**
 * Canonical form for a seeded thread: every message's content goes through
 * `normalizeContent`, so caller-supplied text-only parts become one string
 * before any kernel reader sees them. Identity for string content.
 */
export const normalizeKernelMessages = (messages: readonly KernelMessage[]): readonly KernelMessage[] =>
  messages.map((m) => (typeof m.content === "string" ? m : { ...m, content: normalizeContent(m.content) }));
