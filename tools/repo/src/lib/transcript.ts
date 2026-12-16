/**
 * Claude Code transcript primitives shared by `repo session-stats` (whole sessions) and its per-mission
 * mode (`lib/mission-stats.ts`): JSON narrowing, tool_result text, the hook deny marker and the
 * one-count-per-assistant-message-id usage dedupe. Pure: no file or process access.
 */

/** True for a plain JSON object (not null, not an array). */
export const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** `v` when it is a string, else undefined. */
export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

/** `v` when it is a finite number, else 0. */
export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0)

/** Object blocks of a message `content` array ([] for a string or anything else). */
export function blocks(content: unknown): Record<string, unknown>[] {
  return Array.isArray(content) ? content.filter(isRec) : []
}

/** Text of a tool_result `content`: a string or an array of `{type:"text", text}` blocks. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content
  return blocks(content)
    .map((b) => str(b.text) ?? "")
    .join("\n")
}

const DENY_RULE = /\[source: tools\/repo\/(?:rules|placement)\.json#([\w-]+)\]/

/**
 * Rule id of a repo hook deny carried in a tool_result body (marker `[source: tools/repo/rules.json#<id>]`,
 * or `placement.json`); `unknown` when the marker has no parseable id; undefined when the body is no deny.
 */
export function hookDenyRule(body: string): string | undefined {
  const m = DENY_RULE.exec(body)
  if (m !== null) return m[1] as string
  return body.includes("[source: tools/repo/rules.json#") ? "unknown" : undefined
}

/** Model-call token totals for one transcript kind (main thread or subagent) or one mission. */
export interface TokenTotals {
  input: number
  cacheRead: number
  cacheCreate: number
  output: number
  /** Distinct assistant message ids that carried `usage` (one model call each). */
  modelCalls: number
}

/** Usage seen for one message id; repeated lines (one per content block) keep the per-field max. */
export interface MessageUsage {
  subagent: boolean
  input: number
  cacheRead: number
  cacheCreate: number
  output: number
}

/**
 * Record an assistant `message`'s usage under its id in `seen`. A message spans one transcript line per
 * content block, each repeating `usage`; the per-field max keeps one count per model call.
 */
export function recordUsage(message: Record<string, unknown>, subagent: boolean, seen: Map<string, MessageUsage>): void {
  const id = str(message.id)
  const u = message.usage
  if (id === undefined || !isRec(u)) return
  const next = { input: num(u.input_tokens), cacheRead: num(u.cache_read_input_tokens), cacheCreate: num(u.cache_creation_input_tokens), output: num(u.output_tokens) }
  const prev = seen.get(id)
  if (prev === undefined) {
    seen.set(id, { subagent, ...next })
    return
  }
  prev.input = Math.max(prev.input, next.input)
  prev.cacheRead = Math.max(prev.cacheRead, next.cacheRead)
  prev.cacheCreate = Math.max(prev.cacheCreate, next.cacheCreate)
  prev.output = Math.max(prev.output, next.output)
}

/** Zeroed {@link TokenTotals}. */
export const zeroTokens = (): TokenTotals => ({ input: 0, cacheRead: 0, cacheCreate: 0, output: 0, modelCalls: 0 })

/** Add one message's usage to `t` as one model call. */
export function addUsage(t: TokenTotals, m: MessageUsage): void {
  t.input += m.input
  t.cacheRead += m.cacheRead
  t.cacheCreate += m.cacheCreate
  t.output += m.output
  t.modelCalls++
}
