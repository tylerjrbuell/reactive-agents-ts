import { Effect, Context, Layer } from "effect";
import type { SemanticEntry, MemoryId, DailyLogEntry, MemoryLLM } from "../types.js";
import { ExtractionError } from "../errors.js";
import { containsSelfCapabilityClaim } from "../self-capability-claim.js";
import { containsToolGateRefusal, stripToolGateRefusals } from "../tool-gate-error.js";

// ─── Utilities ───

/**
 * Drop entries that state what the agent itself can or cannot do, or that
 * capture transient empty-arg tool-gate refusal messages. Tool and access
 * availability comes from each turn's live tool surface; empty-arg refusals
 * are per-turn faults that amplify looping when recalled.
 */
const withoutNoise = (
  entries: SemanticEntry[],
  selfNames: readonly string[] | undefined,
): SemanticEntry[] =>
  entries.filter(
    (e) =>
      !containsSelfCapabilityClaim(e.content, selfNames, e.tags) &&
      !containsToolGateRefusal(e.content),
  );

/**
 * Replace common relative date expressions with absolute ISO dates so that
 * extracted memories remain interpretable across sessions.
 */
function normalizeRelativeDates(content: string, now: Date): string {
  const ms = now.getTime();
  const d = (offsetDays: number) =>
    new Date(ms + offsetDays * 86_400_000).toISOString().slice(0, 10);
  const today     = d(0);
  const yesterday = d(-1);
  const tomorrow  = d(1);
  const lastWeek  = d(-7);
  const nextWeek  = d(7);
  const lastMonth = d(-30);

  return content
    .replace(/\beach\s+morning\b/gi, `each morning (around ${today})`)
    .replace(/\bearlier\s+today\b/gi, today)
    .replace(/\bthis\s+morning\b/gi, today)
    .replace(/\blast\s+night\b/gi, yesterday)
    .replace(/\byesterday\b/gi, yesterday)
    .replace(/\btoday\b/gi, today)
    .replace(/\btomorrow\b/gi, tomorrow)
    .replace(/\bthis\s+week\b/gi, `week of ${today}`)
    .replace(/\blast\s+week\b/gi, `week of ${lastWeek}`)
    .replace(/\bnext\s+week\b/gi, `week of ${nextWeek}`)
    .replace(/\blast\s+month\b/gi, `month of ${lastMonth}`)
    .replace(/\bthis\s+month\b/gi, `month of ${today}`);
}

// ─── Service Tag ───

export class MemoryExtractor extends Context.Tag("MemoryExtractor")<
  MemoryExtractor,
  {
    /**
     * Extract semantic memories from a conversation.
     * In Tier 1, this uses simple heuristic extraction (no LLM).
     * In Tier 2, this uses LLMService for intelligent extraction.
     */
    readonly extractFromConversation: (
      agentId: string,
      messages: readonly { role: string; content: string }[],
    ) => Effect.Effect<SemanticEntry[], ExtractionError>;

    /**
     * Extract episodic events from a conversation.
     */
    readonly extractEpisodic: (
      agentId: string,
      messages: readonly { role: string; content: string }[],
    ) => Effect.Effect<DailyLogEntry[], ExtractionError>;
  }
>() {}

// ─── Tier 1 Heuristic Implementation (no LLM required) ───

let idCounter = 0;
const nextId = (): MemoryId =>
  `mem-extract-${Date.now()}-${++idCounter}` as MemoryId;

/**
 * Build the Tier 1 heuristic extractor. `selfNames` are the agent's own names
 * (see `MemoryConfig.selfNames`).
 */
export const makeMemoryExtractorLive = (selfNames?: readonly string[]) => Layer.succeed(MemoryExtractor, {
  extractFromConversation: (agentId, messages) =>
    heuristicExtract(agentId, messages, selfNames, "Extraction failed"),

  extractEpisodic: (agentId, messages) =>
    Effect.try({
      try: () => {
        const entries: DailyLogEntry[] = [];
        const now = new Date();
        const today = now.toISOString().slice(0, 10);

        for (const msg of messages) {
          const cleaned = stripToolGateRefusals(msg.content).text.trim();
          if (cleaned.length < 10) continue;
          entries.push({
            id: nextId(),
            agentId,
            date: today,
            content: cleaned.slice(0, 500),
            eventType: "observation",
            createdAt: now,
            metadata: { role: msg.role },
          });
        }

        return entries.slice(0, 10);
      },
      catch: (e) =>
        new ExtractionError({
          message: `Episodic extraction failed: ${e}`,
          cause: e,
        }),
    }),
});

