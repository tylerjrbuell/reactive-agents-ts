import type { AssemblyCtx } from "../assembly-ctx.js";
import type { AgentEvent } from "../event-log.js";
import { pushStage, type MessageTrace, type ObservationSpillTrace } from "../trace.js";
import { spillObservation } from "../observation-spill.js";
import { offersRecall } from "../result-store.js";
import { recallHintIfCallable, renderRecallHint } from "../ref-grammar.js";
import { textTokens, threadTokens } from "../result-headroom.js";
import {
  DEFAULT_CLOUD_MIN_PROMPT_TOKENS_TO_MASK,
  DEFAULT_LOCAL_MIN_PROMPT_TOKENS_TO_MASK,
} from "../../harness-observation-masking.js";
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
 * `cadence: "batched"` moves the keep window in steps of `batchStride`, so passes
 * between boundaries leave the older messages byte-identical. `spillover` writes
 * an aged result longer than `spillover.minChars` to disk (`observation-spill.ts`)
 * and keeps a head+tail preview with its restore path; the file is the source,
 * the preview never claims a path that was not written.
 *
 * Never masked: control and meta tools, calls that failed (`preserve`) or never
 * ran (`notRun`), results carrying media parts, and content already short.
 * Message order, `toolCallId` and `toolName` are kept, so every tool_use stays
 * answered. Switch off (absent or `enabled: false`): returns `c` itself.
 */
const RECENT_TURN_PRESSURE_THRESHOLD = 0.5;
const RECENT_TURN_MODEST_MAX_CHARS = 4000;

export const observationMaskingStage = (c: AssemblyCtx): AssemblyCtx => {
  const cfg = c.harness?.observationMasking;
  if (cfg === undefined) return c;

  const minPromptTokens =
    cfg.minPromptTokensToMask ??
    (c.capability.supportsPromptCaching === true
      ? DEFAULT_CLOUD_MIN_PROMPT_TOKENS_TO_MASK
      : DEFAULT_LOCAL_MIN_PROMPT_TOKENS_TO_MASK);
  const promptTokens =
    textTokens(c.systemPrompt) + threadTokens(c.messages) + (c.tools.schemaTokens ?? 0);
  if (minPromptTokens > 0 && promptTokens < minPromptTokens) return c;
  const lowPressure =
    c.capability.window > 0 && promptTokens / c.capability.window < RECENT_TURN_PRESSURE_THRESHOLD;

  const resultEvents = new Map<string, Extract<AgentEvent, { kind: "tool_result" }>>();
  for (const e of c.log.events) if (e.kind === "tool_result") resultEvents.set(e.callId, e);

  // Protect all tool_result messages from the most recent assistant tool-call turn (Turn N),
  // and capture Turn N-1 call IDs so modest (<= 4000 char) outputs stay unmasked at low pressure.
  const latestTurnCallIds = new Set<string>();
  const previousTurnCallIds = new Set<string>();
  let assistantToolTurnsSeen = 0;
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const m = c.messages[i]!;
    if (m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      const target = assistantToolTurnsSeen === 0 ? latestTurnCallIds : previousTurnCallIds;
      for (const tc of m.toolCalls as ReadonlyArray<{ readonly id?: string }>) {
        if (typeof tc.id === "string" && tc.id.length > 0) target.add(tc.id);
      }
      assistantToolTurnsSeen++;
      if (assistantToolTurnsSeen >= 2) break;
    }
  }

  // Executed tool results in thread order; the last `keep` stay verbatim.
  const executed: number[] = [];
  c.messages.forEach((m, i) => {
    if (m.role === "tool_result" && resultEvents.get(m.toolCallId ?? "")?.notRun !== true) executed.push(i);
  });
  const past = Math.max(0, executed.length - cfg.keepRecentToolResults);
  // Batched: the masked prefix only grows at stride boundaries, so passes between them leave it byte-identical.
  const boundary = cfg.cadence === "batched" ? Math.floor(past / cfg.batchStride) * cfg.batchStride : past;
  const older = new Set(
    executed.slice(0, boundary).filter((idx) => {
      const callId = c.messages[idx]?.role === "tool_result" ? c.messages[idx]?.toolCallId : undefined;
      return callId === undefined || !latestTurnCallIds.has(callId);
    }),
  );
  const obsSeqOf = new Map<number, number>(executed.map((messageIndex, seq) => [messageIndex, seq]));

  const recallCallable = offersRecall(c.tools.schemas);
  const traceMessages: MessageTrace[] = [...c.trace.messages];
  const spills: ObservationSpillTrace[] = [];
  let masked = 0;
  let previews = 0;

  const messages = c.messages.map((m, i) => {
    if (!older.has(i) || m.role !== "tool_result" || typeof m.content !== "string") return m;
    const ev = resultEvents.get(m.toolCallId ?? "");
    if (ev === undefined || ev.preserve === true || ev.parts !== undefined) return m;
    const tool = m.toolName ?? "tool";
    if (NEVER_MASK_TOOLS.has(tool) || m.content.length <= cfg.minCharsToMask) return m;
    if (
      lowPressure &&
      cfg.keepRecentToolResults >= 2 &&
      m.toolCallId !== undefined &&
      previousTurnCallIds.has(m.toolCallId) &&
      m.content.length <= RECENT_TURN_MODEST_MAX_CHARS
    ) {
      return m;
    }

    const prior = traceMessages[i];
    const sameMessage = prior !== undefined && prior.role === "tool_result" && prior.ref === ev.ref;
    const chars = sameMessage && prior.rawChars !== undefined ? prior.rawChars : m.content.length;
    const lines = m.content.split("\n").length;
    const stored = c.store.get(ev.ref);
    // `project.ts` persists masked `res_<hex>` handles into `spilledRefs` (synced to
    // `currentScratchpadStore` before the model call), so they are 100% recallable too.
    const pointer =
      stored?.recallable === true
        ? recallHintIfCallable(ev.ref, "full", recallCallable)
        : recallCallable && sameMessage && ev.ref.startsWith("res_") && stored !== undefined
          ? renderRecallHint(ev.ref, "full")
          : undefined;
    const header =
      `[observation masked: ${tool} returned ${chars} chars / ${lines} lines; ref ${ev.ref}` +
      `${pointer !== undefined ? `; re-read with ${pointer}` : ""}]`;
    let content = header;
    const spillCfg = cfg.spillover;
    if (spillCfg !== undefined) {
      // The full stored text when it is a string; else what the model was shown.
      const raw = typeof stored?.value === "string" ? stored.value : m.content;
      if (raw.length > spillCfg.minChars) {
        const out = spillObservation({
          raw,
          toolName: tool,
          obsSeq: obsSeqOf.get(i) ?? 0,
          header,
          previewChars: spillCfg.previewChars,
          ...(c.spillover !== undefined ? { target: c.spillover } : {}),
          ...(pointer !== undefined ? { recallKey: ev.ref, recallCallable } : {}),
        });
        content = out.content;
        previews++;
        if (out.spill !== undefined) spills.push(out.spill);
      }
    }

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
    trace: pushStage(
      { ...c.trace, messages: traceMessages, ...(spills.length > 0 ? { spills } : {}) },
      "observationMasking",
      previews > 0 ? `${masked} masked, ${previews} previewed, ${spills.length} spilled` : `${masked} masked`,
    ),
  };
};
