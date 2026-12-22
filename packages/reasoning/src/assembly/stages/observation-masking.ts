import type { AssemblyCtx } from "../assembly-ctx.js";
import type { AgentEvent } from "../event-log.js";
import { pushStage, type MessageTrace } from "../trace.js";
import { offersRecall } from "../result-store.js";
import { recallHintIfCallable } from "../ref-grammar.js";
import { DELEGATION_COMPANION, HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../kernel/state/kernel-constants.js";

/**
 * Tools whose results are never masked: control and meta tools (the harness and
 * the model both read them to steer), plus the companion and process managers.
 */
const NEVER_MASK_TOOLS: ReadonlySet<string> = new Set([
  ...META_TOOLS,
  ...HARNESS_PSEUDO_TOOLS,
  DELEGATION_COMPANION,
  "manage-processes",
]);

/**
 * Observation masking (harness switch `observationMasking`, default OFF).
 *
 * Runs after `projectResultsStage` and before `compactHistoryStage`. Keeps the
 * newest `keepRecentToolResults` executed tool results verbatim; each older
 * tool result longer than `minCharsToMask` becomes one deterministic line that
 * names the tool, its size and its ref. Zero tokens: no summarizer, no model
 * call. Pure: the same ctx gives the same output. The system prompt is never
 * touched, so the cached prefix stays byte-identical.
 *
 * Never masked: control and meta tools, calls that failed (`preserve`) or never
 * ran (`notRun`), results carrying media parts, and content already short.
 * Message order, `toolCallId` and `toolName` are kept, so every tool_use stays
 * answered. Switch off (absent or `enabled: false`): returns `c` itself.
 */
export const observationMaskingStage = (c: AssemblyCtx): AssemblyCtx => {
  const cfg = c.harness?.observationMasking;
  if (cfg === undefined) return c;

  const resultEvents = new Map<string, Extract<AgentEvent, { kind: "tool_result" }>>();
  for (const e of c.log.events) if (e.kind === "tool_result") resultEvents.set(e.callId, e);

  // Executed tool results in thread order; the last `keep` stay verbatim.
  const executed: number[] = [];
  c.messages.forEach((m, i) => {
    if (m.role === "tool_result" && resultEvents.get(m.toolCallId ?? "")?.notRun !== true) executed.push(i);
  });
  const older = new Set(executed.slice(0, Math.max(0, executed.length - cfg.keepRecentToolResults)));

  const recallCallable = offersRecall(c.tools.schemas);
  const traceMessages: MessageTrace[] = [...c.trace.messages];
  let masked = 0;

  const messages = c.messages.map((m, i) => {
    if (!older.has(i) || m.role !== "tool_result" || typeof m.content !== "string") return m;
    const ev = resultEvents.get(m.toolCallId ?? "");
    if (ev === undefined || ev.preserve === true || ev.parts !== undefined) return m;
    const tool = m.toolName ?? "tool";
    if (NEVER_MASK_TOOLS.has(tool) || m.content.length <= cfg.minCharsToMask) return m;

    const prior = traceMessages[i];
    const sameMessage = prior !== undefined && prior.role === "tool_result" && prior.ref === ev.ref;
    const chars = sameMessage && prior.rawChars !== undefined ? prior.rawChars : m.content.length;
    const lines = m.content.split("\n").length;
    const stored = c.store.get(ev.ref);
    const pointer = stored?.recallable === true ? recallHintIfCallable(ev.ref, "full", recallCallable) : undefined;
    const content =
      `[observation masked: ${tool} returned ${chars} chars / ${lines} lines; ref ${ev.ref}` +
      `${pointer !== undefined ? `; re-read with ${pointer}` : ""}]`;

    if (sameMessage) {
      const { headroom: _headroom, ...rest } = prior;
      traceMessages[i] = { ...rest, chars: content.length, projection: "masked" };
    }
    masked++;
    return { ...m, content };
  });

  if (masked === 0) return c;
  return {
    ...c,
    messages,
    trace: pushStage({ ...c.trace, messages: traceMessages }, "observationMasking", `${masked} masked`),
  };
};
