import { resolve } from "node:path"
import { homedir } from "node:os"
import type { HealingAction } from "../drivers/tool-calling-driver.js"
import { readJsonArrayArg } from "./json-array-arg.js"

interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: readonly {
    readonly name: string
    readonly type: string
    readonly description?: string
    readonly required?: boolean
    /** Array item shape; `type: "object"` gates the JSON-array repair. */
    readonly items?: { readonly type?: string }
  }[]
}

interface ResolveResult {
  readonly healed: Record<string, unknown>
  readonly actions: readonly HealingAction[]
}

/** Parameter names the healer treats as filesystem paths. */
export const PATH_PARAMS: ReadonlySet<string> = new Set(["path", "filePath", "file", "src", "dest", "destination", "output"])

/**
 * True when `filePath` ends in one of `extensions` (lowercase, with the dot).
 * Case-insensitive; a dot inside a directory name does not count.
 */
export function hasFileExtension(filePath: string, extensions: ReadonlySet<string>): boolean {
  const dot = filePath.lastIndexOf(".")
  if (dot < 0 || dot < filePath.lastIndexOf("/")) return false
  return extensions.has(filePath.slice(dot).toLowerCase())
}

export function resolvePaths(
  toolName: string,
  args: Record<string, unknown>,
  fileToolNames: ReadonlySet<string>,
  workingDir: string,
): ResolveResult {
  if (!fileToolNames.has(toolName)) return { healed: { ...args }, actions: [] }

  const healed = { ...args }
  const actions: HealingAction[] = []

  for (const [key, value] of Object.entries(healed)) {
    if (!PATH_PARAMS.has(key) || typeof value !== "string") continue

    let resolved = value

    // Tilde expansion
    if (resolved.startsWith("~/")) resolved = resolve(homedir(), resolved.slice(2))

    // Relative path → working dir
    if (!resolved.startsWith("/")) {
      resolved = resolve(workingDir, resolved)
      healed[key] = resolved
      actions.push({ stage: "path", from: value, to: resolved })
      continue
    }

    // An out-of-root absolute path is deliberately left unmodified here.
    // file-operations.ts's `Path traversal detected:` throw is the sole
    // confinement authority (09-UNIFIED-PROGRAM.md §6.6 / F9) — this used to
    // silently remap the argument to `<workingDir>/<basename>`, which let the
    // write/read succeed at a path the model never asked for while terminal
    // verification (checking the model's original path) reported the run
    // FAILED next to a file that was actually written correctly. Passing the
    // out-of-root path through unchanged lets the tool's own throw fire, so
    // the model sees a legible, recoverable error instead of a silent rescue.

    if (resolved !== value) {
      healed[key] = resolved
      actions.push({ stage: "path", from: value, to: resolved })
    }
  }

  return { healed, actions }
}

export function coerceTypes(
  args: Record<string, unknown>,
  schema: ToolSchema,
): ResolveResult {
  const healed = { ...args }
  const actions: HealingAction[] = []

  for (const param of schema.parameters) {
    const value = healed[param.name]
    if (value === undefined) continue

    if (param.type === "number" && typeof value === "string") {
      const num = Number(value)
      if (!isNaN(num)) {
        healed[param.name] = num
        actions.push({ stage: "type-coerce", from: `string(${value})`, to: `number(${num})` })
      }
    } else if (param.type === "string" && typeof value === "number") {
      healed[param.name] = String(value)
      actions.push({ stage: "type-coerce", from: `number(${value})`, to: `string(${value})` })
    } else if (param.type === "array" && typeof value === "string" && value.trim().startsWith("[")) {
      // A JSON array sent as a string: parsed, or repaired when the repair is
      // safe (`json-array-arg.ts`). One that does not parse is left as the
      // string, never wrapped as `[string]`: the input validator then names
      // the parse failure and its position (report class C3b).
      const read = readJsonArrayArg(value, param.items?.type)
      if (read.ok) {
        healed[param.name] = read.value
        actions.push({ stage: "type-coerce", from: "string(array)", to: read.repaired ? "array(repaired)" : "array" })
      }
    } else if ((param.type === "array" || param.type === "object") && typeof value === "string") {
      // JSON-in-a-string → parsed value, only when it parses to the declared kind.
      try {
        const parsed = JSON.parse(value) as unknown
        const ok = param.type === "array"
          ? Array.isArray(parsed)
          : typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        if (ok) {
          healed[param.name] = parsed
          actions.push({ stage: "type-coerce", from: `string(${param.type})`, to: param.type })
        } else if (param.type === "array") {
          healed[param.name] = [value]
          actions.push({ stage: "type-coerce", from: "string", to: "array(1)" })
        }
      } catch {
        if (param.type === "array") {
          healed[param.name] = [value]
          actions.push({ stage: "type-coerce", from: "string", to: "array(1)" })
        }
      }
    } else if (
      param.type === "array" &&
      (typeof value === "number" || typeof value === "boolean")
    ) {
      healed[param.name] = [value]
      actions.push({ stage: "type-coerce", from: typeof value, to: "array(1)" })
    } else if (param.type === "boolean" && typeof value === "string") {
      if (value === "true") {
        healed[param.name] = true
        actions.push({ stage: "type-coerce", from: value, to: "true" })
      } else if (value === "false") {
        healed[param.name] = false
        actions.push({ stage: "type-coerce", from: value, to: "false" })
      }
    }
  }

  return { healed, actions }
}
