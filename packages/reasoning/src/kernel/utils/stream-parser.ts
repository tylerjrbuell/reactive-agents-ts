// File: src/kernel/utils/stream-parser.ts
/**
 * Thinking model support — extract and strip <think>...</think> blocks.
 *
 * Models like qwen3.5, DeepSeek-R1, and QwQ embed internal reasoning in
 * <think>...</think> blocks. These MUST be stripped before parsing to prevent:
 * - Parser poisoning: hypothetical ACTION/FINAL ANSWER inside <think> treated as real
 * - Context bloat: thinking re-sent as context, inflating tokens
 * - Task confusion: model's internal brainstorm treated as the response
 */

/** Regex matching <think>...</think> blocks (case insensitive, non-greedy) */
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;

/** Regex matching unclosed <think> tags — strip from <think> to end of string */
const UNCLOSED_THINK_RE = /<think>[\s\S]*$/i;

/**
 * Extract thinking blocks and clean content from LLM response text.
 *
 * @returns `thinking` — concatenated content of all <think> blocks (null if none)
 * @returns `content` — the text with all <think> blocks removed
 */
export function extractThinking(text: string): {
  thinking: string | null;
  content: string;
} {
  // Fast path: no think tags at all
  if (!text) return { thinking: null, content: text };
  if (!/<think/i.test(text)) return { thinking: null, content: text };

  // Collect all thinking blocks
  const thinkingParts: string[] = [];
  let content = text.replace(THINK_BLOCK_RE, (match) => {
    // Extract inner content (strip the tags themselves)
    const inner = match.replace(/<\/?think>/gi, "").trim();
    if (inner.length > 0) {
      thinkingParts.push(inner);
    }
    return "";
  });

  // Handle unclosed <think> tag — strip from <think> to end
  if (UNCLOSED_THINK_RE.test(content)) {
    const unclosedMatch = content.match(UNCLOSED_THINK_RE);
    if (unclosedMatch) {
      const inner = unclosedMatch[0].replace(/<think>/i, "").trim();
      if (inner.length > 0) {
        thinkingParts.push(inner);
      }
      content = content.replace(UNCLOSED_THINK_RE, "");
    }
  }

  // Clean up: collapse multiple blank lines, trim
  content = content.replace(/\n{3,}/g, "\n\n").trim();

  return {
    thinking: thinkingParts.length > 0 ? thinkingParts.join("\n\n") : null,
    content,
  };
}

/**
 * Strip all <think>...</think> blocks from text.
 * Shorthand for `extractThinking(text).content`.
 */
export function stripThinking(text: string): string {
  return extractThinking(text).content;
}

/**
 * Minimum maxTokens budget for any LLM call that may receive output from a
 * thinking model (qwen3, DeepSeek-R1, QwQ, cogito). Thinking preambles
 * routinely consume 500–1500 tokens before the parseable answer appears;
 * budgets below this floor silently truncate the real output.
 *
 * Aligns with the structured-output budget bumped 500→2048 in commit 6da177e5.
 */
export const THINKING_SAFE_MIN_TOKENS = 2048;

/**
 * Result of {@link extractThinkingSafeContent}.
 *
 * - `content` — usable string for downstream parsing (never null; empty string
 *   when every fallback was exhausted).
 * - `recovered` — `true` when any stripping or fallback occurred. `false` only
 *   when the response was already clean (no think tags, content non-empty).
 * - `thinking` — extracted thinking trace, preferring the in-band
 *   `<think>...</think>` payload, falling back to a provider-supplied
 *   `response.thinking` field. `null` when none is available.
 */
export interface ThinkingSafeResponse {
  content: string;
  recovered: boolean;
  thinking: string | null;
}

/**
 * Defensive thinking-aware content extractor for kernel LLM call sites.
 *
 * Cascading fallback chain (gold-standard pattern from reflexion.ts:271-279):
 *   1. Strip `<think>...</think>` from response.content → if non-empty, use it.
 *   2. Else fall back to the extracted thinking payload (model put the answer
 *      inside the think block).
 *   3. Else fall back to a provider-separated `response.thinking` field
 *      (Ollama's `think: true` mode).
 *   4. Else return the raw `response.content` (may be empty) so callers can
 *      apply their own empty-string semantics.
 *
 * `recovered` is `true` whenever we did anything besides "clean content was
 * already non-empty and had no think tags" — useful for logging visibility
 * into how often thinking-budget pressure is biting in production.
 */
