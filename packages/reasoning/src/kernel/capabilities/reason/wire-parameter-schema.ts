// Builds one tool parameter's provider wire-schema entry. Extracted from
// think.ts (placement rule): think.ts delegates here. The projection itself is
// the tools package's `toParameterJsonSchema` (the one ToolParameter -> JSON
// schema path), so a field added to `ToolParameter` cannot drop here. Wire
// schemas are always lossless: descriptions, nested properties, enums, and
// $ref/$defs are preserved verbatim.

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

/** How one tool renders on the wire (always lossless full schema). */
export interface WireToolProfile {
  readonly compactProfile: boolean;
  readonly compactMode: CompactDescriptionMode;
}

/** Chars of an index tool's one-line purpose. */
const INDEX_LINE_CHARS = 120;

/** An index tool's one-line purpose: the first sentence of its description, bounded. */
export function indexPurpose(ts: ToolSchema): string {
  const text = compactToolDescription(ts, "summary").replace(/^\[([^\]]+)\]\s*/, (tag, inner: string) => (inner === ts.name ? "" : tag));
  const first = text.split(/(?<=[.!?])\s/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return first.length > INDEX_LINE_CHARS ? `${first.slice(0, INDEX_LINE_CHARS)}…` : first;
}

/** A `full` tool: the schema as the tool declares it (lossless). */
export const FULL_WIRE_PROFILE: WireToolProfile = { compactProfile: false, compactMode: "none" };

/**
 * The wire rule for one tool's allocated presentation (tool-schema-allocator.ts).
 * Every schema-carrying tool ships lossless with FULL_WIRE_PROFILE.
 */
export function wireProfileFor(_presentation: ToolPresentation): WireToolProfile {
  return FULL_WIRE_PROFILE;
}

/** One provider `tools:` entry, exactly as think.ts ships it. */
export interface WireTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

/**
 * The provider wire entry for one kernel tool schema: the sanitized name,
 * lossless description, and lossless object input schema built by
 * {@link buildWireParameterSchema}.
 */
export function toWireTool(ts: ToolSchema, _profile: WireToolProfile = FULL_WIRE_PROFILE): WireTool {
  const params = Array.isArray(ts.parameters) ? ts.parameters : [];
  return {
    name: sanitizeToolName(ts.name),
    description: ts.description,
    inputSchema: {
      type: "object" as const,
      properties: Object.fromEntries(
        params.map((p) => [p.name, buildWireParameterSchema(p)]),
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

/** The allocator's cost: one tool's lossless wire tokens (index tools cost 0 wire tokens). */
export function schemaCostFor(options: { readonly tokenizerFamily?: TokenizerFamily; readonly nativeFC: boolean }): SchemaCost {
  const full = wireSchemaCost(FULL_WIRE_PROFILE, options);
  return { full, compact: full };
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
 * Build the lossless wire JSON-schema fragment for a single tool parameter.
 * Preserves descriptions, nested properties, items, enums, $ref/$defs, and
 * validation keywords verbatim.
 */
export function buildWireParameterSchema(
  p: ToolParamSchema,
  _compactProfile?: boolean,
): Partial<ParameterJsonSchema> {
  return toParameterJsonSchema(toToolParameter(p));
}