/** The Tier 1 heuristic extractor with no agent names. */
export const MemoryExtractorLive = makeMemoryExtractorLive();

// ─── Tier 2 LLM-Enhanced Implementation ───

const EXTRACTION_PROMPT = `Extract up to 5 long-term facts, decisions, or preferences from the conversation.
Return ONLY a compact JSON array with no prose or markdown fences:
[{"content":"1-2 sentence fact","importance":0.7,"tags":["tag"]}]
Return [] if nothing is worth remembering.
Rules: importance 0.0-1.0; 1-3 lowercase tags; skip pleasantries and filler; never extract statements about the assistant's own tools, access, abilities, or permissions.`;

/**
 * Extract the candidate memory array from a raw LLM extraction response.
 * Accepts a bare JSON array `[...]`, a wrapped object `{"memories":[...]}` or
 * `{"items":[...]}`, a single fact object `{"content":...}` (common under
 * Ollama `format: "json"`), or any of those forms embedded in markdown fences
 * / surrounding prose.
 */
function parseExtractionPayload(raw: string): unknown[] | null {
  const unwrap = (val: unknown): unknown[] | null => {
    if (Array.isArray(val)) return val;
    if (typeof val === "object" && val !== null) {
      const obj = val as Record<string, unknown>;
      if (Array.isArray(obj.memories)) return obj.memories;
      if (Array.isArray(obj.items)) return obj.items;
      if (
        typeof obj.content === "string" &&
        (obj.importance === undefined || typeof obj.importance === "number") &&
        (obj.tags === undefined || Array.isArray(obj.tags))
      ) {
        return [obj];
      }
    }
    return null;
  };

  // Distinguish valid JSON that is not an extraction payload from non-JSON prose
  // so regex fallbacks do not harvest an inner array from a rejected object.
  const tryParse = (
    text: string,
  ): { parsed: boolean; result: unknown[] | null } => {
    try {
      return { parsed: true, result: unwrap(JSON.parse(text)) };
    } catch {
      return { parsed: false, result: null };
    }
  };

  const direct = tryParse(raw);
  if (direct.parsed) return direct.result;

  const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    const fenced = tryParse(fenceMatch[1].trim());
    if (fenced.parsed) return fenced.result;
  }

  // Try outer object before array when `{` appears first so an embedded single
  // fact object with a `"tags": [...]` array is not stolen by the array regex.
  const objectMatch = raw.match(/\{[\s\S]*\}/);
  const arrayMatch = raw.match(/\[[\s\S]*\]/);
  const candidates =
    objectMatch &&
    arrayMatch &&
    (objectMatch.index ?? 0) < (arrayMatch.index ?? 0)
      ? [objectMatch[0], arrayMatch[0]]
      : [arrayMatch?.[0], objectMatch?.[0]];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const extracted = tryParse(candidate);
    if (extracted.parsed && extracted.result !== null) return extracted.result;
  }

  return null;
}

/**
 * Create a Tier 2 LLM-enhanced memory extractor.
 *
 * Uses the LLM to score importance and extract tags from conversation.
 * Falls back to Tier 1 heuristics if the LLM call fails.
 *
 * @param llm - the model used for extraction
 * @param selfNames - the agent's own names (see `MemoryConfig.selfNames`)
 */
