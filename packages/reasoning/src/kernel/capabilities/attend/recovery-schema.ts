/**
 * The tool shape a recovery hint shows after a call's arguments were rejected.
 *
 * Two parts, both rendered from the tool's own schema (never from the tool's
 * name or server, so the rule is domain-neutral):
 *
 * 1. The subschema at each nested argument path the error names
 *    (`pages.0.properties.Name`), rendered in full: unions, array items,
 *    `additionalProperties` and enum values, at any depth.
 * 2. The tool's parameter list, two levels deep, bounded. When it is too long,
 *    parameters the error does not name are dropped first, as whole entries.
 *
 * No render is cut mid-word: an over-long text is cut at a separator and ends
 * with "…".
 *
 * Why (learning audit 2026-12-02, Cortex run 01M8T5D34AKW77R2Y8W7VXD6KJ): the
 * wire schema said `properties` values are `string | number | array | null`,
 * but the old hint stopped at depth 2, never rendered `additionalProperties`
 * and was cut mid-word at 600 chars, so it showed `properties: object`. The
 * server had named the failing path; the hint ignored it. Zero-token spike
 * over 131 recorded argument-validation fail-then-succeed pairs: the
 * subschema at the named path rejected the failed value and accepted the
 * later successful one in 68 (all 9 nested Notion cases).
 */

import { toParameterJsonSchema } from "@reactive-agents/tools";
import { toToolParameter, type ToolParamSchema, type ToolSchema } from "./tool-formatting.js";

/** Character cap on the parameter list: a hint, not a manual. */
const RECOVERY_SCHEMA_MAX_CHARS = 600;
/** Character cap on one error-path subschema. */
const RECOVERY_PATH_MAX_CHARS = 400;
/** Error paths rendered per hint. */
const RECOVERY_PATHS_MAX = 2;
/** Nesting depth rendered below a parameter in the parameter list. */
const RECOVERY_SCHEMA_MAX_DEPTH = 2;
/** Depth bound for a full error-path render (a guard, not a budget). */
const RECOVERY_FULL_DEPTH = 8;

type SchemaNode = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is SchemaNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `anyOf` / `oneOf` / `allOf` branches of a node, when it has any. */
function variantsOf(node: SchemaNode): readonly SchemaNode[] {
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const list = node[key];
    if (Array.isArray(list) && list.length > 0) return list.filter(isRecord);
  }
  return [];
}

/**
 * One JSON Schema node as text: type (or union), enum values, array items,
 * object properties and the value type of open-map keys (`<key>`).
 */
function renderSchemaNode(node: SchemaNode, depth: number, maxDepth: number): string {
  const variants = variantsOf(node);
  if (node.type === undefined && variants.length > 0) {
    return variants.map((v) => renderSchemaNode(v, depth, maxDepth)).join(" | ");
  }
  const type =
    typeof node.type === "string"
      ? node.type
      : Array.isArray(node.type)
        ? node.type.filter((t): t is string => typeof t === "string").join(" | ")
        : "any";
  const rawValues = Array.isArray(node.enum) ? node.enum : node.const !== undefined ? [node.const] : [];
  const values = rawValues.filter((v): v is string | number => typeof v === "string" || typeof v === "number");
  const head = values.length > 0 ? `${type} (one of: ${values.join("|")})` : type;
  if (depth >= maxDepth) return head;
  if (isRecord(node.items)) return `${head} of ${renderSchemaNode(node.items, depth + 1, maxDepth)}`;
  const required = new Set(Array.isArray(node.required) ? node.required.filter((r): r is string => typeof r === "string") : []);
  const fields = isRecord(node.properties)
    ? Object.entries(node.properties).map(([name, child]) => {
        const rendered = isRecord(child) ? renderSchemaNode(child, depth + 1, maxDepth) : "any";
        return `${name}: ${rendered}${required.has(name) ? ", required" : ""}`;
      })
    : [];
  // An open map's value type, unless the value schema says nothing (`{}`,
  // description only): "<key>: any" is noise.
  if (isRecord(node.additionalProperties) && Object.keys(node.additionalProperties).some((k) => k !== "description" && k !== "title")) {
    fields.push(`<key>: ${renderSchemaNode(node.additionalProperties, depth + 1, maxDepth)}`);
  }
  return fields.length > 0 ? `${head} {${fields.join("; ")}}` : head;
}

