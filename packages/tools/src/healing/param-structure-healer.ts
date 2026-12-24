import type { HealingAction } from "../drivers/tool-calling-driver.js"
import { PATH_PARAMS } from "./path-resolver.js"

/** A string that opens like a serialized argument list / object, not a path. */
const SERIALIZED_ARGS_RE = /^\s*[{(]/

interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: readonly {
    readonly name: string
    readonly type: string
    readonly description?: string
    readonly required?: boolean
  }[]
}

interface HealStructureResult {
  readonly healed: Record<string, unknown>
  readonly actions: readonly HealingAction[]
}

/** Wrapper keys weak models use to nest the real arguments one level deep. */
const WRAPPER_KEYS = ["input", "args", "params", "arguments"] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Shape A — args nested under a wrapper key (live-bench evidence 2026-07-02:
 * qwen3:14b emitted `file-write({ input: { path, content } })`).
 *
 * Unwraps when there is EXACTLY ONE wrapper-named key that:
 *   - is not itself a schema parameter,
 *   - holds a non-empty plain object,
 *   - whose every key is a valid schema parameter name.
 * Inner keys never overwrite existing top-level keys. Anything ambiguous
 * (two qualifying wrappers) or non-matching is left untouched.
 */
export function unwrapWrappedArgs(
  args: Record<string, unknown>,
  schema: ToolSchema,
): HealStructureResult {
  const schemaParamNames = new Set(schema.parameters.map((p) => p.name))

  const candidates: { key: string; inner: Record<string, unknown> }[] = []
  for (const key of WRAPPER_KEYS) {
    if (!(key in args) || schemaParamNames.has(key)) continue
    const value = args[key]
    if (!isPlainObject(value)) continue
    const innerKeys = Object.keys(value)
    if (innerKeys.length === 0) continue
    if (!innerKeys.every((k) => schemaParamNames.has(k))) continue
    candidates.push({ key, inner: value })
  }

  if (candidates.length !== 1) return { healed: { ...args }, actions: [] }

  const { key: wrapperKey, inner } = candidates[0]!
  const healed: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (k !== wrapperKey) healed[k] = v
  }
  for (const [k, v] of Object.entries(inner)) {
    if (!(k in healed)) healed[k] = v
  }

  const action: HealingAction = {
    stage: "param-structure",
    from: wrapperKey,
    to: Object.keys(inner).join(","),
  }
  return { healed, actions: [action] }
}

/**
 * Shape C — fields of the tool's sole object-typed parameter sent flat at top
 * level (QA R4: `{ op, botId }` for a tool declaring `{ op, input?: object }`).
 * Input validation drops undeclared top-level keys, so the fields vanish.
 *
 * Folds every undeclared top-level key into the object parameter when:
 *   - the schema declares exactly ONE `object` parameter (two = ambiguous),
 *   - that parameter is absent, or present as a plain object,
 *   - no stray key already exists inside it (a conflict leaves the call alone).
 * Declared top-level keys never move; values are carried over untouched.
 * Runs AFTER the other structure stages so aliases, wrappers and the
 * single-missing-required remap have already claimed the keys they own.
 */
export function foldStrayKeysIntoObjectParam(
  args: Record<string, unknown>,
  schema: ToolSchema,
): HealStructureResult {
  const unchanged = { healed: { ...args }, actions: [] as readonly HealingAction[] }
  const objectParams = schema.parameters.filter((p) => p.type === "object")
  if (objectParams.length !== 1) return unchanged

  const declared = new Set(schema.parameters.map((p) => p.name))
  const strayKeys = Object.keys(args).filter((k) => !declared.has(k))
  if (strayKeys.length === 0) return unchanged

  const target = objectParams[0]!.name
  const existing = args[target]
  if (existing !== undefined && !isPlainObject(existing)) return unchanged
  const inner: Record<string, unknown> = existing === undefined ? {} : { ...existing }
  if (strayKeys.some((k) => k in inner)) return unchanged

  const healed: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (declared.has(k) && k !== target) healed[k] = v
  }
  for (const k of strayKeys) inner[k] = args[k]
  healed[target] = inner

  const action: HealingAction = { stage: "param-structure", from: strayKeys.join(","), to: target }
  return { healed, actions: [action] }
}

function typeCompatible(value: unknown, paramType: string): boolean {
  switch (paramType) {
    case "string":
      return typeof value === "string"
    case "number":
    case "integer":
      return typeof value === "number"
    case "boolean":
      return typeof value === "boolean"
    case "object":
      return isPlainObject(value)
    case "array":
      // A lone string under a wrong key is one item (or a comma list) for an
      // array parameter; the type coercer / handler turns it into the array.
      return Array.isArray(value) || (typeof value === "string" && value.trim().length > 0)
    default:
      // Unrecognised schema type — the exactly-one/exactly-one gate below is
      // the real safety rail, so don't block on an unknown type string.
      return true
  }
}

/**
 * Shape B — exactly one required parameter missing AND exactly one unknown
 * parameter of a compatible type present → deterministically remap it
 * (e.g. `{ filename, content }` → `{ path, content }` for file-write).
 * Runs AFTER healParamNames so aliases/typos are resolved first; anything
 * ambiguous (multiple missing, multiple unknowns, type mismatch) is untouched.
 */
export function remapSingleMissingRequired(
  args: Record<string, unknown>,
  schema: ToolSchema,
): HealStructureResult {
  const schemaParamNames = new Set(schema.parameters.map((p) => p.name))

  const missingRequired = schema.parameters.filter(
    (p) => p.required === true && !(p.name in args),
  )
  const unknownKeys = Object.keys(args).filter((k) => !schemaParamNames.has(k))

  if (missingRequired.length !== 1 || unknownKeys.length !== 1) {
    return { healed: { ...args }, actions: [] }
  }

  const target = missingRequired[0]!
  const sourceKey = unknownKeys[0]!
  const value = args[sourceKey]
  if (!typeCompatible(value, target.type)) {
    return { healed: { ...args }, actions: [] }
  }
  // D4 (canonical tool-call extraction): a serialized argument literal such
  // as `{ path: "data.csv" }` or `("data.csv")` is a PARSE failure, never a
  // path. Remapping it into a path param turned RC-2's unparsed object
  // literal into a plausible-looking call that read `<root>/{ path: … }`.
  if (PATH_PARAMS.has(target.name) && typeof value === "string" && SERIALIZED_ARGS_RE.test(value)) {
    return { healed: { ...args }, actions: [] }
  }

  const healed: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (k !== sourceKey) healed[k] = v
  }
  healed[target.name] = value

  const action: HealingAction = { stage: "param-name", from: sourceKey, to: target.name }
  return { healed, actions: [action] }
}
