// Builds one tool parameter's provider wire-schema entry. Extracted from
// think.ts (placement rule): think.ts delegates here. The projection itself is
// the tools package's `toParameterJsonSchema` (the one ToolParameter -> JSON
// schema path), so a field added to `ToolParameter` cannot drop here. This
// module only applies the compact-profile rule.

import { Effect } from "effect";
import { toParameterJsonSchema, type ParameterJsonSchema } from "@reactive-agents/tools";
import { estimateTokenCount, type TokenizerFamily } from "@reactive-agents/llm-provider";
import {
  compactToolDescription,
  toToolParameter,
  type CompactDescriptionMode,
  type ToolParamSchema,
  type ToolSchema,
} from "../attend/tool-formatting.js";
import { sanitizeToolName } from "../attend/context-utils.js";
import { META_TOOLS } from "../../state/kernel-constants.js";
import type { SchemaCost, ToolPresentation } from "./tool-schema-allocator.js";

/** How one tool renders on the wire (think.ts's `toWireTool` inputs). */
export interface WireToolProfile {
  /** Compact rendering strips description prose at every depth. */
  readonly compactProfile: boolean;
  /** What a compact rendering keeps of the tool description. */
  readonly compactMode: CompactDescriptionMode;
  /** An `index` tool on native FC: name, one-line purpose, no parameters ({@link INDEX_STUB_WIRE_PROFILE}). */
  readonly stub?: true;
}

/**
 * An `index` tool on native FC: a callable stub (name, the index line's
 * one-line purpose, an empty parameter object). An index line in the prompt is
 * not callable there: the model calls only listed functions (A/B 2026-12-01:
 * 0 index promotions in 75 runs). A stub call runs; an argument error promotes
 * the tool to its full schema next turn, a success pins it at compact
 * (tool-schema-allocator.ts rules 1c and 2). Billed against the tools-array
 * budget (rule 4).
 */
export const INDEX_STUB_WIRE_PROFILE: WireToolProfile = { compactProfile: true, compactMode: "summary", stub: true };

/** Chars of an index tool's one-line purpose. */
const INDEX_LINE_CHARS = 120;

/** An index tool's one-line purpose: the first sentence of its description, bounded. Shared by the index text and the stub. */
export function indexPurpose(ts: ToolSchema): string {
  // The MCP registration prefixes descriptions with the tool's own name
  // (`[notion/notion-search] ...`); the line already carries the name.
  const text = compactToolDescription(ts, "summary").replace(/^\[([^\]]+)\]\s*/, (tag, inner: string) => (inner === ts.name ? "" : tag));
  const first = text.split(/(?<=[.!?])\s/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return first.length > INDEX_LINE_CHARS ? `${first.slice(0, INDEX_LINE_CHARS)}…` : first;
}

/** A `full` tool: the schema as the tool declares it. */
export const FULL_WIRE_PROFILE: WireToolProfile = { compactProfile: false, compactMode: "none" };

/**
 * A `compact` tool: descriptions stripped at every depth; types, `required`,
 * enums and the value-constraint sentences kept (stripped constraints break
 * calls: the compactCallConstraints ablation, 2026-11-10).
 */
export const COMPACT_WIRE_PROFILE: WireToolProfile = { compactProfile: true, compactMode: "constraints" };

/**
 * The wire rule for one tool's allocated presentation (tool-schema-allocator.ts).
 * The one derivation think.ts's wire array and the allocator's cost share.
 */
export function wireProfileFor(presentation: ToolPresentation): WireToolProfile {
  return presentation === "compact" ? COMPACT_WIRE_PROFILE : presentation === "index" ? INDEX_STUB_WIRE_PROFILE : FULL_WIRE_PROFILE;
}

/** One provider `tools:` entry, exactly as think.ts ships it. */
export interface WireTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

/**
 * The provider wire entry for one kernel tool schema under `profile`: the
 * sanitized name, the profile's description, and an object input schema built
 * by {@link buildWireParameterSchema}. Byte-identical to the entry think.ts's
 * `toWireTool` builds (pinned by tests/kernel/tool-schema-budget.test.ts), so
 * the schema budget bills what ships.
 */
export function toWireTool(ts: ToolSchema, profile: WireToolProfile): WireTool {
  // A schema without a parameter list (an untyped caller) ships no parameters
  // rather than failing the turn: the allocator bills every visible tool.
  const params = Array.isArray(ts.parameters) ? ts.parameters : [];
  if (profile.stub === true) {
    return { name: sanitizeToolName(ts.name), description: indexPurpose(ts), inputSchema: { type: "object" as const, properties: {}, required: [] } };
  }
  return {
    name: sanitizeToolName(ts.name),
    description: profile.compactProfile ? compactToolDescription(ts, profile.compactMode) : ts.description,
    inputSchema: {
      type: "object" as const,
      properties: Object.fromEntries(
        params.map((p) => [p.name, buildWireParameterSchema(p, profile.compactProfile)]),
      ),
      required: params.filter((p) => p.required).map((p) => p.name),
    },
  };
}

