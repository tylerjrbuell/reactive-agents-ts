import type { AssemblyCtx } from "../assembly-ctx.js";
import { pushStage, recordCompaction } from "../trace.js";
import { compact, type ResultInfo } from "../compaction.js";
import { offersRecall } from "../result-store.js";
import { budgetCost } from "../capability.js";
import { resolveHarnessConfig } from "../../harness-config.js";
import { wireSchemaCost, wireToolProfile } from "../../kernel/capabilities/reason/wire-parameter-schema.js";
import type { ToolSchema } from "../../kernel/capabilities/attend/tool-formatting.js";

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

/** A kernel tool schema, the shape `buildThinkProviderRequest` feeds `project()`. */
const isToolSchema = (s: unknown): s is ToolSchema =>
  typeof s === "object" && s !== null &&
  "name" in s && typeof s.name === "string" &&
  "description" in s && typeof s.description === "string" &&
  (!("parameters" in s) || s.parameters === undefined || Array.isArray(s.parameters));

/**
 * Chars the MESSAGE thread may fill: the space left in the window AFTER the
 * non-message sections of the assembled prompt. `capability.window` is the raw
 * model window (input+output combined); compaction once budgeted messages at
 * the FULL window (×4 chars), ignoring the system prompt, the tool schemas, and
 * the output reserve that ride alongside messages in the same window, so a
 * thread "within budget" could still overflow once assembled. Reserving that
 * headroom keeps the ASSEMBLED prompt within the window.
 *
 * Tool schemas are billed in wire tokens of what ships (`wireSchemaCost`, the
 * schema budget's unit and function), never the kernel `ToolSchema` JSON: that
 * object measured 6.5-8.6x the wire, so 40 MCP tools at a 32K window pushed
 * the limit to its floor and starved history (I5,
 * wiki/Research/Harness-Reports/2026-12-01-context-economy-system-map.md). On
 * native FC a harness tool does not ship and costs 0. For text-parse the tool
 * reference is rendered INTO the system prompt AND billed again here: a
 * deliberate conservative double-count (over-reservation compacts slightly
 * earlier, never under-budgets). Tokens convert at ×4 chars, the proxy used
 * everywhere else in assembly. The tokenizer family is not on the assembly
 * context, so the estimator uses its default (factor 1.0).
 */
export const messageLimitChars = (c: AssemblyCtx): number => {
  const inputBudgetTokens = Math.max(0, c.capability.window - c.capability.outputBudget);
  const h = c.harness ?? resolveHarnessConfig();
  const cost = wireSchemaCost(wireToolProfile(c.tools.detail, h.compactCallConstraints), {
    nativeFC: c.capability.dialect === "native-fc",
  });
  const toolTokens = budgetCost(c.toolSchemas.filter(isToolSchema), { tokens: 0, cost });
  return Math.max(MIN_MESSAGE_CHARS, (inputBudgetTokens - toolTokens) * 4 - c.systemPrompt.length);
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
  });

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