export const MemoryExtractorTier2Live = (llm: MemoryLLM, selfNames?: readonly string[]) =>
  Layer.succeed(MemoryExtractor, {
    extractFromConversation: (agentId, messages) =>
      Effect.gen(function* () {
        // Build a compact conversation summary for the LLM
        const conversationText = messages
          .slice(-20) // limit to last 20 messages to control token usage
          .map((m) => `${m.role}: ${m.content.slice(0, 500)}`)
          .join("\n");

        const result = yield* llm
          .complete({
            messages: [
              { role: "system", content: EXTRACTION_PROMPT },
              { role: "user", content: conversationText },
            ],
            temperature: 0.1,
            maxTokens: 256,
            purpose: "extract",
            thinking: false,
            responseFormat: "json",
          })
          .pipe(
            Effect.catchAll(() =>
              // Fall back to Tier 1 heuristic if LLM call fails
              Effect.succeed(null),
            ),
          );

        if (result === null) {
          return yield* heuristicExtract(agentId, messages, selfNames);
        }

        // Parse JSON response (bare array or wrapped { memories | items } object)
        const parsed = parseExtractionPayload(result.content.trim());
        if (parsed === null) {
          // Fall back to Tier 1 heuristic if LLM response is unparseable
          return yield* heuristicExtract(agentId, messages, selfNames);
        }

        if (parsed.length === 0) {
          return [];
        }

        const now = new Date();
        const entries: SemanticEntry[] = [];

        for (const item of parsed.slice(0, 5)) {
          if (
            typeof item !== "object" ||
            item === null ||
            !("content" in item)
          )
            continue;
          const obj = item as Record<string, unknown>;
          const content = String(obj.content ?? "").trim();
          if (content.length < 10) continue;

          const importance = Math.max(
            0,
            Math.min(1, Number(obj.importance) || 0.5),
          );
          const tags = Array.isArray(obj.tags)
            ? obj.tags.filter((t): t is string => typeof t === "string")
            : [];

          const normalized = normalizeRelativeDates(content, now);
          entries.push({
            id: nextId(),
            agentId,
            content: normalized,
            summary: normalized.slice(0, 100),
            importance,
            verified: false,
            tags,
            createdAt: now,
            updatedAt: now,
            accessCount: 0,
            lastAccessedAt: now,
          });
        }

        // Parsed but all filtered out is not a parse failure: the heuristic
        // fallback would only re-extract the same assistant sentences.
        if (entries.length === 0) return yield* heuristicExtract(agentId, messages, selfNames);
        return withoutNoise(entries, selfNames);
      }),

    extractEpisodic: (agentId, messages) =>
      Effect.try({
        try: () => {
          const entries: DailyLogEntry[] = [];
          const now = new Date();
          const today = now.toISOString().slice(0, 10);

          for (const msg of messages) {
            const cleaned = stripToolGateRefusals(msg.content).text.trim();
            if (cleaned.length < 10) continue;
            entries.push({
              id: nextId(),
              agentId,
              date: today,
              content: cleaned.slice(0, 500),
              eventType: "observation",
              createdAt: now,
              metadata: { role: msg.role },
            });
          }

          return entries.slice(0, 10);
        },
        catch: (e) =>
          new ExtractionError({
            message: `Episodic extraction failed: ${e}`,
            cause: e,
          }),
      }),
  });

/**
 * Tier 1 heuristic extraction: the Tier 1 extractor, and the Tier 2 fallback
 * when the LLM call or its parsing fails. `failureLabel` prefixes the error
 * message so each caller keeps its own.
 */
const heuristicExtract = (
  agentId: string,
  messages: readonly { role: string; content: string }[],
  selfNames: readonly string[] | undefined,
  failureLabel = "Heuristic extraction fallback failed",
): Effect.Effect<SemanticEntry[], ExtractionError> =>
  Effect.try({
    try: () => {
      const entries: SemanticEntry[] = [];
      const now = new Date();

      for (const msg of messages) {
        if (msg.role !== "assistant") continue;
        const sentences = msg.content
          .split(/(?<!\b(?:e\.g|i\.e))[.!?]\s+/i)
          .filter((s) => s.length > 30);

        for (const sentence of sentences.slice(0, 3)) {
          const normalized = normalizeRelativeDates(sentence.trim(), now);
          entries.push({
            id: nextId(),
            agentId,
            content: normalized,
            summary: normalized.slice(0, 100),
            importance: 0.5,
            verified: false,
            tags: [],
            createdAt: now,
            updatedAt: now,
            accessCount: 0,
            lastAccessedAt: now,
          });
        }
      }

      return withoutNoise(entries, selfNames);
    },
    catch: (e) =>
      new ExtractionError({
        message: `${failureLabel}: ${e}`,
        cause: e,
      }),
  });
