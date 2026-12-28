import type { AssemblyCtx } from "../assembly-ctx.js";
import { pushStage, recordMessage, recordPairing, type AssemblyTrace } from "../trace.js";
import { offersRecall, offersWriteByRef } from "../result-store.js";
import { contentChars } from "../content-chars.js";
import type { ProviderRequest } from "../types.js";
import type { MessageContent } from "@reactive-agents/core";

/**
 * Build the provider-valid conversation thread and project each tool result.
 *
 * The thread MUST satisfy the Anthropic/OpenAI native-FC contract:
 *   1. it opens with a `user` turn (the goal),
 *   2. every `tool_result` is answered by a `tool_use` of the matching id in the
 *      IMMEDIATELY-preceding assistant turn,
 *   3. a parallel batch of calls collapses into ONE assistant turn whose results
 *      all follow in the next user turn.
 *
 * Append-once KV-cache-stable projection (HIL R2): every tool result is
 * formatted ONCE at append time using the turn-independent window-scaled budget
 * (`recencyBudgetChars`, or `toolResultPreserveBudget` when explicitly pinned
 * via `toolResultBudgetChars`, plus per-ref escalation when stalled). There is
 * no `isLatest` recency-split and no retroactive `keepWithinHeadroom` second
 * pass, so historical messages remain byte-identical across turns until
 * `compactHistoryStage` fires under context pressure, while bounded file-reads
 * up to 25% of inputBudget (<=32K chars) are never blindfolded. Full data stays
 * recoverable system-side via the ResultStore.
 *
 * Walks `log.events` in order (NOT byKind, which loses cross-kind ordering) so
 * turns are reconstructed faithfully.
 */
export const projectResultsStage = (c: AssemblyCtx): AssemblyCtx => {
  const writeByRef = offersWriteByRef(c.tools.schemas);
  // Truth item 3: a preview's recall hint renders only when recall is offered.
  // When it does render, the recall-overflow gate sees it in the tool_result
  // and keeps recall callable, so hint and surface agree.
  const recallCallable = offersRecall(c.tools.schemas);

  return renderThread(c, writeByRef, recallCallable);
};