/** Separators a bounded render may be cut at, so no word is split. */
const CUT_POINTS: readonly string[] = ["; ", " | ", ", ", " "];

/** `text` within `max` chars, cut at the last separator and ended with "…". */
function boundText(text: string, max: number): string {
  if (text.length <= max) return text;
  const window = text.slice(0, max - 1);
  const cut = Math.max(...CUT_POINTS.map((sep) => window.lastIndexOf(sep)));
  return `${cut > 0 ? window.slice(0, cut) : window}…`;
}

/** A parameter's JSON Schema: the verbatim MCP schema when present, else the wire projection. */
function parameterSchema(p: ToolParamSchema): SchemaNode {
  return toParameterJsonSchema(toToolParameter(p));
}

/** One parameter-list entry (the pre-2026-12-02 format, kept byte-stable). */
function renderParameter(p: ToolParamSchema): string {
  const required = p.required === true ? ", required" : "";
  // A verbatim JSON Schema (MCP registration) is the whole truth when present.
  const verbatim: unknown = "jsonSchema" in p ? p.jsonSchema : undefined;
  if (isRecord(verbatim)) return `${p.name} (${renderSchemaNode(verbatim, 0, RECOVERY_SCHEMA_MAX_DEPTH)}${required})`;
  const values = p.enum !== undefined && p.enum.length > 0 ? `, one of: ${p.enum.join("|")}` : "";
  const nested = p.items !== undefined ? ` of ${renderSchemaNode(p.items, 1, RECOVERY_SCHEMA_MAX_DEPTH)}` : "";
  return `${p.name} (${p.type}${required}${values})${nested}`;
}

/**
 * Argument paths an error names, in order, as segments (`pages.0.x` and
 * `pages[0].x` both give `["pages", "0", "x"]`). Read generically: a quoted
 * parameter name (`Missing required parameter "query"`, `Parameter "type"
 * must be ...`) or a path that opens a clause and ends in a colon
 * (`...: pages.0.properties.Name: Invalid input, parent: ...`). Callers keep
 * only paths that resolve in the tool's schema, so a stray word never counts.
 */
export function parseArgumentErrorPaths(errorMsg: string): readonly (readonly string[])[] {
  const found: string[] = [];
  for (const m of errorMsg.matchAll(/\b(?:parameter|argument|field|property)\s+"([^"]+)"/gi)) found.push(m[1]!);
  for (const m of errorMsg.matchAll(/(?:^|: |, )([A-Za-z_$][\w$-]*(?:\.[\w$-]+|\[\d+\])*):\s/g)) found.push(m[1]!);
  const seen = new Set<string>();
  const paths: string[][] = [];
  for (const raw of found) {
    const segments = raw.replace(/\[(\d+)\]/g, ".$1").split(".").filter((s) => s.length > 0);
    const key = segments.join(".");
    if (segments.length === 0 || seen.has(key)) continue;
    seen.add(key);
    paths.push(segments);
  }
  return paths;
}

/** The subschema(s) at `segments` below `node`, through unions, items, properties and open-map values. */
function resolveSegments(node: SchemaNode, segments: readonly string[]): readonly SchemaNode[] {
  if (segments.length === 0) return [node];
  const variants = variantsOf(node);
  if (variants.length > 0) {
    const fromVariants = variants.flatMap((v) => resolveSegments(v, segments));
    if (fromVariants.length > 0) return fromVariants;
  }
  const [head, ...rest] = segments as [string, ...string[]];
  if (/^\d+$/.test(head)) {
    if (Array.isArray(node.prefixItems) && isRecord(node.prefixItems[Number(head)])) {
      return resolveSegments(node.prefixItems[Number(head)] as SchemaNode, rest);
    }
    if (isRecord(node.items)) return resolveSegments(node.items, rest);
  }
  if (isRecord(node.properties) && isRecord(node.properties[head])) {
    return resolveSegments(node.properties[head] as SchemaNode, rest);
  }
  if (isRecord(node.patternProperties)) {
    for (const [pattern, child] of Object.entries(node.patternProperties)) {
      if (isRecord(child) && safeTest(pattern, head)) return resolveSegments(child, rest);
    }
  }
  if (isRecord(node.additionalProperties)) return resolveSegments(node.additionalProperties, rest);
  return [];
}

