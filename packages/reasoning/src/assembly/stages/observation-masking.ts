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
  DEFAULT_MASKING_PRESSURE_THRESHOLD,
} from "../../harness-observation-masking.js";
import { DELEGATION_COMPANION, HARNESS_PSEUDO_TOOLS, META_TOOLS } from "../../kernel/state/kernel-constants.js";

/** Canonical prefix for write-once immutable masked observation placeholders. */
export const MASKED_OBSERVATION_PREFIX = "[observation masked:";

/** True when a tool result is already a canonical masked placeholder (write-once immutable). */
export function isMaskedObservation(content: string): boolean {
  return content.startsWith(MASKED_OBSERVATION_PREFIX);
}

/** Estimated token size of a single canonical compact masked placeholder line. */
const COMPACT_PLACEHOLDER_TOKENS = 28;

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
 * Observation masking (harness switch `observationMasking`, default ON with
 * pressure-gated coarse batched cadence).
 *
 * Runs after `projectResultsStage` and before `compactHistoryStage`. Keeps the
 * newest `keepRecentToolResults` executed tool results verbatim; each older
 * tool result longer than `minCharsToMask` becomes one canonical compact
 * placeholder naming the tool, its size, its ref, and (when offered) its recall
 * cue. Masked placeholders are write-once immutable: an already-masked message
 * is never re-rewritten or stripped.
 *
 * `cadence: "batched"` (default) is pressure-gated: it performs ZERO masking
 * below `pressureThreshold` (default 55% of `capability.window`). When
 * utilization crosses `>= pressureThreshold`, a single deterministic coarse
 * sweep masks all eligible older observations outside `keepRecentToolResults`,
 * opening real headroom (~35-40%+) so subsequent turns remain append-only with
 * a warm KV cache until the next coarse epoch threshold is crossed.
 *
 * Never masked: control and meta tools, calls that failed (`preserve`) or never
 * ran (`notRun`), results carrying media parts, already-masked placeholders,
 * and content already short.
 */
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

  const resultEvents = new Map<string, Extract<AgentEvent, { kind: "tool_result" }>>();
  for (const e of c.log.events) if (e.kind === "tool_result") resultEvents.set(e.callId, e);

  // Protect all tool_result messages from the most recent assistant tool-call turn (Turn N).
  const latestTurnCallIds = new Set<string>();
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const m = c.messages[i]!;
    if (m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      for (const tc of m.toolCalls as ReadonlyArray<{ readonly id?: string }>) {
        if (typeof tc.id === "string" && tc.id.length > 0) latestTurnCallIds.add(tc.id);
      }
      break;
    }
  }

  // Executed tool results in thread order; the last `keepRecentToolResults` stay verbatim.
  const executed: number[] = [];
  const executedSet = new Set<number>();
  c.messages.forEach((m, i) => {
    if (m.role === "tool_result" && resultEvents.get(m.toolCallId ?? "")?.notRun !== true) {
      executed.push(i);
      executedSet.add(i);
    }
  });
  const past = Math.max(0, executed.length - cfg.keepRecentToolResults);

  const isEligible = (msgIdx: number): boolean => {
    const m = c.messages[msgIdx];
    if (m === undefined || m.role !== "tool_result" || typeof m.content !== "string") return false;
    if (isMaskedObservation(m.content)) return false;
    const ev = resultEvents.get(m.toolCallId ?? "");
    if (ev === undefined || ev.preserve === true || ev.parts !== undefined) return false;
    const tool = m.toolName ?? "tool";
    return !NEVER_MASK_TOOLS.has(tool) && m.content.length > cfg.minCharsToMask;
  };

  let boundary: number;
  if (cfg.cadence === "immediate") {
    boundary = past;
  } else if (c.capability.window > 0) {
    // Pure deterministic coarse-epoch simulation: replay executed results in
    // chronological order so turns between pressure sweeps compute the EXACT
    // same masked prefix and stay 100% append-only for warm KV cache.
    const pressureThreshold = cfg.pressureThreshold ?? DEFAULT_MASKING_PRESSURE_THRESHOLD;
    const nonExecutedTokens = threadTokens(c.messages.filter((_, i) => !executedSet.has(i)));
    let runningTokens = textTokens(c.systemPrompt) + (c.tools.schemaTokens ?? 0) + nonExecutedTokens;
    const itemTokens = executed.map((msgIdx) => {
      const m = c.messages[msgIdx]!;
      return m.role === "tool_result" && typeof m.content === "string" ? textTokens(m.content) : 0;
    });
    const itemEligible = executed.map((msgIdx) => isEligible(msgIdx));
    let maskedEnd = 0;
    for (let seq = 0; seq < executed.length; seq++) {
      runningTokens += itemTokens[seq]!;
      const eligibleEnd = Math.max(maskedEnd, seq + 1 - cfg.keepRecentToolResults);
      if (runningTokens / c.capability.window >= pressureThreshold && eligibleEnd > maskedEnd) {
        for (let j = maskedEnd; j < eligibleEnd; j++) {
          if (itemEligible[j]) {
            runningTokens -= Math.max(0, itemTokens[j]! - COMPACT_PLACEHOLDER_TOKENS);
          }
        }
        maskedEnd = eligibleEnd;
      }
    }
    boundary = maskedEnd;
  } else {
    boundary = Math.floor(past / cfg.batchStride) * cfg.batchStride;
  }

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
    // Write-once immutable: never re-rewrite or strip an already-masked placeholder.
    if (isMaskedObservation(m.content)) return m;
    const ev = resultEvents.get(m.toolCallId ?? "");
    if (ev === undefined || ev.preserve === true || ev.parts !== undefined) return m;
    const tool = m.toolName ?? "tool";
    if (NEVER_MASK_TOOLS.has(tool) || m.content.length <= cfg.minCharsToMask) return m;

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
      `${MASKED_OBSERVATION_PREFIX} ${tool} returned ${chars} chars / ${lines} lines; ref ${ev.ref}` +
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
