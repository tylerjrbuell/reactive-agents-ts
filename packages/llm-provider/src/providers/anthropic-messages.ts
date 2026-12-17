import type { InputModality } from "../capabilities.js";
import type { CacheControl, ContentBlock, ImageSource, LLMMessage } from "../types.js";
import { routeMedia, type ContentPolicy, type DegradedPart, type ImageWireRules, type MediaBlock } from "../content-parts.js";

// Anthropic Messages API conversion (moved out of anthropic.ts, Plan 9 Phase 4
// stage E provider side).

/** Input modalities of the Anthropic Messages wire format. */
export const ANTHROPIC_INPUT_MODALITIES: readonly InputModality[] = ["text", "image"];

/**
 * Images ride `image` blocks on user turns and inside `tool_result` content.
 * The SDK in use (`@anthropic-ai/sdk` 0.30) types the image source as base64
 * only, so URL sources become stubs; so do images on assistant turns.
 */
export const ANTHROPIC_IMAGE_RULES: ImageWireRules = { url: false, roles: ["user", "tool"] };

type AnthropicRole = "user" | "assistant";

/** An Anthropic wire text block. */
export type AnthropicTextBlock = { type: "text"; text: string; cache_control?: CacheControl };
type AnthropicImageBlock = {
  type: "image";
  source: { type: "base64"; media_type: ImageSource["media_type"]; data: string };
  cache_control?: CacheControl;
};

/** One Anthropic wire content block (the subset this adapter sends). */
export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | { type: "tool_use"; id: string; name: string; input: unknown; cache_control?: CacheControl }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | Array<AnthropicTextBlock | AnthropicImageBlock>;
      cache_control?: CacheControl;
    };

/** One Anthropic wire message. */
export type AnthropicMessage = {
  role: AnthropicRole;
  content: string | AnthropicContentBlock[];
};

/**
 * Convert messages to Anthropic wire messages (system messages are skipped:
 * they go through the top-level `system` field). Image blocks map to base64
 * `image` blocks or a degradation stub in place; text, tool_use and
 * tool_result blocks pass through unchanged, so text-only requests keep their
 * exact wire shape.
 *
 * @param messages — provider-neutral messages
 * @param policy — the per-request content policy
 * @returns wire messages plus the degradations to emit
 */
export const toAnthropicMessages = (
  messages: readonly LLMMessage[],
  policy: ContentPolicy,
): { readonly messages: AnthropicMessage[]; readonly degraded: readonly DegradedPart[] } => {
  const degraded: DegradedPart[] = [];
  // Images map natively; audio and file blocks have no Anthropic wire slot
  // (rules carry no audio slot), so they always come back as text.
  const image = (block: MediaBlock, role: LLMMessage["role"]): AnthropicTextBlock | AnthropicImageBlock => {
    const route = routeMedia(block, role, policy, ANTHROPIC_IMAGE_RULES);
    if (route.kind === "text") {
      if (route.degraded !== undefined) degraded.push(route.degraded);
      return { type: "text", text: route.text };
    }
    // ANTHROPIC_IMAGE_RULES.url is false, so a sent source is always base64.
    return { type: "image", source: { type: "base64", media_type: route.source.media_type, data: route.source.data } };
  };
  const isMedia = (b: ContentBlock): b is MediaBlock => b.type === "image" || b.type === "audio" || b.type === "file";

  const out = messages.flatMap((m): AnthropicMessage[] => {
    if (m.role === "system") return [];
    if (m.role === "tool") {
      const content =
        typeof m.content === "string"
          ? m.content
          : m.content.map((b) => (isMedia(b) ? image(b, "tool") : b));
      return [{ role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content }] }];
    }
    if (typeof m.content === "string") return [{ role: m.role, content: m.content }];
    const role = m.role;
    return [{ role, content: m.content.map((b): AnthropicContentBlock => (isMedia(b) ? image(b, role) : b)) }];
  });
  return { messages: out, degraded };
};

/**
 * Put an explicit cache breakpoint on the last content block of the last
 * stable message (GH #355). The top-level automatic breakpoint lands on the
 * final block, which for an agent loop is the volatile tail rewritten each
 * iteration, so on its own it writes the whole input every call and never
 * reads. Marking the last stable block gives the cache a prefix that repeats
 * byte for byte.
 *
 * `stableMessageCount` counts leading REQUEST messages (system messages
 * included; they have no wire message, so they are skipped when mapping to
 * `wire`). Returns `wire` itself, unchanged, when the count is absent, not a
 * positive finite number, covers every message (the automatic breakpoint
 * already sits there), or maps to no earlier wire message.
 *
 * @param messages — the provider-neutral request messages `wire` came from
 * @param wire — output of {@link toAnthropicMessages}
 * @param stableMessageCount — leading messages identical to the previous call
 * @param cacheControl — the marker to place (same TTL as the top-level one)
 * @returns `wire`, or a copy with one block marked (input is never mutated)
 */
export const applyStableBreakpoint = (
  messages: readonly LLMMessage[],
  wire: AnthropicMessage[],
  stableMessageCount: number | undefined,
  cacheControl: CacheControl,
): AnthropicMessage[] => {
  const n = stableMessageCount;
  if (n === undefined || !Number.isFinite(n) || n <= 0 || n >= messages.length) return wire;
  const wireIndex = messages.slice(0, Math.floor(n)).filter((m) => m.role !== "system").length - 1;
  const target = wire[wireIndex];
  if (target === undefined || wireIndex < 0 || wireIndex >= wire.length - 1) return wire;

  let marked: AnthropicMessage;
  if (typeof target.content === "string") {
    marked = { role: target.role, content: [{ type: "text", text: target.content, cache_control: cacheControl }] };
  } else if (target.content.length === 0) {
    return wire;
  } else {
    const last = target.content[target.content.length - 1]!;
    // A marker the caller already set stays as is (never duplicated or lost).
    marked = {
      role: target.role,
      content: [...target.content.slice(0, -1), { ...last, cache_control: last.cache_control ?? cacheControl }],
    };
  }
  return wire.map((m, i) => (i === wireIndex ? marked : m));
};

/**
 * Opt-in cache breakpoint on the system block (`LLMConfig.cacheSystemPrompt`).
 * With the knob on and a non-empty prompt, the string becomes
 * `[{ type: "text", text, cache_control }]`, so the system prefix is cached
 * on its own and iteration 1 of a repeat run can read it. Knob off, absent or
 * empty prompt: the input comes back unchanged (a plain string stays a plain
 * string, byte-identical to before).
 *
 * @param systemPrompt — the request system prompt
 * @param enabled — `config.cacheSystemPrompt`
 * @param cacheControl — the marker to place (same TTL as the top-level one)
 * @returns the original prompt, or a one-block array carrying the marker
 */
export const applySystemBreakpoint = (
  systemPrompt: string | undefined,
  enabled: boolean | undefined,
  cacheControl: CacheControl,
): string | AnthropicTextBlock[] | undefined =>
  enabled === true && systemPrompt !== undefined && systemPrompt !== ""
    ? [{ type: "text", text: systemPrompt, cache_control: cacheControl }]
    : systemPrompt;
