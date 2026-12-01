// packages/trace/src/context-attribution.ts
//
// Per-LLM-call context economy (2026-12-01, context economy system map, G1-G3):
// what one request was made of, which tools it shipped, and what the window
// lost that turn. Types, shape guards and readers live here so `events.ts`
// stays a catalogue of event shapes. Pure: no node built-ins (normalize.ts
// imports the guards and must stay browser-bundleable).
//
// Honest-claims rule for every figure below: a provider reports ONE input
// count per call (`response.tokensIn`). Nothing reports tokens per section.
// So a section's `tokens` is an estimate or a local tokenizer count, and says
// which in `tokenSource`. `apportionSectionTokens` scales the parts to the
// provider total and labels the result "apportioned", never "provider".

import type { LlmCallPurpose } from "@reactive-agents/core"
import type { LLMExchangeEvent, TraceEvent } from "./events.js"

/**
 * Where a token figure came from.
 * - `provider`: the provider's own usage count (only ever a whole-call total).
 * - `tokenizer`: a local tokenizer for the model's encoding.
 * - `estimate`: chars divided by a chars-per-token rate.
 */
export type TokenCountSource = "provider" | "tokenizer" | "estimate"

/**
 * A part of one request. Open by widening: add a member when a new part
 * appears, never re-purpose one. `tool-schemas` is NOT a section: schemas ride
 * on {@link ToolSchemaManifest}, measured from the wire bodies.
 */
export type ContextSectionKind =
  | "persona"
  | "environment"
  | "goal"
  | "skills"
  | "memory"
  | "tool-index"
  | "guidance"
  | "standing-frame"
  | "task"
  | "history"
  | "tool-results"
  | "scratchpad"
  | "other"

/** Size of one section of one request. */
export interface ContextSectionSize {
  readonly section: ContextSectionKind
  /** Exact rendered chars of the section as sent. */
  readonly chars: number
  /** Token size; see `tokenSource` for whether it is measured or estimated. */
  readonly tokens: number
  readonly tokenSource: TokenCountSource
  /** Countable items in the section (messages, results, skills, memories). */
  readonly items?: number
}

/** Wire size of one tool schema as sent to the provider. */
export interface ToolSchemaWireSize {
  readonly name: string
  /** `JSON.stringify` length of the provider-wire schema (exact). */
  readonly wireChars: number
  readonly tokens?: number
  readonly tokenSource?: TokenCountSource
}

/**
 * The tool schemas one call shipped. `bodies` is present only when `hash`
 * differs from the previous exchange's manifest hash in the same run, which
 * bounds trace size: a run with a stable surface records the bodies once.
 * Resolve an absent body with {@link resolveToolSchemaBodies}.
 */
export interface ToolSchemaManifest {
  /** Stable hash over the ordered wire schema BODIES (not names only, unlike `toolSurfaceHash`). */
  readonly hash: string
  readonly tools: readonly ToolSchemaWireSize[]
  readonly bodies?: readonly { readonly name: string; readonly schema: unknown }[]
}

/** What happened to an item of context before this call. */
export type ContextItemChangeKind =
  /** Left the window entirely (compaction dropped the message or result). */
  | "dropped"
  /** Replaced by a stub or digest line (compaction). */
  | "compacted"
  /** Shown as a preview + ref; the full value is recallable. */
  | "compressed"
  /** Written out of the window to storage (scratchpad / recall store). */
  | "spilled"

/** One item that was dropped, compacted, compressed or spilled for this call. */
export interface ContextItemChange {
  readonly change: ContextItemChangeKind
  readonly section: ContextSectionKind
  /** Recall ref of the item, when it has one. */
  readonly ref?: string
  /** Tool whose result it was, for result items. */
  readonly tool?: string
  readonly charsBefore?: number
  readonly charsAfter?: number
}

/**
 * The kernel's account of one request: per-section sizes and what the window
 * lost this iteration. Only the kernel's own think path can fill it (it alone
 * knows which bytes are persona vs guidance), so un-mediated calls carry none.
 */
export interface ContextAttribution {
  readonly sections: readonly ContextSectionSize[]
  readonly changes?: readonly ContextItemChange[]
}

/** Context window as resolved for the call, with where the number came from. */
export interface ContextWindowSize {
  readonly tokens: number
  /** `provider` = the exact num_ctx the provider received; `capability` = the framework's model row; `declared` = `.withModel({ numCtx })`. */
  readonly source: "provider" | "capability" | "declared"
}

// ─── Shape guards (used by normalize; old traces never carry these) ───────────

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const TOKEN_SOURCES: ReadonlySet<string> = new Set(["provider", "tokenizer", "estimate"])
const CHANGE_KINDS: ReadonlySet<string> = new Set(["dropped", "compacted", "compressed", "spilled"])
const WINDOW_SOURCES: ReadonlySet<string> = new Set(["provider", "capability", "declared"])

const isSectionSize = (v: unknown): v is ContextSectionSize =>
  isRec(v) &&
  typeof v.section === "string" &&
  isNum(v.chars) &&
  isNum(v.tokens) &&
  typeof v.tokenSource === "string" &&
  TOKEN_SOURCES.has(v.tokenSource)