export function extractThinkingSafeContent(
  response: { content: string; thinking?: string },
): ThinkingSafeResponse {
  const rawContent = typeof response.content === "string" ? response.content : "";
  const providerThinking =
    typeof response.thinking === "string" && response.thinking.length > 0
      ? response.thinking
      : null;

  // Fast path: empty raw content. If provider supplies thinking we recover
  // through it; otherwise everything is empty and the safety net engaged
  // (recovered=true so callers can log the degraded case).
  if (!rawContent) {
    if (providerThinking) {
      return {
        content: providerThinking,
        recovered: true,
        thinking: providerThinking,
      };
    }
    return {
      content: "",
      recovered: true,
      thinking: null,
    };
  }

  const { thinking: extractedThinking, content: cleanContent } =
    extractThinking(rawContent);

  const trimmedClean = cleanContent.trim();
  const hadThinkTags = extractedThinking !== null || trimmedClean !== rawContent.trim();

  // 1. Clean content non-empty → primary path. recovered iff we stripped.
  if (trimmedClean.length > 0) {
    return {
      content: trimmedClean,
      recovered: hadThinkTags,
      thinking: extractedThinking ?? providerThinking,
    };
  }

  // 2. Extracted thinking has substance → use it as content fallback.
  if (extractedThinking && extractedThinking.length > 0) {
    return {
      content: extractedThinking,
      recovered: true,
      thinking: extractedThinking,
    };
  }

  // 3. Provider-separated thinking → use it as content fallback.
  if (providerThinking) {
    return {
      content: providerThinking,
      recovered: true,
      thinking: providerThinking,
    };
  }

  // 4. Nothing usable — return raw content (may be empty); flag recovered
  // so callers can log that the safety net engaged.
  return {
    content: rawContent,
    recovered: true,
    thinking: null,
  };
}

/**
 * Content extractor for calls whose text becomes the run's DELIVERABLE (step
 * results, synthesis, solve, terminal render).
 *
 * Strips `<think>...</think>` (and an unclosed trailing `<think>`) from
 * `response.content` and returns what is left, trimmed. Unlike
 * {@link extractThinkingSafeContent} it never falls back to the model's
 * thinking: thinking is the model's working, not its answer. Run
 * 01M75SJ5SXXHSA63BKXM2R2P77 shipped "Let me check the workspace..." as a
 * succeeded answer because a deliverable site used the thinking fallback.
 * An empty string means "no answer" and callers treat it that way.
 *
 * Parse-only call sites (scores, JSON, classifications) may keep
 * `extractThinkingSafeContent`: there a value found in thinking is checked by
 * the parser, never shown to the user.
 */
export function extractDeliverableContent(response: { content: string; thinking?: string }): string {
  const rawContent = typeof response.content === "string" ? response.content : "";
  if (!rawContent) return "";
  return extractThinking(rawContent).content.trim();
}

// ── FINAL ANSWER regex (local copy to avoid circular dependency with tool-utils) ──
const FA_RE = /(?:\*{0,2})final\s*answer(?:\*{0,2})\s*[:：]\s*/i;

