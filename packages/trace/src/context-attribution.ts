// packages/trace/src/context-attribution.ts
//
// Per-LLM-call context economy (2026-12-01, context economy system map, G1-G3):
// what one request was made of, which tools it shipped, and what the window
// lost that turn. Shape guards and readers live here so `events.ts`
// stays a catalogue of event shapes. Pure: no node built-ins (normalize.ts
// imports the guards and must stay browser-bundleable).
//
// Honest-claims rule for every figure below: a provider reports ONE input
// count per call (`response.tokensIn`). Nothing reports tokens per section.
// So a section's `tokens` is an estimate or a local tokenizer count, and says
// which in `tokenSource`. `apportionSectionTokens` scales the parts to the
// provider total and labels the result "apportioned", never "provider".

import type {
  ContextAttribution,
  ContextItemChange,
  ContextSectionKind,
  ContextSectionSize,
  ContextWindowSize,
  LlmCallPurpose,
  ToolAllocationReason,
  ToolAllocationRecord,
  ToolAllocatorMode,
  ToolPresentation,
  ToolSchemaManifest,
  ToolSurfaceAllocation,
} from "@reactive-agents/core"
import type { LLMExchangeEvent, ToolSurfaceResolvedEvent, TraceEvent } from "./events.js"

// The shapes are declared ONCE, in `@reactive-agents/core`
// (`types/context-attribution.ts`): the kernel emits them, llm-provider
// threads them, trace records them. Re-exported here so trace's public API and
// `events.ts` keep their import paths. Trace owns only the guards and readers.
export type {
  ContextAttribution,
  ContextItemChange,
  ContextItemChangeKind,
  ContextSectionKind,
  ContextSectionSize,
  ContextWindowSize,
  TokenCountSource,
  ToolSchemaManifest,
  ToolSchemaWireSize,
  ToolPresentation,
  ToolAllocationReason,
  ToolAllocatorMode,
  ToolAllocationRecord,
  ToolSurfaceAllocation,
} from "@reactive-agents/core"

// ─── Shape guards (used by normalize; old traces never carry these) ───────────

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const TOKEN_SOURCES: ReadonlySet<string> = new Set(["provider", "tokenizer", "estimate"])
const CHANGE_KINDS: ReadonlySet<string> = new Set(["dropped", "compacted", "compressed", "spilled"])
// Vocabulary as runtime sets (a type cannot be iterated). Keyed by
// `Record<Union, true>`, so a member added to or removed from core's union is a
// compile error here, not a silent drop of every record that carries it.
const keysOf = <K extends string>(r: Record<K, true>): ReadonlySet<string> => new Set(Object.keys(r))
// "estimated": the window is a fallback guess, not a provider, capability or
// declared figure. Kept so the trace still records the reading and says so.
const WINDOW_SOURCES = keysOf<ContextWindowSize["source"]>({ provider: true, capability: true, declared: true, estimated: true })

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
  if (v.harnessTail !== undefined && typeof v.harnessTail !== "string") return false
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

// Allocator vocabulary, built with `keysOf` above (same compile-time pin).
const PRESENTATIONS = keysOf<ToolPresentation>({ full: true, compact: true, index: true })
const ALLOCATION_REASONS = keysOf<ToolAllocationReason>({
  pinned: true, promoted: true, ranked: true, budget: true, index: true, floor: true, all: true, disclosed: true,
})
const ALLOCATOR_MODES = keysOf<ToolAllocatorMode>({ auto: true, all: true, disclosed: true })

const isAllocationRecord = (v: unknown): v is ToolAllocationRecord =>
  isRec(v) &&
  typeof v.tool === "string" &&
  v.tool.length > 0 &&
  typeof v.presentation === "string" &&
  PRESENTATIONS.has(v.presentation) &&
  typeof v.reason === "string" &&
  ALLOCATION_REASONS.has(v.reason) &&
  isNum(v.tokens) &&
  v.tokens >= 0

/** True when `v` is a well-formed {@link ToolSurfaceAllocation}. */
export function isToolSurfaceAllocation(v: unknown): v is ToolSurfaceAllocation {
  if (!isRec(v) || typeof v.mode !== "string" || !ALLOCATOR_MODES.has(v.mode)) return false
  if (!Array.isArray(v.entries) || !v.entries.every(isAllocationRecord)) return false
  if (!isNum(v.spent) || v.spent < 0 || !isNum(v.overrun) || v.overrun < 0) return false
  return v.budget === undefined || (isNum(v.budget) && v.budget >= 0)
}

/** What changed the wire tools array between two calls (mirrors core's `LLMExchangeEmitted.toolSurfaceChange`). */
export interface ToolSurfaceChange {
  readonly trigger: "discover-tools" | "allocator" | "mcp-load" | "mcp-drop" | "unknown"
  readonly added?: readonly string[]
  readonly removed?: readonly string[]
}