/** True when a tool is a harness affordance, which native FC keeps off the wire (think.ts `baseWireToolSchemas`). */
export const isHarnessTool = (ts: ToolSchema): boolean =>
  ts.scope === "harness" || (ts.scope !== "domain" && META_TOOLS.has(ts.name));

/**
 * The schema budget's unit: one tool's wire entry under `profile`, in tokens
 * from the shared estimator (`estimateTokenCount`, the same arithmetic the
 * head-truncation guard bills the `tools:` array with). On native FC a harness
 * tool does not ship, so it costs 0. Memoized per schema object.
 */
export function wireSchemaCost(
  profile: WireToolProfile,
  options: { readonly tokenizerFamily?: TokenizerFamily; readonly nativeFC: boolean },
): (ts: ToolSchema) => number {
  const memo = new WeakMap<ToolSchema, number>();
  return (ts) => {
    const known = memo.get(ts);
    if (known !== undefined) return known;
    const tokens = options.nativeFC && isHarnessTool(ts)
      ? 0
      : wireEntryTokens(toWireTool(ts, profile), options.tokenizerFamily);
    memo.set(ts, tokens);
    return tokens;
  };
}

/** The allocator's cost: one tool's wire tokens at `full` and at `compact` (tool-schema-allocator.ts). */
export function schemaCostFor(options: { readonly tokenizerFamily?: TokenizerFamily; readonly nativeFC: boolean }): SchemaCost {
  return {
    full: wireSchemaCost(FULL_WIRE_PROFILE, options),
    compact: wireSchemaCost(COMPACT_WIRE_PROFILE, options),
    // Index tools ride the wire as stubs only on native FC; elsewhere the index text carries them.
    ...(options.nativeFC ? { index: wireSchemaCost(INDEX_STUB_WIRE_PROFILE, options) } : {}),
  };
}

/**
 * Estimated tokens of one wire entry as shipped: the shared estimator over its
 * JSON. The ONE per-tool cost function: the schema budget
 * ({@link wireSchemaCost}) and the per-call tool-schema manifest
 * (`context-attribution.ts`) both bill through it.
 */
export function wireEntryTokens(wire: WireTool, tokenizerFamily?: TokenizerFamily): number {
  return Effect.runSync(estimateTokenCount([{ role: "user", content: JSON.stringify(wire) }], tokenizerFamily));
}

/**
 * Build the wire JSON-schema fragment for a single tool parameter. Compact
 * profiles (the local tier) drop every `description` annotation, at every
 * depth of a verbatim MCP schema; type, properties, required, items, enum,
 * anyOf/oneOf and the validation keywords are always kept. Full-detail
 * profiles get the schema verbatim.
 */
export function buildWireParameterSchema(
  p: ToolParamSchema,
  compactProfile: boolean,
): Partial<ParameterJsonSchema> {
  const schema = toParameterJsonSchema(toToolParameter(p));
  if (!compactProfile) return schema;
  return stripDescriptions(schema) as Partial<ParameterJsonSchema>;
}

/** Keywords whose value is one subschema. */
const SUBSCHEMA_KEYS = new Set(["items", "additionalProperties", "not", "contains", "if", "then", "else", "propertyNames", "additionalItems", "unevaluatedItems", "unevaluatedProperties"]);
/** Keywords whose value is an array of subschemas. */
const SUBSCHEMA_LIST_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
/** Keywords whose value maps names to subschemas (a key named "description" there is a property, not an annotation). */
const SUBSCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

type Json = unknown;

const isObject = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Drop the `description` annotation from a JSON schema and every subschema it
 * holds. Schema-aware: it walks only subschema positions, so a property named
 * `description` survives. No depth cap: a cap would cut the nested shape
 * (array of objects) the verbatim MCP schema exists to carry (2026-12-01:
 * nested descriptions were 37% of 34 Notion tools' wire chars).
 */
export function stripDescriptions(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(stripDescriptions);
  if (!isObject(schema)) return schema;
  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "description") continue;
    if (SUBSCHEMA_KEYS.has(key)) out[key] = stripDescriptions(value);
    else if (SUBSCHEMA_LIST_KEYS.has(key) && Array.isArray(value)) out[key] = value.map(stripDescriptions);
    else if (SUBSCHEMA_MAP_KEYS.has(key) && isObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, stripDescriptions(sub)]));
    } else out[key] = value;
  }
  return out;
}