// ── ACTION regex ──
const ACTION_RE = /ACTION:\s*([\w\-/]+)\s*\(/i;

// ── Code block regex ──
const CODE_BLOCK_RE = /```[\s\S]*?```/g;

/**
 * Extract structured value from the thinking field when content is deficient.
 *
 * Thinking models (cogito, qwen3.5, DeepSeek-R1) sometimes put the real answer
 * in the thinking field and emit only a tiny fragment as content. This function
 * attempts to rescue usable output by checking for:
 *
 * 1. **FINAL ANSWER** — explicit answer marker in thinking
 * 2. **ACTION** — tool call the model intended to make
 * 3. **Code blocks** — code output that IS the answer
 * 4. **Last substantive paragraph** — the concluding analysis (GATED — see
 *    `exchangeTruncated`; branches 1-3 act on model-emitted STRUCTURE and are
 *    always allowed, branch 4 guesses from unlabeled prose)
 *
 * @param thinking - The model's thinking output
 * @param content - The deficient content (< 50 chars)
 * @param options - Rescue-context flags
 * @param options.exchangeTruncated - True when the exchange's stop reason
 * indicates generation was CUT before the model finished (max_tokens /
 * stop_sequence). W1.5-defect gate: a non-empty visible answer at a natural
 * stop IS the deliverable — post-w1 S2 shipped 525-1,915-char branch-4
 * reasoning tails over the model's correct terse '3052' (5/5 runs, commit
 * 909a1b98). With this flag false/absent, the unlabeled prose fallback (branch
 * 4) never fires, even when visible content is EMPTY: unlabelled thinking at a
 * natural stop is not an answer (run 01M8WDC8TYVHB07XSREC5WT7ZP). With it
 * true, the cut-off exchange's conclusion may still be rescued from prose.
 * @returns Rescued content, or null if thinking doesn't contain usable output
 */
export function rescueFromThinking(
  thinking: string,
  content: string,
  options?: { readonly exchangeTruncated?: boolean },
): string | null {
  if (!thinking || thinking.length === 0) return null;

  // 1. FINAL ANSWER in thinking — extract the answer portion
  const faMatch = thinking.match(new RegExp(FA_RE.source + "([\\s\\S]*)", "i"));
  if (faMatch?.[1]?.trim()) {
    return `FINAL ANSWER: ${faMatch[1].trim()}`;
  }

  // 2. ACTION in thinking — the model intended a tool call
  if (ACTION_RE.test(thinking)) {
    // Find the ACTION line and everything after it
    const actionIdx = thinking.search(ACTION_RE);
    if (actionIdx >= 0) {
      // Include some context before the action (last paragraph)
      const beforeAction = thinking.slice(0, actionIdx);
      const lastPara = beforeAction.split(/\n\n/).filter(p => p.trim()).pop() ?? "";
      return `${lastPara}\n\n${thinking.slice(actionIdx)}`.trim();
    }
  }

  // 3. Code blocks in thinking — the code IS the answer
  const codeBlocks = thinking.match(CODE_BLOCK_RE);
  if (codeBlocks && codeBlocks.length > 0) {
    // Include the paragraph before the first code block for context
    const firstBlockIdx = thinking.indexOf(codeBlocks[0]!);
    const beforeBlock = thinking.slice(0, firstBlockIdx);
    const lastPara = beforeBlock.split(/\n\n/).filter(p => p.trim()).pop() ?? "";
    // Include content after code blocks too (may have explanation)
    const afterLastBlock = thinking.slice(
      thinking.lastIndexOf(codeBlocks[codeBlocks.length - 1]!) + codeBlocks[codeBlocks.length - 1]!.length,
    ).trim();
    const parts = [lastPara, ...codeBlocks, afterLastBlock].filter(Boolean);
    return parts.join("\n\n");
  }

  // 4. Last substantive paragraph (> 80 chars) — likely the conclusion.
  // W1.5-defect gate: this is the only branch that returns UNLABELED prose.
  // When the exchange stopped naturally, the visible content (even terse,
  // even < 50 chars) IS the model's answer — do not overwrite it with
  // reasoning prose. When the visible content is EMPTY at a natural stop,
  // the model gave no answer: unlabelled thinking is evidence, never the
  // deliverable (run 01M8WDC8TYVHB07XSREC5WT7ZP shipped gemma4 thinking as
  // result.output). Prose fallback stays reachable only for a truncated
  // exchange whose conclusion never made it to the visible channel.
  const proseFallbackAllowed = options?.exchangeTruncated === true;
  const paragraphs = proseFallbackAllowed
    ? thinking.split(/\n\n/).filter(p => p.trim().length > 80)
    : [];
  if (paragraphs.length > 0) {
    // Use the last 1-2 substantive paragraphs
    return paragraphs.slice(-2).join("\n\n");
  }

  // Nothing usable found
  return null;
}

/**
 * Exchange stop reasons that indicate generation was CUT before the model
 * finished (as opposed to a natural conclusion). The W1.5-defect prose-
 * fallback gate in {@link rescueFromThinking} distinguishes the two: an
 * `end_turn` exchange's short visible content is the model's FINISHED answer
 * (keep it); a cut exchange's short visible content is a truncation artifact
 * whose conclusion may still live in the thinking channel (allow the rescue).
 *
 * The provider union (llm-provider `StopReasonSchema`) has no `"length"`
 * literal — Ollama-style length truncation is mapped to `"max_tokens"` at
 * the adapter boundary (see the content_complete stopReason JSDoc). In the
 * reactive kernel a `max_tokens` exchange normally diverts into the
 * output-token recovery branch before reaching the rescue site; it is kept
 * in this set so the predicate remains the honest "was this cut?" question
 * rather than an accidental re-derivation of control flow.
 */
const TRUNCATING_STOP_REASONS: readonly string[] = ["max_tokens", "stop_sequence"];

/**
 * True when the given exchange stop reason indicates the response was
 * truncated (cut) rather than concluded naturally. Unknown/absent stop
 * reasons are treated as NOT truncated (safe side: a non-empty visible
 * answer survives).
 *
 * @param stopReason - The exchange's stop reason, as recorded by the stream
 * accumulator on the LLM response object.
 */
export function isTruncatingStopReason(stopReason: string | undefined): boolean {
  return stopReason !== undefined && TRUNCATING_STOP_REASONS.includes(stopReason);
}
