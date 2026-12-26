// File: src/assembly/result-headroom.ts
//
// Which cut tool results the window has room to keep whole.
//
// The per-tier result cap (`toolResultPreserveBudget`) is a floor for context
// pressure, not a standing limit. Trace 01M94N20KBZXPEPF9SWPAXRF0A (tier local,
// window 32768): every older file-read was cut to 1200 chars while the largest
// prompt of the run used 56% of the window; the model spent turns re-reading
// the files through code-execute. Rule: an older result renders whole when the
// projected prompt (system prompt + tool schemas + messages) still fits the
// window minus the output reserve, newest result first.
//
// Tokens come from the shared estimator (`estimateTokenCount`, llm-provider);
// the reserve is the capability's `outputBudget`, the one compaction uses.

import { Effect } from "effect";
import { estimateTokenCount } from "@reactive-agents/llm-provider";
import type { MessageContent } from "@reactive-agents/core";
import type { ProviderRequest } from "./types.js";
import { MEDIA_PART_CHARS } from "./content-chars.js";

/** Chars per token for the fixed media-part cost (the assembly's ×4 proxy). */
const MEDIA_CHARS_PER_TOKEN = 4;

/** Estimated tokens of `text` (the shared estimator; 0 for empty text). */
export function textTokens(text: string): number {
  if (text.length === 0) return 0;
  return Effect.runSync(estimateTokenCount([{ role: "user", content: text }]));
}

function contentTokens(content: MessageContent): number {
  if (typeof content === "string") return textTokens(content);
  let text = "";
  let media = 0;
  for (const p of content) {
    if (p.type === "text") text += p.text;
    else media++;
  }
  return textTokens(text) + Math.ceil((media * MEDIA_PART_CHARS) / MEDIA_CHARS_PER_TOKEN);
}

/** Estimated tokens of a projected message thread, tool calls included. */
export function threadTokens(messages: ProviderRequest["messages"]): number {
  let total = 0;
  for (const m of messages) {
    total += contentTokens(m.content);
    if (m.toolCalls !== undefined) total += textTokens(JSON.stringify(m.toolCalls));
  }
  return total;
}

/** One result the floor cut, with its whole and previewed renders. */
export interface CutResult<K> {
  readonly key: K;
  readonly fullText: string;
  readonly preview: string;
}

/** Fraction of `inputBudget` headroom restoration may fill (leaves 25% safety margin). */
export const HEADROOM_SAFETY_FACTOR = 0.75;

/**
 * The cut results to keep whole: walk `cut` newest first and keep each one
 * whose extra tokens (whole minus preview) fit the remaining `headroomTokens`
 * and whose `fullText.length` does not exceed `maxResultChars` (when supplied).
 * A result too large for what is left is skipped; an older, smaller one may
 * still fit.
 */
export function keepWithinHeadroom<K>(
  cut: readonly CutResult<K>[],
  headroomTokens: number,
  maxResultChars?: number,
): ReadonlySet<K> {
  const keep = new Set<K>();
  let left = headroomTokens;
  for (let i = cut.length - 1; i >= 0 && left > 0; i--) {
    const r = cut[i]!;
    if (maxResultChars !== undefined && r.fullText.length > maxResultChars) continue;
    const extra = textTokens(r.fullText) - textTokens(r.preview);
    if (extra <= left) {
      keep.add(r.key);
      left -= extra;
    }
  }
  return keep;
}