/** Single append-once render of the thread using the monotone tier budget. */
function renderThread(
  c: AssemblyCtx,
  writeByRef: boolean,
  recallCallable: boolean,
): AssemblyCtx {
  let messages: ProviderRequest["messages"] = [...c.messages];
  let trace: AssemblyTrace = c.trace;
  let full = 0;
  let summarized = 0;

  // Aggregate escalation cap (2026-08-14): bounds the total extra chars granted
  // across all stalled refs in one pass so simultaneous escalation cannot push
  // the thread past the compaction threshold.
  const AGGREGATE_ESCALATION_FRACTION = 0.5;
  const aggregateEscalationCap = Math.round(c.capability.window * 4 * AGGREGATE_ESCALATION_FRACTION);
  let escalationCharsGranted = 0;

  // 1. Opening user turn = goal on single-turn threads. Provider threads must
  // begin with a user message. For structured multi-turn session threads
  // (`session_user` / `session_assistant` events present), `goal` renders at
  // its exact chronological position in `c.log.events` after carried history.
  const hasSessionEvents =
    c.log.byKind("session_user").length > 0 || c.log.byKind("session_assistant").length > 0;
  if (!hasSessionEvents) {
    const goalEvent = c.log.byKind("goal").at(-1);
    const goal = goalEvent?.text;
    if (goalEvent?.parts) {
      messages = [...messages, { role: "user", content: goalEvent.parts }];
      trace = recordMessage(trace, { role: "user", chars: contentChars(goalEvent.parts) });
    } else if (goal) {
      messages = [...messages, { role: "user", content: goal }];
      trace = recordMessage(trace, { role: "user", chars: goal.length });
    }
  }

  // 2. Reconstruct turns. Consecutive tool_called events (a parallel batch)
  //    collapse into one assistant turn; flush that turn when the first of its
  //    results arrives (subsequent parallel results just append after it).
  let pending: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
  const flush = () => {
    if (pending.length === 0) return;
    messages = [...messages, { role: "assistant", content: "", toolCalls: pending }];
    trace = recordMessage(trace, { role: "assistant", chars: 0 });
    pending = [];
  };

  // Tool-result pairing invariant: every tool_use is answered by a result.
  const answered = new Set<string>();
  const recoveredRefs: string[] = [];

  for (const e of c.log.events) {
    if (e.kind === "thought") {
      // Thought events are recorded but never rendered on replay.
    } else if (hasSessionEvents && e.kind === "session_user") {
      flush();
      if (e.parts) {
        messages = [...messages, { role: "user", content: e.parts }];
        trace = recordMessage(trace, { role: "user", chars: contentChars(e.parts) });
      } else {
        messages = [...messages, { role: "user", content: e.text }];
        trace = recordMessage(trace, { role: "user", chars: e.text.length });
      }
    } else if (hasSessionEvents && e.kind === "session_assistant") {
      flush();
      if (e.parts) {
        messages = [...messages, { role: "assistant", content: e.parts }];
        trace = recordMessage(trace, { role: "assistant", chars: contentChars(e.parts) });
      } else {
        messages = [...messages, { role: "assistant", content: e.text }];
        trace = recordMessage(trace, { role: "assistant", chars: e.text.length });
      }
    } else if (hasSessionEvents && e.kind === "goal") {
      flush();
      if (e.parts) {
        messages = [...messages, { role: "user", content: e.parts }];
        trace = recordMessage(trace, { role: "user", chars: contentChars(e.parts) });
      } else if (e.text) {
        messages = [...messages, { role: "user", content: e.text }];
        trace = recordMessage(trace, { role: "user", chars: e.text.length });
      }
    } else if (e.kind === "user_steering") {
      flush();
      messages = [...messages, { role: "user", content: e.text, steering: true }];
      trace = recordMessage(trace, { role: "user", chars: e.text.length });
    } else if (e.kind === "tool_called") {
      pending.push({ id: e.callId, name: e.tool, arguments: e.args });
    } else if (e.kind === "tool_result") {
      flush();
      if (e.recovered) recoveredRefs.push(e.ref);
      const stored = c.store.get(e.ref);
      if (!stored) continue;
      answered.add(e.callId);
      const call = c.log.byKind("tool_called").find((x) => x.callId === e.callId);
      const toolName = call?.tool ?? stored.tool ?? "tool";
      const fullText = c.store.materialize(e.ref, "bullets");
      const ESCALATION_FACTOR = 1.5;
      const baseBudget =
        c.capability.toolResultBudgetPinned === true
          ? c.capability.toolResultPreserveBudget
          : c.capability.recencyBudgetChars;
      let escalationLevel = 0;
      for (const p of c.assessment?.requirementProgress.values() ?? []) {
        escalationLevel = Math.max(escalationLevel, p.refEscalation.get(e.ref) ?? 0);
      }
      let budget = baseBudget;
      if (escalationLevel > 0) {
        const requestedExtra = Math.round(baseBudget * ESCALATION_FACTOR * escalationLevel);
        const grantedExtra = Math.max(0, Math.min(requestedExtra, aggregateEscalationCap - escalationCharsGranted));
        budget = baseBudget + grantedExtra;
        escalationCharsGranted += grantedExtra;
      }
      // Bounded recall output is never re-spilled into preview+ref res_<hex>,
      // which would create an un-recallable spillover loop on paged reads.
      const RECALL_PASSTHROUGH_CAP_CHARS = 20_000;
      let content: string;
      let projection: "full" | "preview+ref";
      if (fullText.length <= budget || (toolName === "recall" && fullText.length <= RECALL_PASSTHROUGH_CAP_CHARS)) {
        content = fullText;
        projection = "full";
        full++;
      } else {
        content = c.store.preview(e.ref, budget, { writeByRef, recallCallable });
        projection = "preview+ref";
        summarized++;
      }
      const rendered: MessageContent = e.parts
        ? [...(content.length > 0 ? [{ type: "text" as const, text: content }] : []), ...e.parts]
        : content;
      messages = [
        ...messages,
        { role: "tool_result", toolCallId: e.callId, toolName: call?.tool ?? "tool", content: rendered },
      ];
      trace = recordMessage(trace, {
        role: "tool_result",
        chars: contentChars(rendered),
        projection,
        tool: toolName,
        rawChars: fullText.length,
        budget,
        ref: e.ref,
      });
    }
  }
  flush();

  const unpairedCallIds = c.log.byKind("tool_called").map((x) => x.callId).filter((id) => !answered.has(id));
  if (unpairedCallIds.length > 0 || recoveredRefs.length > 0) {
    trace = recordPairing(trace, { unpairedCallIds, recoveredRefs });
  }
  return { ...c, messages, trace: pushStage(trace, "projectResults", `${full} full, ${summarized} preview+ref`) };
}