/** A schema's `patternProperties` key may be any regex source; a bad one matches nothing. */
function safeTest(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
}

/** One error path resolved in a tool's schema. */
export interface ResolvedErrorPath {
  /** The path as the error wrote it, dot-joined. */
  readonly path: string;
  /** The top-level parameter the path starts at. */
  readonly parameter: string;
  /** True when the path goes below its top-level parameter (`pages.0.x`, not `pages`). */
  readonly nested: boolean;
  /** The subschema rendered in full, bounded, never cut mid-word. */
  readonly rendered: string;
}

/**
 * The argument paths an error names that resolve in `tool`'s schema, each
 * with its subschema rendered in full. Empty when the error names no path
 * or none resolves (the hint then shows the parameter list alone).
 */
export function resolveErrorPaths(tool: ToolSchema, errorMsg: string): readonly ResolvedErrorPath[] {
  const resolved: ResolvedErrorPath[] = [];
  for (const segments of parseArgumentErrorPaths(errorMsg)) {
    const param = tool.parameters.find((p) => p.name === segments[0]);
    if (param === undefined) continue;
    const nodes = resolveSegments(parameterSchema(param), segments.slice(1));
    if (nodes.length === 0) continue;
    const text = [...new Set(nodes.map((n) => renderSchemaNode(n, 0, RECOVERY_FULL_DEPTH)))].join(" | ");
    resolved.push({
      path: segments.join("."),
      parameter: param.name,
      nested: segments.length > 1,
      rendered: boundText(text, RECOVERY_PATH_MAX_CHARS),
    });
  }
  return resolved;
}

/**
 * The "At <path> the tool expects: <subschema>." lines for a hint: nested
 * paths only, at most two. A top-level path needs no line of its own: its
 * parameter is kept in the parameter list ({@link formatToolParametersForRecovery}).
 */
export function formatErrorPathSchemas(paths: readonly ResolvedErrorPath[]): string {
  return paths
    .filter((p) => p.nested)
    .slice(0, RECOVERY_PATHS_MAX)
    .map((p) => `At ${p.path} the tool expects: ${p.rendered}. `)
    .join("");
}

/**
 * A tool's parameter shape for a validation-failure recovery hint: every
 * parameter's name, type, required marker and enum values, plus the shape of
 * array items, object properties and open-map values two levels down. Capped
 * at 600 chars: parameters outside `keep` are dropped first, whole, and the
 * list ends with "…" when anything was left out.
 *
 * Recorded run 01M8QTCZ80WW9NVSETNA2QCXP3 (2026-12-01): the hint after a
 * rejected `notion-create-pages` call showed no parameters, so the retry was
 * another guess. The element shape of `pages` was the thing the model had wrong.
 *
 * @param tool - The failing tool's schema as exposed to the model.
 * @param keep - Parameters the error named; dropped last.
 */
export function formatToolParametersForRecovery(tool: ToolSchema, keep: ReadonlySet<string> = new Set()): string {
  if (tool.parameters.length === 0) return `${tool.name} takes no parameters`;
  const prefix = `${tool.name} parameters: `;
  const entries = tool.parameters.map((p) => ({ name: p.name, text: renderParameter(p) }));
  const join = (list: readonly { text: string }[]): string => list.map((e) => e.text).join("; ");
  let kept = entries;
  let dropped = false;
  // Siblings first: drop un-named parameters from the end until the list
  // (with its "; …" marker once anything is gone) fits.
  while (prefix.length + join(kept).length + (dropped ? 3 : 0) > RECOVERY_SCHEMA_MAX_CHARS) {
    const last = kept.map((e) => keep.has(e.name)).lastIndexOf(false);
    if (last < 0) break;
    kept = kept.filter((_, i) => i !== last);
    dropped = true;
  }
  const text = `${prefix}${join(kept)}${dropped ? "; …" : ""}`;
  return boundText(text, RECOVERY_SCHEMA_MAX_CHARS);
}