const isItemChange = (v: unknown): v is ContextItemChange =>
  isRec(v) && typeof v.change === "string" && CHANGE_KINDS.has(v.change) && typeof v.section === "string"

/** True when `v` is a well-formed {@link ContextAttribution}. */
export function isContextAttribution(v: unknown): v is ContextAttribution {
  if (!isRec(v) || !Array.isArray(v.sections) || !v.sections.every(isSectionSize)) return false
  return v.changes === undefined || (Array.isArray(v.changes) && v.changes.every(isItemChange))
}

/** True when `v` is a well-formed {@link ToolSchemaManifest}. */
export function isToolSchemaManifest(v: unknown): v is ToolSchemaManifest {
  if (!isRec(v) || typeof v.hash !== "string" || !Array.isArray(v.tools)) return false
  if (!v.tools.every((t) => isRec(t) && typeof t.name === "string" && isNum(t.wireChars))) return false
  return v.bodies === undefined || (Array.isArray(v.bodies) && v.bodies.every((b) => isRec(b) && typeof b.name === "string"))
}

/** True when `v` is a well-formed {@link ContextWindowSize}. */
export function isContextWindowSize(v: unknown): v is ContextWindowSize {
  return isRec(v) && isNum(v.tokens) && v.tokens > 0 && typeof v.source === "string" && WINDOW_SOURCES.has(v.source)
}

// ─── Readers ──────────────────────────────────────────────────────────────────

/**
 * What the call was for. Every exchange answers: absent `purpose` (un-mediated
 * calls, traces before 2026-07-28) reads `"unknown"`, never a guessed purpose.
 */
export function exchangePurpose(e: LLMExchangeEvent): LlmCallPurpose | "unknown" {
  return e.purpose ?? "unknown"
}

/**
 * Input tokens served from the provider's prompt cache. `undefined` means the
 * provider did not report a cache count (Ollama never does), which is NOT the
 * same as 0 hits: callers must not default it to 0 in a billed-token sum.
 */
export function cachedInputTokens(e: LLMExchangeEvent): number | undefined {
  const n = e.response.cacheReadTokensIn
  return typeof n === "number" ? n : undefined
}

/** Section sizes after {@link apportionSectionTokens}. */
export interface ApportionedSection {
  readonly section: ContextSectionKind | "tool-schemas"
  readonly chars: number
  /** Share of the provider's `tokensIn`, proportional to the recorded part sizes. */
  readonly tokens: number
  readonly tokenSource: "apportioned"
}

/**
 * Split the provider's real `tokensIn` over the recorded sections plus the
 * tool schemas, in proportion to each part's recorded token size (schemas use
 * their summed `tokens`, else `wireChars / 4`). The parts sum to `tokensIn`
 * exactly up to rounding. Labelled `apportioned`: still not a per-section
 * measurement, but anchored to a real total. Returns `undefined` when the
 * exchange has no attribution or no provider input count.
 */
export function apportionSectionTokens(e: LLMExchangeEvent): readonly ApportionedSection[] | undefined {
  const total = e.response.tokensIn
  if (e.context === undefined || typeof total !== "number" || total <= 0) return undefined
  const parts: { section: ApportionedSection["section"]; chars: number; weight: number }[] = e.context.sections.map(
    (s) => ({ section: s.section, chars: s.chars, weight: s.tokens }),
  )
  if (e.toolSchemas !== undefined && e.toolSchemas.tools.length > 0) {
    const chars = e.toolSchemas.tools.reduce((a, t) => a + t.wireChars, 0)
    const weight = e.toolSchemas.tools.reduce((a, t) => a + (t.tokens ?? t.wireChars / 4), 0)
    parts.push({ section: "tool-schemas", chars, weight })
  }
  const sum = parts.reduce((a, p) => a + p.weight, 0)
  if (sum <= 0) return undefined
  return parts.map((p) => ({
    section: p.section,
    chars: p.chars,
    tokens: Math.round((p.weight / sum) * total),
    tokenSource: "apportioned" as const,
  }))
}

/**
 * Full wire schema bodies for the exchange `callId`: its own `bodies`, else
 * those of the latest earlier exchange in the run with the same manifest hash.
 * `undefined` when the exchange has no manifest or no body was ever recorded
 * for its hash (e.g. the trace was cut before it).
 */
export function resolveToolSchemaBodies(
  events: readonly TraceEvent[],
  callId: string,
): ToolSchemaManifest["bodies"] | undefined {
  const exchanges = events.filter((x): x is LLMExchangeEvent => x.kind === "llm-exchange")
  const at = exchanges.findIndex((x) => x.callId === callId)
  const target = at >= 0 ? exchanges[at]?.toolSchemas : undefined
  if (target === undefined) return undefined
  if (target.bodies !== undefined) return target.bodies
  for (let i = at - 1; i >= 0; i--) {
    const m = exchanges[i]?.toolSchemas
    if (m?.hash === target.hash && m.bodies !== undefined) return m.bodies
  }
  return undefined
}

/** The `llm-exchange` with this `callId`, the join target of `llmCallId` on tool calls and rendered signals. */
export function exchangeByCallId(events: readonly TraceEvent[], callId: string): LLMExchangeEvent | undefined {
  return events.find((x): x is LLMExchangeEvent => x.kind === "llm-exchange" && x.callId === callId)
}
