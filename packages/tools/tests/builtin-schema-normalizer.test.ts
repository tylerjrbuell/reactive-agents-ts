// Pins the provider tool-schema normalizer against the REAL built-in tool
// definitions (the llm-provider unit test can only use fixtures because tools
// depends on llm-provider). The wire schema is the real projection
// (`toFunctionCallingTool` -> `toParameterJsonSchema`, the same one think.ts
// uses), not a hand copy: a hand copy here once hid file-write's `type` array,
// which made every provider log `tool-schema-repaired toolName=file-write` on a
// default scaffold's first run (v0.20 launch audit L6).
//
// RED-ON-CUT: emit `type: FILE_CONTENT_JSON_TYPES` for file-content again (or
// drop `properties: {}` from object parameters) and the zero-repairs case fails
// for file-write (or request_user_input).
import { describe, it, expect } from "bun:test";
import {
  normalizeToolSchema,
  isStrictCompatible,
  type ToolJSONSchema,
} from "../../llm-provider/src/schema-utils.js";
import * as toolsPackage from "../src/index.js";
import { toFunctionCallingTool } from "../src/function-calling/function-adapter.js";
import type { ToolDefinition } from "../src/types.js";

const isToolDefinition = (v: unknown): v is ToolDefinition =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { name?: unknown }).name === "string" &&
  Array.isArray((v as { parameters?: unknown }).parameters) &&
  typeof (v as { source?: unknown }).source === "string";

/**
 * Every built-in (capability list + meta list) plus every tool definition the
 * package exports, so a new built-in is covered without editing this file.
 */
const definitions: ReadonlyArray<ToolDefinition> = [
  ...new Map(
    [
      ...toolsPackage.builtinTools.map((t) => t.definition),
      ...toolsPackage.metaToolDefinitions,
      ...Object.values(toolsPackage).filter(isToolDefinition),
    ].map((d) => [d.name, d] as const),
  ).values(),
].sort((a, b) => a.name.localeCompare(b.name));

const wireSchema = (def: ToolDefinition): Record<string, unknown> =>
  toFunctionCallingTool(def).input_schema as Record<string, unknown>;

/** The projected schema with every array `items` removed, to test the normalizer's own items guarantee. */
const stripItems = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(stripItems);
  if (typeof node !== "object" || node === null) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([k]) => k !== "items")
      .map(([k, v]) => [k, stripItems(v)]),
  );
};

const arraysMissingItems = (node: unknown, path = ""): string[] => {
  if (typeof node !== "object" || node === null) return [];
  const rec = node as Record<string, unknown>;
  const out: string[] = [];
  if (rec.type === "array" && rec.items === undefined) out.push(path || "<root>");
  for (const [k, v] of Object.entries(rec)) {
    if (Array.isArray(v)) v.forEach((c, i) => out.push(...arraysMissingItems(c, `${path}.${k}.${i}`)));
    else out.push(...arraysMissingItems(v, `${path}.${k}`));
  }
  return out;
};

/** Pinned strict-compat verdict per tool; a schema change must update this on purpose. */
const STRICT_VERDICTS: Record<string, boolean> = {
  "activate-skill": true,
  "brief": true,
  "checkpoint": true,
  "code-execute": true,
  "context-status": true,
  "crypto-price": true,
  "discover-tools": true,
  "docker-execute": true,
  "file-edit": true,
  "file-read": true,
  // `content` accepts any JSON value: its array branch has untyped `items: {}`,
  // which strict mode rejects. Non-strict is the safe fallback.
  "file-write": false,
  "final-answer": true,
  "find": true,
  "grep": true,
  "http-get": false, // open-map headers (additionalProperties) cannot be OpenAI-strict; non-strict fallback is the safe path
  "list-directory": true,
  "pulse": true,
  "rag-ingest": true,
  "recall": true,
  "relate": true,
  "request_user_input": false, // question items' `default` is untyped (`{}`: any answer value); strict needs a concrete type
  "scratchpad-read": true,
  "scratchpad-write": true,
  "shell-execute": true,
  "todo": true,
  "web-search": true,
};

describe("built-in tool schemas through the provider normalizer", () => {
  it("covers every exported tool definition (capability + meta)", () => {
    expect(definitions.map((d) => d.name)).toEqual(Object.keys(STRICT_VERDICTS));
  });

  for (const def of definitions) {
    it(`${def.name}: needs zero repairs, array items present`, () => {
      const wire = wireSchema(def);
      const first = normalizeToolSchema(wire);
      expect(first.repairs).toEqual([]);
      // Zero repairs means the provider receives exactly what the tool declares.
      expect(first.schema).toEqual(wire);
      expect(arraysMissingItems(first.schema)).toEqual([]);
    });
  }

  it("normalizer alone guarantees array items even without the projection's default", () => {
    for (const def of definitions) {
      const { schema } = normalizeToolSchema(stripItems(wireSchema(def)));
      expect(arraysMissingItems(schema)).toEqual([]);
    }
  });

  it("pins strict-compat verdict per tool", () => {
    const verdicts = Object.fromEntries(
      definitions.map((d) => [
        d.name,
        isStrictCompatible(normalizeToolSchema(wireSchema(d)).schema as ToolJSONSchema),
      ]),
    );
    expect(verdicts).toEqual(STRICT_VERDICTS);
  });
});
