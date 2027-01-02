import type { ContentPart } from "@reactive-agents/core";

export type AgentEvent =
  | {
      readonly kind: "goal";
      /** The goal's text (system prompt, compaction and traces read this). */
      readonly text: string;
      /**
       * Present only when the goal turn carries a non-text part (Plan 9
       * Phase 4): the full typed parts, rendered as the opening user turn.
       * Absent for text-only goals, so text runs project byte-identically.
       */
      readonly parts?: readonly ContentPart[];
    }
  | {
      readonly kind: "thought";
      /** The thought's text (non-text parts contribute nothing). */
      readonly text: string;
      /** Present only when the assistant turn carries a non-text part (same rule as `goal`). */
      readonly parts?: readonly ContentPart[];
    }
  | { readonly kind: "tool_called"; readonly tool: string; readonly callId: string; readonly args: Record<string, unknown> }
  | {
      readonly kind: "tool_result";
      readonly callId: string;
      readonly ref: string;
      readonly shape: string;
      /**
       * The message's own text, set when act time already sized the result. The
       * projection renders it byte for byte on every iteration. Absent (a
       * carried thread): the stored value is rendered and may be cut.
       */
      readonly text?: string;
      /**
       * `preserveOnCompaction` (C4, audit 03-F4): carried from the observation
       * step so the compaction path can protect this result from being dropped.
       * Absent ⇒ not preserved.
       */
      readonly preserve?: boolean;
      /**
       * Present only when the tool result carries a non-text part (Plan 9
       * Phase 4 stage E): the media parts, rendered after the projected text.
       * The store holds the text view only.
       */
      readonly parts?: readonly ContentPart[];
      /**
       * The message named a stored ref the scratchpad did not hold, so the
       * store holds the message's own content under `ref` instead (the
       * preview with its recall key). projectResultsStage records it as a
       * pairing break (`AssemblyTrace.pairing.recoveredRefs`). Absent ⇒ normal.
       */
      readonly recovered?: true;
      /**
       * The call never ran: the tool gate or an act-phase guard refused it
       * (`KernelMessage.refused`, or a guard-tagged observation step). Such a
       * result carries no data, so projectResultsStage never gives it the
       * latest-result slot. Absent ⇒ the call ran.
       */
      readonly notRun?: true;
    }
  | {
      /**
       * User input queued onto the live run and applied at an iteration
       * boundary (a steering message). Rendered as a user turn in thread order,
       * never dropped by compaction.
       */
      readonly kind: "user_steering";
      readonly id: string;
      readonly text: string;
    }
  | {
      /**
       * Durable harness-authored report appended mid-run (e.g. settled
       * `background_auto_join` sub-agent results). Rendered as a user turn in
       * chronological thread order in both non-session and session runs.
       */
      readonly kind: "durable_report";
      readonly text: string;
    }
  | {
      /** Carried prior session user turn (structured multi-turn ChatSession). */
      readonly kind: "session_user";
      readonly text: string;
      readonly parts?: readonly ContentPart[];
    }
  | {
      /** Carried prior session assistant turn (structured multi-turn ChatSession). */
      readonly kind: "session_assistant";
      readonly text: string;
      readonly parts?: readonly ContentPart[];
    }
  | { readonly kind: "observation"; readonly text: string }
  | { readonly kind: "goal_state"; readonly remaining: readonly string[] }
  | { readonly kind: "terminated"; readonly reason: string };

export class EventLog {
  constructor(readonly events: readonly AgentEvent[] = []) {}
  append(e: AgentEvent): EventLog {
    return new EventLog([...this.events, e]);
  }
  byKind<K extends AgentEvent["kind"]>(kind: K): ReadonlyArray<Extract<AgentEvent, { kind: K }>> {
    return this.events.filter((e): e is Extract<AgentEvent, { kind: K }> => e.kind === kind);
  }
}
