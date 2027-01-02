// File: src/assembly/result-headroom.ts
//
// Estimated tokens of projected text and threads, from the shared estimator
// (`estimateTokenCount`, llm-provider).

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
