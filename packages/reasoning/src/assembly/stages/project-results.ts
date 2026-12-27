import type { AssemblyCtx } from "../assembly-ctx.js";
import type { AgentEvent } from "../event-log.js";
import { pushStage, recordMessage, recordPairing, type AssemblyTrace } from "../trace.js";
import { offersRecall, offersWriteByRef } from "../result-store.js";
import { contentChars } from "../content-chars.js";
import { HEADROOM_SAFETY_FACTOR, keepWithinHeadroom, textTokens, threadTokens, type CutResult } from "../result-headroom.js";
import type { ProviderRequest } from "../types.js";
import type { MessageContent } from "@reactive-agents/core";
import { isDelegationTool } from "../../kernel/state/kernel-constants.js";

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
 * Per-result projection (the honesty layer): a result that fits the recency
 * budget is shown in FULL; an overflowing result is replaced by a clean SYSTEM
 * preview+ref — a bounded, structure-aware content preview (heading skeleton for
 * markdown, else head) + the ref (no `[STORED:]` marker, no `recall(` hint). The
 * model can summarize from the preview AND act on the full data by reference.
 * Full data stays recoverable system-side via the ResultStore.
 *
 * Window headroom (trace 01M94N20KBZXPEPF9SWPAXRF0A): the older-result cap
 * (`toolResultPreserveBudget`) is a floor for context pressure. While the
 * projected prompt fits the window minus the output reserve, an older result
 * the floor cut renders whole instead, newest first (`result-headroom.ts`). An
 * explicit `toolResultBudgetChars` override pins the cap and turns this off.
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

  const first = renderThread(c, new Set(), writeByRef, recallCallable);
  if (c.capability.toolResultBudgetPinned === true || first.cut.length === 0) return first.ctx;

  // Headroom: capped at HEADROOM_SAFETY_FACTOR (75%) of inputBudget and bounded
  // per result by recencyBudgetChars so older oversized payloads never un-compress.
  const inputBudget = Math.max(0, c.capability.window - c.capability.outputBudget - (c.tools.schemaTokens ?? 0));
  const headroom =
    Math.floor(inputBudget * HEADROOM_SAFETY_FACTOR) - textTokens(c.systemPrompt) - threadTokens(first.ctx.messages);
  const keepWhole = keepWithinHeadroom(first.cut, headroom, c.capability.recencyBudgetChars);
  return keepWhole.size === 0 ? first.ctx : renderThread(c, keepWhole, writeByRef, recallCallable).ctx;
};

