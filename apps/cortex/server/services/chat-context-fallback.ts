import { resolveCapability } from "@reactive-agents/llm-provider";
import type { AgentStreamEvent } from "@reactive-agents/runtime";
import { contextLevel, pressureWindowOf } from "@reactive-agents/ui-core";
import type { StoredContext } from "../db/chat-queries.js";

type ContextPressureEvent = Extract<AgentStreamEvent, { _tag: "ContextPressure" }>;

/**
 * A pressure event as the turn's stored context reading. A guessed window
 * (`windowSource: "estimated"`) is kept and marked `windowEstimated`; a guess the
 * prompt already filled is disproven and leaves tokens only. Same rule as the
 * live chat store (ui-core `pressureWindowOf`), so a reload reads what streamed.
 */
export function storedContextOfPressure(event: ContextPressureEvent): StoredContext {
  const { tokensUsed, utilizationPct, level } = event;
  const w = pressureWindowOf(event);
  if (!w) return { tokensUsed };
  return { tokensUsed, windowTokens: w.tokens, utilizationPct, level, ...(w.estimated ? { windowEstimated: true } : {}) };
}

/**
 * Preserve the turn's peak context reading across a tiny wrap-up / `tools-withheld`
 * pass (e.g. 437 tokens after a 63.9k-token iteration) so the header meter does not
 * drop to ~0% on completion. When `compacted` is true (a mid-turn compaction genuinely
 * shrunk the prompt), the new post-compaction reading replaces the previous peak.
 */
export function mergeTurnContext(
  previous: StoredContext | undefined,
  next: StoredContext,
  compacted = false,
): StoredContext {
  if (!previous || compacted) return next;
  return next.tokensUsed >= previous.tokensUsed ? next : previous;
}

/**
 * Context-window reading for providers that never report one on the stream.
 *
 * Note (2026-12-06): the kernel now publishes `ContextPressure` on every correlated call
 * that reports prompt tokens, on the capability row or, for an unknown model, a guessed
 * window marked `windowSource: "estimated"`. This fallback then only fires when a
 * `TokenUsage` arrives before the turn's first real reading. The history below is why it exists.
 *
 * The framework used to emit `ContextPressure` only when the provider surfaced the exact
 * window it used (`resolvedParams.contextWindow`, set by Ollama alone), so a hosted
 * model (OpenAI, Anthropic, Gemini) streams tokens and cost but no reading and the
 * chat meter says "no reading yet". When a call reports its prompt tokens and the
 * framework capability for that (provider, model) is a real row (never the
 * conservative `fallback`, which would show a made-up window), this derives the same
 * event from them. A real `ContextPressure` on the stream always wins: once one is
 * seen, nothing more is synthesized.
 */
export interface ContextFallback {
  /** Feed every stream event; returns a derived `ContextPressure` to emit after this one, if any. */
  readonly observe: (event: AgentStreamEvent) => ContextPressureEvent | undefined;
}

/** Window of a model from the framework capability table, or undefined when it is only the fallback. */
export function knownWindowTokens(provider: string, model: string): number | undefined {
  const cap = resolveCapability(provider, model);
  return cap.source === "fallback" || cap.maxContextTokens <= 0 ? undefined : cap.maxContextTokens;
}

/** Pass a turn's stream through, adding the derived `ContextPressure` right after the call that reported its prompt tokens. */
export async function* withDerivedContext(source: AsyncIterable<AgentStreamEvent>): AsyncGenerator<AgentStreamEvent> {
  const fallback = makeContextFallback();
  for await (const event of source) {
    yield event;
    const derived = fallback.observe(event);
    if (derived) yield derived;
  }
}

/** One per turn: tracks whether the stream carried its own reading. */
export function makeContextFallback(windowOf: (provider: string, model: string) => number | undefined = knownWindowTokens): ContextFallback {
  let sawReal = false;
  return {
    observe(event) {
      if (event._tag === "ContextPressure") {
        sawReal = true;
        return undefined;
      }
      if (sawReal || event._tag !== "TokenUsage") return undefined;
      const used = event.tokensIn;
      if (typeof used !== "number" || used <= 0) return undefined;
      const window = windowOf(event.provider, event.model);
      if (window === undefined || window <= 0) return undefined;
      const utilizationPct = Math.round((used / window) * 100);
      return {
        _tag: "ContextPressure",
        tokensUsed: used,
        tokensAvailable: Math.max(0, window - used),
        utilizationPct,
        level: contextLevel(utilizationPct),
        // Only a real capability row reaches here (never the fallback guess).
        windowSource: "capability",
      };
    },
  };
}