const SURFACE_TRIGGERS = keysOf<ToolSurfaceChange["trigger"]>({
  "discover-tools": true, allocator: true, "mcp-load": true, "mcp-drop": true, unknown: true,
})
const isNameList = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((n) => typeof n === "string"))

/** True when `v` is a well-formed {@link ToolSurfaceChange}. */
export function isToolSurfaceChange(v: unknown): v is ToolSurfaceChange {
  return isRec(v) && typeof v.trigger === "string" && SURFACE_TRIGGERS.has(v.trigger) && isNameList(v.added) && isNameList(v.removed)
}

// ─── Readers ──────────────────────────────────────────────────────────────────

/**
 * The tool schema allocator's decision recorded on a `tool-surface-resolved`
 * event. `undefined` when the trace predates the allocator or no allocation
 * ran that turn: callers must not read that as "every tool shipped full".
 */
export function surfaceAllocation(e: ToolSurfaceResolvedEvent): ToolSurfaceAllocation | undefined {
  return e.allocation
}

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
 *
 * Exception: Gemini. Its `usageMetadata.cachedContentTokenCount` is an
 * integer field that the API leaves out when nothing was served from cache
 * (proto3 JSON omits zero; the official caching guide reads it as
 * `usage_metadata.cached_content_token_count or 0`). So for provider
 * `"gemini"` with a reported `tokensIn`, an absent count is a real 0 miss,
 * not "unreported". Without this, cache-miss calls drop out of a cached-share
 * denominator and inflate the share.
 * https://ai.google.dev/gemini-api/docs/caching
 */
export function cachedInputTokens(e: LLMExchangeEvent): number | undefined {
  const n = e.response.cacheReadTokensIn
  if (typeof n === "number") return n
  if (e.provider === "gemini" && typeof e.response.tokensIn === "number") return 0
  return undefined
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

/** Bucket key of {@link cachedShareByToolSurfaceChange}: the change trigger, or `"none"` when the surface did not change. */
export type SurfaceChangeBucket = "none" | ToolSurfaceChange["trigger"]

/** Cached-share totals for the calls whose wire tools array changed for one reason. */
export interface CachedShareBucket {
  readonly bucket: SurfaceChangeBucket
  /** Calls in the bucket, including those that reported no cache count. */
  readonly calls: number
  /** Calls with a cache count (Gemini: implied 0) and a `tokensIn`; only these enter the share. */
  readonly measuredCalls: number
  readonly cachedTokens: number
  readonly tokensIn: number
  /** `cachedTokens / tokensIn` over measured calls; `undefined` when nothing was measured (never 0 by default). */
  readonly share: number | undefined
}

/**
 * Cached share of input tokens, split by why the wire tools array changed on
 * that call (`toolSurfaceChange.trigger`, or `"none"`). Lets a cache-loss
 * analysis say which trigger cost the cache. Uses {@link cachedInputTokens},
 * so Gemini's absent count is a 0 miss and providers that never report a count
 * (Ollama) are left out of the share rather than counted as 0.
 *
 * Known limits of the producer, carried into this reading: trigger
 * `"allocator"` is never emitted today, so an allocator-driven change lands in
 * `"unknown"`; `"discover-tools"` can be misattributed when a previously
 * discovered tool is re-added. Buckets are ordered none, discover-tools,
 * mcp-load, mcp-drop, allocator, unknown; empty buckets are omitted.
 */
export function cachedShareByToolSurfaceChange(events: readonly TraceEvent[]): readonly CachedShareBucket[] {
  const order: readonly SurfaceChangeBucket[] = ["none", "discover-tools", "mcp-load", "mcp-drop", "allocator", "unknown"]
  const acc = new Map<SurfaceChangeBucket, { calls: number; measured: number; cached: number; input: number }>()
  for (const e of events) {
    if (e.kind !== "llm-exchange") continue
    const key: SurfaceChangeBucket = e.toolSurfaceChange?.trigger ?? "none"
    const a = acc.get(key) ?? { calls: 0, measured: 0, cached: 0, input: 0 }
    a.calls += 1
    const cached = cachedInputTokens(e)
    const input = e.response.tokensIn
    if (cached !== undefined && typeof input === "number" && input > 0) {
      a.measured += 1
      a.cached += cached
      a.input += input
    }
    acc.set(key, a)
  }
  return order.flatMap((bucket) => {
    const a = acc.get(bucket)
    return a === undefined
      ? []
      : [{ bucket, calls: a.calls, measuredCalls: a.measured, cachedTokens: a.cached, tokensIn: a.input, share: a.input > 0 ? a.cached / a.input : undefined }]
  })
}
