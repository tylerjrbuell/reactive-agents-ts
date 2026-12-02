/**
 * json-array-arg.ts — read a JSON array a model sent as a STRING for an
 * `array` parameter (`pages: "[{\"content\": ...}]"`).
 *
 * One reader for both places that see such a string: the healing pipeline's
 * type coercion (`path-resolver.ts:coerceTypes`) and the input validator. A
 * string that does not parse is never wrapped as a one-item array: the model
 * would then be told "item 0 is string" and could not see that its JSON is
 * the problem (small-model regression report 2026-12-02, class C3b: qwen3.5
 * sent malformed `pages` strings to Notion `create-pages`).
 *
 * Pure; never evaluates code.
 */
import { repairJsonLenient } from "./json-repair.js"

/** Where and why a JSON text first fails to parse. `at` is a 0-based char index. */
export interface JsonParseFailure {
  readonly at: number
  readonly reason: string
}

/** Result of {@link readJsonArrayArg}. */
export type JsonArrayArgResult =
  | {
      readonly ok: true
      readonly value: readonly unknown[]
      /** True when the lenient repair changed the text before it parsed. */
      readonly repaired: boolean
    }
  | ({ readonly ok: false } & JsonParseFailure)

const END = "unexpected end of text (an unclosed string, object or array)"
const LITERAL_RE = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y
const ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"])

/**
 * The first position where `text` stops being one JSON value, with a short
 * reason in words a model can act on. `undefined` when `text` parses.
 * Recursive descent; the runtime's own parse error carries no position.
 */
export function describeJsonParseFailure(text: string): JsonParseFailure | undefined {
  let i = 0
  const ws = (): void => {
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++
  }
  const str = (): string | undefined => {
    for (i++; i < text.length; i++) {
      const c = text[i]!
      if (c === '"') { i++; return undefined }
      if (c === "\\") {
        const nx = text[i + 1]
        if (nx === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) { i += 5; continue }
        if (nx === undefined || !ESCAPES.has(nx)) return "invalid escape sequence in a string"
        i++
        continue
      }
      if (c.charCodeAt(0) < 0x20) return "raw control character inside a string (write it as an escape such as \\n)"
    }
    return END
  }
  const container = (close: "}" | "]"): string | undefined => {
    i++
    ws()
    if (text[i] === close) { i++; return undefined }
    for (;;) {
      ws()
      if (close === "}") {
        if (text[i] === undefined) return END
        if (text[i] !== '"') return "expected a quoted key"
        const k = str()
        if (k) return k
        ws()
        if (text[i] !== ":") return text[i] === undefined ? END : 'expected ":" after a key'
        i++
      }
      const v = value()
      if (v) return v
      ws()
      if (text[i] === ",") { i++; continue }
      if (text[i] === close) { i++; return undefined }
      if (text[i] === undefined) return END
      return close === "}" ? 'expected "," or "}" after an object value' : 'expected "," or "]" after an array item'
    }
  }
  const value = (): string | undefined => {
    ws()
    const ch = text[i]
    if (ch === undefined) return END
    if (ch === "{") return container("}")
    if (ch === "[") return container("]")
    if (ch === '"') return str()
    LITERAL_RE.lastIndex = i
    if (!LITERAL_RE.test(text)) return "unexpected character"
    i = LITERAL_RE.lastIndex
    return undefined
  }
  const reason = value()
  if (reason) return { at: i, reason }
  ws()
  return i < text.length ? { at: i, reason: "unexpected text after the end of the array" } : undefined
}

const isPlainObject = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * Read a `[`-led string sent for an `array` parameter.
 *
 * - Valid JSON array: parsed as-is.
 * - Malformed: the lenient repair runs with mismatched closers swapped, and
 *   is accepted only when it closes no container (a truncated array would
 *   lose what the model meant) and every item has the declared `itemType`
 *   (only `"object"` is checked).
 * - Otherwise: the first parse failure of the ORIGINAL text, for a typed
 *   validation error the model can act on.
 */
export function readJsonArrayArg(text: string, itemType?: string): JsonArrayArgResult {
  const trimmed = text.trim()
  const repaired = repairJsonLenient(trimmed, { swapMismatchedClosers: true })
  if (repaired.ok && Array.isArray(repaired.value)) {
    if (repaired.edits.length === 0) return { ok: true, value: repaired.value, repaired: false }
    const truncated = repaired.edits.some((e) => e.kind === "close-container")
    const itemsOk = itemType !== "object" || repaired.value.every(isPlainObject)
    if (!truncated && itemsOk) return { ok: true, value: repaired.value, repaired: true }
  }
  const failure = describeJsonParseFailure(trimmed) ?? { at: 0, reason: "the text is not a JSON array" }
  return { ok: false, ...failure }
}

/**
 * The model-facing message for a {@link JsonParseFailure} on parameter
 * `name`: the position, the reason, a short excerpt around the position,
 * and the fix (send the array itself).
 */
export function jsonArrayArgMessage(name: string, text: string, failure: JsonParseFailure): string {
  const trimmed = text.trim()
  const from = Math.max(0, failure.at - 40)
  const excerpt = `${from > 0 ? "..." : ""}${trimmed.slice(from, failure.at + 20)}${failure.at + 20 < trimmed.length ? "..." : ""}`
  return (
    `Parameter "${name}": your JSON array does not parse (at char ${failure.at}: ${failure.reason}, near ${JSON.stringify(excerpt)}). ` +
    `Send the array itself, not a string.`
  )
}
