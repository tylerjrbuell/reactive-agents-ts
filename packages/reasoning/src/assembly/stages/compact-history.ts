import type { AssemblyCtx } from "../assembly-ctx.js";
import { pushStage, recordCompaction } from "../trace.js";
import { compact, type ResultInfo } from "../compaction.js";
import { offersRecall } from "../result-store.js";

/**
 * compactHistoryStage — the SINGLE compaction path (C4).
 *
 * Delegates to the pure `compact()` re-projection: over-budget threads drop
 * non-protected exchanges oldest-first, honest stubs enumerate the dropped
 * recallable refs, and protected classes (goal, `preserveOnCompaction`,
 * most-recent evidence) always survive. The dropped-ref enumeration + shrink
 * self-check land on the trace (`trace.compaction`) so `think.ts` can append the
 * `compaction-marker` ledger fact and signal a no-shrink event via `patch.ledger`.
 *
 * `preserveOnCompaction` is made LIVE here (audit 03-F4): its value rides the
 * `tool_result` EventLog event (set in from-kernel-state from the observation
 * step) into the per-callId `ResultInfo` map `compact()` reads.
 */
/** Never starve the thread below this many chars. */
export const MIN_MESSAGE_CHARS = 2000;

/** Lower bound for `compactionTriggerRatio` so compaction cannot starve history. */
export const MIN_COMPACTION_TRIGGER_RATIO = 0.25;

/** Default fraction of available input budget at which history compaction triggers. */
export const DEFAULT_COMPACTION_TRIGGER_RATIO = 0.85;

/**
 * Clamp an optional `compactionTriggerRatio` into `[MIN_COMPACTION_TRIGGER_RATIO, 1.0]`.
 * Undefined, non-finite, or non-positive values fall back cleanly to `fallback` (default `0.85`).
 */
export const clampCompactionTriggerRatio = (
  value: number | undefined,
  fallback = DEFAULT_COMPACTION_TRIGGER_RATIO,
): number => {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(MIN_COMPACTION_TRIGGER_RATIO, Math.min(1.0, value));
};

/**
 * Chars the MESSAGE thread may fill: the space left in the window AFTER the
 * non-message sections of the assembled prompt. `capability.window` is the raw
 * model window (input+output combined); compaction once budgeted messages at
 * the FULL window (×4 chars), ignoring the system prompt, the tool schemas, and
 * the output reserve that ride alongside messages in the same window, so a
 * thread "within budget" could still overflow once assembled. Reserving that
 * headroom keeps the ASSEMBLED prompt within the window.
 *
 * Tool schemas are billed as the tool schema allocator spent them
 * (`c.tools.schemaTokens`, `ToolSchemaAllocation.spent`): wire tokens of what
 * ships, one number shared with the allocator and the trace. Compaction keeps
 * no estimate of its own (I5: a kernel-JSON estimate measured 6.5-8.6x the
 * wire and starved history,
 * wiki/Research/Harness-Reports/2026-12-01-context-economy-system-map.md).
 * For text-parse the tool reference is rendered INTO the system prompt AND
 * billed again here: a deliberate conservative double-count (over-reservation
 * compacts slightly earlier, never under-budgets). Tokens convert at ×4
 * chars, the proxy used everywhere else in assembly.
 */
export const messageLimitChars = (c: AssemblyCtx): number => {
  const inputBudgetTokens = Math.max(0, c.capability.window - c.capability.outputBudget);
  const toolTokens = c.tools.schemaTokens ?? 0;
  const rawLimit = (inputBudgetTokens - toolTokens) * 4 - c.systemPrompt.length;
  const ratio = clampCompactionTriggerRatio(c.compactionTriggerRatio, DEFAULT_COMPACTION_TRIGGER_RATIO);
  const effectiveLimit = ratio === 1.0 ? rawLimit : Math.floor(rawLimit * ratio);
  return Math.max(MIN_MESSAGE_CHARS, effectiveLimit);
};

export const compactHistoryStage = (c: AssemblyCtx): AssemblyCtx => {
  const limitChars = messageLimitChars(c);

  // Build callId → {ref, preserve} from the EventLog so compaction can protect
  // preserved results and enumerate dropped refs — no parallel per-message array.
  const resultInfo = new Map<string, ResultInfo>();
  for (const e of c.log.byKind("tool_result")) {
    resultInfo.set(e.callId, { ref: e.ref, preserve: e.preserve === true });
  }

  const result = compact({
    messages: c.messages,
    limitChars,
    resultInfo,
    recallCallable: offersRecall(c.tools.schemas), // truth item 3: no recall pointer unless recall is offered
    ...(c.pendingApproval === true ? { pendingApproval: true } : {}),
  });

  if (result.deferred === true) {
    return { ...c, trace: pushStage(c.trace, "compactHistory", "deferred: pending approval") };
  }

  if (!result.attempted) {
    return { ...c, trace: pushStage(c.trace, "compactHistory", "under limit, no-op") };
  }

  const note = result.shrank
    ? `compacted ${result.droppedBlocks} exchange(s), ${result.droppedRefs.length} ref(s) dropped`
    : `NO-SHRINK: over limit but nothing droppable (all protected)`;

  const trace = recordCompaction(pushStage(c.trace, "compactHistory", note), {
    droppedRefs: result.droppedRefs,
    shrank: result.shrank,
    noShrinkEvent: result.noShrinkEvent,
    droppedBlocks: result.droppedBlocks,
  });

  return { ...c, messages: result.messages, trace };
};