/** One render of the thread. `keepWhole` names older results the window has room for. */
function renderThread(
  c: AssemblyCtx,
  keepWhole: ReadonlySet<AgentEvent>,
  writeByRef: boolean,
  recallCallable: boolean,
): { readonly ctx: AssemblyCtx; readonly cut: readonly CutResult<AgentEvent>[] } {
  let messages: ProviderRequest["messages"] = [...c.messages];
  let trace: AssemblyTrace = c.trace;
  let full = 0;
  let summarized = 0;
  // Older results the floor cut, in thread order (the headroom candidates).
  const cut: CutResult<AgentEvent>[] = [];

  // Aggregate escalation cap (2026-08-14): the per-ref escalation cap
  // (ESCALATION_FACTOR × MAX_ESCALATION_LEVEL below, ≈7x a ref's base budget)
  // bounds ONE ref. Nothing bounded the SUM when several refs stall at once —
  // live-observed pushing a render to 53K chars against a 32K-token window,
  // which can trigger `compactHistoryStage` (fires at `window × 4` chars) and
  // drop the very exchange escalation just widened, partially defeating the
  // remedy it was supposed to deliver. This caps the TOTAL extra chars this
  // stage will grant across every ref it escalates in one render pass — the
  // first stalled ref (thread order) gets its full requested widening if the
  // aggregate allowance covers it; later stalled refs in the same pass get a
  // reduced or zero grant once the allowance is spent. Deliberately NOT an
  // exemption from compaction (no lifecycle state to release later) and NOT
  // a "yield near the window" backoff (escalation still fires reliably on
  // long runs where only one or two refs are actually stalling at a time —
  // the common case); it only degrades when MANY refs stall simultaneously,
  // which is exactly the case that was overflowing the window.
  const AGGREGATE_ESCALATION_FRACTION = 0.5;
  const aggregateEscalationCap = Math.round(c.capability.window * 4 * AGGREGATE_ESCALATION_FRACTION);
  let escalationCharsGranted = 0;

  // 1. Opening user turn = goal on single-turn threads. Provider threads must
  // begin with a user message. For structured multi-turn session threads
  // (`session_user` / `session_assistant` events present), `goal` renders at
  // its exact chronological position in `c.log.events` after carried history.
  // project-results is the SOLE builder of c.messages, so it is also the SOLE
  // trace recorder — record each turn here, in thread order (finalize must NOT
  // re-record, or assistants double-count and the goal lands last → a trace that
  // lies about the real thread).
  const hasSessionEvents =
    c.log.byKind("session_user").length > 0 || c.log.byKind("session_assistant").length > 0;
  if (!hasSessionEvents) {
    const goalEvent = c.log.byKind("goal").at(-1);
    const goal = goalEvent?.text;
    if (goalEvent?.parts) {
      // Non-text parts present (Plan 9 Phase 4): the opening turn carries them.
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
  //
  // Recency-aware per-result projection (2026-06-02):
  //   • Latest tool_result   → FULL if ≤ recencyBudgetChars (model attention).
  //                            That's the result the model is acting on NOW.
  //   • Older tool_results   → FULL if ≤ toolResultPreserveBudget (tight legacy
  //                            cap, tier-aware). Otherwise preview+ref so the
  //                            thread doesn't bloat with stale full payloads.
  //                            Since 2026-12-05 that cap applies only under
  //                            window pressure (see projectResultsStage).
  //
  // Phase-A 2026-06-02 measurement: a flat per-result preserve cap (legacy's
  // 4000-chars for local tier) regressed transcribe 100→0% and recall 100→33%
  // because preview+ref stripped the verbatim content the SOLE/latest result
  // carried. The recency split preserves the latest result's content (large
  // budget, model can act) while still collapsing accumulated history.
  let pending: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
  // Every replayed assistant turn renders `content: ""` — the model re-reads
  // its tool calls but never a word of its own reasoning; plans and
  // derivations are re-derived from scratch each turn.
  const flush = () => {
    if (pending.length === 0) return;
    messages = [...messages, { role: "assistant", content: "", toolCalls: pending }];
    trace = recordMessage(trace, { role: "assistant", chars: 0 });
    pending = [];
  };

  // Pre-pass: index the last tool_result event so we can route it to the
  // recency budget while older results take the preserve budget. A result
  // whose call never ran (`notRun`: a tool-gate or guard refusal) carries no
  // data and never takes the slot: in 5 of 5 traced runs a refused file-write
  // displaced the file-read it followed, and the CSV the model needed got the
  // older-result budget (root-cause taxonomy 2026-12-02, row 3).
  // The slot is matched by event identity, not by a count of rendered results:
  // a result with no stored value is skipped below, and a count then lagged by
  // one and handed the slot to the event after the newest executed result.
  const toolCallsById = new Map<string, string>();
  for (const ev of c.log.byKind("tool_called")) toolCallsById.set(ev.callId, ev.tool);

  let lastResultIdx = -1;
  for (let i = c.log.events.length - 1; i >= 0; i--) {
    const e = c.log.events[i]!;
    if (e.kind === "tool_result" && e.notRun !== true && c.store.get(e.ref) !== undefined) {
      lastResultIdx = i;
      break;
    }
  }
  const latestBatchResults = new Set<AgentEvent>();
  if (lastResultIdx >= 0) {
    const lastEv = c.log.events[lastResultIdx]!;
    latestBatchResults.add(lastEv);
    if (lastEv.kind === "tool_result") {
      const lastTool = toolCallsById.get(lastEv.callId) ?? c.store.get(lastEv.ref)?.tool ?? "";
      if (isDelegationTool(lastTool)) {
        for (let i = lastResultIdx - 1; i >= 0; i--) {
          const e = c.log.events[i]!;
          if (e.kind !== "tool_result") break;
          if (e.notRun === true || c.store.get(e.ref) === undefined) continue;
          const t = toolCallsById.get(e.callId) ?? c.store.get(e.ref)?.tool ?? "";
          if (isDelegationTool(t)) latestBatchResults.add(e);
        }
      }
    }
  }
  // Tool-result pairing invariant: every tool_use is answered by a result.
  const answered = new Set<string>();
  const recoveredRefs: string[] = [];

  for (const e of c.log.events) {
    if (e.kind === "thought") {
      // Thought events are recorded but never rendered on replay — see the
      // flush() comment above.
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
      flush(); // close any open assistant turn, then the user's message in thread order
      messages = [...messages, { role: "user", content: e.text, steering: true }];
      trace = recordMessage(trace, { role: "user", chars: e.text.length });
    } else if (e.kind === "tool_called") {
      pending.push({ id: e.callId, name: e.tool, arguments: e.args });
    } else if (e.kind === "tool_result") {
      flush(); // close the assistant turn before emitting its result(s)
      if (e.recovered) recoveredRefs.push(e.ref);
      const stored = c.store.get(e.ref);
      // No value (from-kernel-state stores every ref, so a bug upstream): the
      // call stays unanswered and the pairing record below names it.
      if (!stored) continue;
      answered.add(e.callId);
      const call = c.log.byKind("tool_called").find((x) => x.callId === e.callId);
      const fullText = c.store.materialize(e.ref, "bullets");
      const isLatest = latestBatchResults.has(e);
      // Latest result keeps the generous attention budget so verbatim-style
      // tasks (transcribe / recall a specific sentinel) don't have their
      // content stripped by preview+ref. Older results compress aggressively
      // (legacy tier cap) so the message thread doesn't accumulate stale
      // full payloads across iterations.
      const ESCALATION_FACTOR = 1.5;
      const baseBudget = isLatest ? c.capability.recencyBudgetChars : c.capability.toolResultPreserveBudget;
      // FM-17 layer 3: widen the budget for a ref that is ITSELF stalling.
      //
      // The escalation level is looked up BY REF in `requirementProgress`, which
      // assess() populates only for enumeration-shaped requirements and only
      // from refs that actually appear in a `result-truncated` ledger fact. Both
      // halves of the invariant therefore hold by construction: the ref was
      // truncated, and it backs a stalled enumeration requirement.
      //
      // This replaces a requirement-CONDITION match (finding C2). The compiler's
      // floor `answer` requirement is the only one that ever carries an
      // `enumeration` hint and it has no `condition`, so `condition === undefined`
      // was vacuously true and the predicate degenerated to "any tool result at
      // all" — applying the escalated budget to every result in the thread
      // simultaneously. There is nothing to match a condition against here; ref
      // membership is the real signal.
      //
      // The level is monotonic per ref (finding I2): a ref that renders in full
      // this turn records no new truncation fact, and a trailing-run counter
      // would snap back to 0 and re-clip it next turn. See
      // RequirementProgress.refEscalation.
      let escalationLevel = 0;
      for (const p of c.assessment?.requirementProgress.values() ?? []) {
        escalationLevel = Math.max(escalationLevel, p.refEscalation.get(e.ref) ?? 0);
      }
      let budget = baseBudget;
      if (escalationLevel > 0) {
        const requestedExtra = Math.round(baseBudget * ESCALATION_FACTOR * escalationLevel);
        // A ref kept whole still spends its grant, so every other ref's budget
        // (and preview) matches the render the headroom was measured on.
        const grantedExtra = Math.max(0, Math.min(requestedExtra, aggregateEscalationCap - escalationCharsGranted));
        budget = baseBudget + grantedExtra;
        escalationCharsGranted += grantedExtra;
      }
      let content: string;
      let projection: "full" | "preview+ref";
      const headroom = keepWhole.has(e);
      if (fullText.length <= budget || headroom) {
        content = fullText;
        projection = "full";
        full++;
      } else {
        content = c.store.preview(e.ref, budget, { writeByRef, recallCallable });
        projection = "preview+ref";
        summarized++;
        if (!isLatest) cut.push({ key: e, fullText, preview: content });
      }
      // Typed parts (Plan 9 Phase 4 stage E): media parts follow the projected text.
      const rendered: MessageContent = e.parts
        ?[...(content.length > 0 ? [{ type: "text" as const, text: content }] : []), ...e.parts]
        : content;
      messages = [
        ...messages,
        { role: "tool_result", toolCallId: e.callId, toolName: call?.tool ?? "tool", content: rendered },
      ];
      trace = recordMessage(trace, {
        role: "tool_result",
        chars: contentChars(rendered),
        projection,
        tool: call?.tool ?? stored.tool ?? "tool",
        rawChars: fullText.length,
        budget,
        ref: e.ref,
        ...(headroom ? { headroom: true as const } : {}),
      });
    }
  }
  flush(); // trailing unanswered calls (defensive; mirrors legacy faithfulness)

  const unpairedCallIds = c.log.byKind("tool_called").map((x) => x.callId).filter((id) => !answered.has(id));
  if (unpairedCallIds.length > 0 || recoveredRefs.length > 0) {
    trace = recordPairing(trace, { unpairedCallIds, recoveredRefs });
  }
  return {
    ctx: { ...c, messages, trace: pushStage(trace, "projectResults", `${full} full, ${summarized} preview+ref`) },
    cut,
  };
}
