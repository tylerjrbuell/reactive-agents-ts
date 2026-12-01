// Pins the Gemini function-declaration schema sanitizer (gemini-schema.ts) and
// its wiring into toGeminiTools. Gemini parses `parameters` as its
// OpenAPI-subset Schema message: one unknown keyword fails the whole request
// with HTTP 400. Observed 2026-12-01: every Notion hosted MCP request failed
// with `Unknown name "propertyNames" at
// 'tools[0].function_declarations[2].parameters...'`.
//
// The real Notion tools/list capture lives in the private benchmarks package;
// it is read as data only (no import of benchmarks code).
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toGeminiParameterSchema } from "../src/providers/gemini-schema.js";
import { toGeminiTools } from "../src/providers/gemini.js";
import { normalizeToolSchema, type ToolJSONSchema } from "../src/schema-utils.js";

const NOTION_TOOLS_PATH = join(
  import.meta.dir,
  "../../benchmarks/src/context-starvation/notion-tools.json",
);

interface NotionTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const notionTools = (): readonly NotionTool[] =>
  (JSON.parse(readFileSync(NOTION_TOOLS_PATH, "utf8")) as { tools: NotionTool[] }).tools;

/** Gemini `Schema` message fields (v1beta API reference). */
const ALLOWED = new Set([
  "type", "format", "title", "description", "nullable", "enum", "maxItems", "minItems",
  "properties", "required", "minProperties", "maxProperties", "minLength", "maxLength",
  "pattern", "example", "anyOf", "propertyOrdering", "default", "items", "minimum", "maximum",
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Every Gemini schema violation, as `path:keyword`: a keyword outside the
 * Schema subset, `properties` on a non-OBJECT node (live 400: "only allowed
 * for OBJECT type"), `type` beside `anyOf` (the SDK refuses it), or a
 * `required` name with no matching property.
 */
const rejectedKeywords = (node: unknown, path = ""): string[] => {
  if (!isRecord(node)) return [];
  const found: string[] = [];
  if (node.properties !== undefined && node.type !== "object") found.push(`${path}:properties-without-object`);
  if (node.anyOf !== undefined && node.type !== undefined) found.push(`${path}:type-beside-anyOf`);
  if (Array.isArray(node.required)) {
    const props = isRecord(node.properties) ? node.properties : {};
    for (const r of node.required) if (!(String(r) in props)) found.push(`${path}:required.${String(r)}`);
  }
  for (const [key, value] of Object.entries(node)) {
    if (!ALLOWED.has(key)) found.push(`${path}:${key}`);
    if (key === "properties" && isRecord(value)) {
      for (const [name, child] of Object.entries(value)) {
        found.push(...rejectedKeywords(child, `${path}.properties.${name}`));
      }
    } else if (key === "items") {
      found.push(...rejectedKeywords(value, `${path}.items`));
    } else if (key === "anyOf" && Array.isArray(value)) {
      value.forEach((b, i) => found.push(...rejectedKeywords(b, `${path}.anyOf.${i}`)));
    }
  }
  return found;
};

describe("gemini schema sanitizer: real Notion MCP schemas", () => {
  it("the capture still carries the keywords Gemini rejected (fixture is live)", () => {
    const raw = JSON.stringify(notionTools().map((t) => t.inputSchema));
    expect(raw).toContain('"propertyNames"');
    expect(raw).toContain('"$ref"');
    expect(raw).toContain('"$schema"');
  });

  it("toGeminiTools sends no rejected keyword for any of the 40 Notion tools", () => {
    const tools = notionTools();
    expect(tools.length).toBe(40);
    const decls = toGeminiTools(tools.map((t) => ({ ...t })))?.[0]?.functionDeclarations ?? [];
    expect(decls.length).toBe(40);
    const offenders = decls.flatMap((d) => rejectedKeywords(d.parameters).map((k) => `${d.name}${k}`));
    expect(offenders).toEqual([]);
  });

  it("notion-create-pages keeps its required list, types and the map-typed properties param", () => {
    const tool = notionTools().find((t) => t.name === "notion-create-pages")!;
    const decl = toGeminiTools([{ ...tool }])?.[0]?.functionDeclarations[0];
    const params = decl?.parameters as ToolJSONSchema;
    const rawRequired = (tool.inputSchema as { required?: string[] }).required ?? [];
    expect(rawRequired.length).toBeGreaterThan(0);
    expect(params.type).toBe("object");
    expect(params.required).toEqual(rawRequired);
    const pages = params.properties?.pages as ToolJSONSchema;
    expect(pages.type).toBe("array");
    const item = pages.items as ToolJSONSchema;
    expect(item.type).toBe("object");
    const mapParam = item.properties?.properties as ToolJSONSchema;
    expect(mapParam.type).toBe("object");
    expect(typeof mapParam.description).toBe("string");
    expect("propertyNames" in mapParam).toBe(false);
  });
});

describe("gemini schema sanitizer: keyword translations", () => {
  it("keeps type, required, enum, description, bounds and nested items", () => {
    const schema: ToolJSONSchema = {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["a", "b"], description: "m" },
        n: { type: "integer", minimum: 1, maximum: 9 },
        tags: { type: "array", items: { type: "string", pattern: "^x" }, maxItems: 3 },
      },
      required: ["mode"],
    };
    expect(toGeminiParameterSchema(schema)).toEqual(schema);
  });

  it("drops rejected keywords at every depth and does not mutate the input", () => {
    const schema: ToolJSONSchema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: {
        map: { type: "object", propertyNames: { type: "string" }, patternProperties: { "^a": {} } },
        cond: { type: "string", if: { minLength: 1 }, then: {}, else: {}, not: {}, $ref: "#/$defs/x" },
      },
      $defs: { x: { type: "string" } },
    };
    const before = JSON.stringify(schema);
    const out = toGeminiParameterSchema(schema);
    expect(JSON.stringify(schema)).toBe(before);
    expect(rejectedKeywords(out)).toEqual([]);
    expect(out).toEqual({
      type: "object",
      properties: { map: { type: "object" }, cond: { type: "string" } },
    });
  });

  it("translates oneOf, allOf, string const, type null, and type beside anyOf", () => {
    const out = toGeminiParameterSchema({
      type: "object",
      allOf: [{ properties: { a: { type: "string" } }, required: ["a"] }],
      properties: {
        choice: { oneOf: [{ type: "string" }, { type: "number" }] },
        fixed: { const: "only" },
        nothing: { type: "null" },
        typed: { type: "string", anyOf: [{ format: "date" }, { type: "integer" }] },
      },
      required: ["choice", "ghost"],
    });
    expect(out).toEqual({
      type: "object",
      properties: {
        choice: { anyOf: [{ type: "string" }, { type: "number" }] },
        fixed: { type: "string", enum: ["only"] },
        nothing: { nullable: true },
        typed: { anyOf: [{ type: "string", format: "date" }, { type: "integer" }] },
        a: { type: "string" },
      },
      required: ["choice", "a"],
    });
  });

  it("pushes object keywords beside a union into its object branches (Notion rich_text items)", () => {
    const out = toGeminiParameterSchema({
      type: "object",
      properties: {
        rich: {
          allOf: [
            { type: "object", properties: { annotations: { type: "object" } }, required: ["annotations"] },
            {
              anyOf: [
                { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
                { type: "string" },
              ],
            },
          ],
        },
      },
    });
    expect(rejectedKeywords(out)).toEqual([]);
    expect(out.properties?.rich).toEqual({
      anyOf: [
        {
          type: "object",
          properties: { annotations: { type: "object" }, text: { type: "string" } },
          required: ["annotations", "text"],
        },
        { type: "string" },
      ],
    });
  });

  it("types a typeless node that carries properties as OBJECT", () => {
    expect(toGeminiParameterSchema({ properties: { a: { type: "string" } } })).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
    });
  });

  it("drops a non-string enum (Gemini enums are string-only)", () => {
    expect(toGeminiParameterSchema({ type: "integer", enum: [1, 2] })).toEqual({ type: "integer" });
  });

  it("toGeminiTools composes normalize then sanitize", () => {
    const inputSchema = { type: "object", properties: { m: { type: "object", propertyNames: { type: "string" } } } };
    const out = toGeminiTools([{ name: "t", description: "d", inputSchema }]);
    expect(out?.[0]?.functionDeclarations[0]?.parameters).toEqual(
      toGeminiParameterSchema(normalizeToolSchema(inputSchema).schema),
    );
    expect(rejectedKeywords(out?.[0]?.functionDeclarations[0]?.parameters)).toEqual([]);
  });
});
