import { Effect } from "effect";
import { describe, it, expect } from "bun:test";

import {
  adaptFunction,
  toFunctionCallingTool,
} from "../src/function-calling/function-adapter.js";
import {
  FILE_CONTENT_JSON_TYPES,
  toParameterJsonSchema,
} from "../src/function-calling/parameter-json-schema.js";
import { ToolParameterSchema, type ToolDefinition, type ToolParameter } from "../src/types.js";
import { dockerExecuteTool } from "../src/skills/docker-execution.js";
import { fileWriteTool } from "../src/skills/file-operations.js";

describe("Function Adapter", () => {
  it("should adapt a function to a tool definition + handler", async () => {
    const adapted = adaptFunction({
      name: "multiply",
      description: "Multiply two numbers",
      parameters: [
        {
          name: "a",
          type: "number",
          description: "First number",
          required: true,
        },
        {
          name: "b",
          type: "number",
          description: "Second number",
          required: true,
        },
      ],
      fn: (args) =>
        Effect.succeed((args.a as number) * (args.b as number)),
    });

    expect(adapted.definition.name).toBe("multiply");
    expect(adapted.definition.source).toBe("function");
    expect(adapted.definition.riskLevel).toBe("low");
    expect(adapted.definition.timeoutMs).toBe(30_000);

    const result = await Effect.runPromise(
      adapted.handler({ a: 3, b: 4 }),
    );
    expect(result).toBe(12);
  });

  it("should convert a tool definition to function calling format", () => {
    const fc = toFunctionCallingTool({
      name: "search",
      description: "Search query",
      parameters: [
        {
          name: "query",
          type: "string",
          description: "Search query",
          required: true,
        },
        {
          name: "limit",
          type: "number",
          description: "Max results",
          required: false,
        },
      ],
      riskLevel: "low",
      timeoutMs: 5000,
      requiresApproval: false,
      source: "builtin",
    });

    expect(fc.name).toBe("search");
    expect(fc.description).toBe("Search query");

    const schema = fc.input_schema as Record<string, unknown>;
    expect(schema).toHaveProperty("type", "object");

    const props = schema.properties as Record<string, unknown>;
    expect(props).toHaveProperty("query");
    expect(props).toHaveProperty("limit");

    const required = schema.required as string[];
    expect(required).toEqual(["query"]);
  });
});

// ToolParameter projection drift. Hand-picked field copies dropped `enum`,
// `items`, `additionalProperties` and `semantic` on the way to the model;
// toParameterJsonSchema is now the one projection. Every ToolParameter key is
// either carried (with the wire key that carries it) or excluded with a
// reason. Adding a key to ToolParameter fails the type check below until it is
// listed here, and the runtime check fails if the schema and this map diverge.
// RED-ON-CUT: drop a carried field from toParameterJsonSchema and the maximal
// case fails.
describe("ToolParameter projection drift", () => {
  const PROJECTION = {
    type: { carried: "type" },
    description: { carried: "description" },
    enum: { carried: "enum" },
    items: { carried: "items" },
    additionalProperties: { carried: "additionalProperties" },
    // "file-content" swaps `type` for an `anyOf` (pinned in the file-content case below).
    semantic: { carried: "type" },
    // The parent object schema's `properties` key.
    name: { excluded: "property key in the parent object schema" },
    // The parent object schema's `required` array.
    required: { excluded: "listed in the parent object schema's required array" },
    // Applied by the input validator when the model omits the value.
    default: { excluded: "applied by input-validator, not sent to the model" },
    // Closed off-enum heal table for the input validator.
    aliases: { excluded: "applied by input-validator, not sent to the model" },
    // Replaces the whole derived projection (pinned in tests/mcp-input-schema-seam.test.ts).
    jsonSchema: { excluded: "sent verbatim in place of the derived schema, never as its own key" },
  } as const satisfies Record<keyof ToolParameter, { carried: string } | { excluded: string }>;

  it("the map covers exactly the ToolParameterSchema fields", () => {
    expect(Object.keys(PROJECTION).sort()).toEqual(Object.keys(ToolParameterSchema.fields).sort());
  });

  it("a maximal parameter carries every non-excluded field", () => {
    const p: ToolParameter = {
      name: "headers",
      type: "array",
      description: "d",
      required: true,
      default: [],
      items: { type: "object" },
      additionalProperties: { type: "string" },
      enum: ["a", "b"],
      aliases: { x: "a" },
    };
    const wire: Readonly<Record<string, unknown>> = toParameterJsonSchema(p);
    for (const [key, rule] of Object.entries(PROJECTION)) {
      if ("carried" in rule) expect(wire[rule.carried]).toBeDefined();
      else expect(wire[key]).toBeUndefined();
    }
    // Shapeless object items get `properties: {}` (no normalizer repair).
    expect(wire.items).toEqual({ type: "object", properties: {} });
    expect(wire.enum).toEqual(["a", "b"]);
    expect(wire.additionalProperties).toEqual({ type: "string" });
  });

  it("file-content widens to an anyOf over the JSON types; arrays get default string items", () => {
    const content = toParameterJsonSchema({
      name: "c",
      type: "string",
      description: "",
      required: true,
      semantic: "file-content",
    });
    expect(content.type).toBeUndefined();
    expect(content.anyOf).toEqual([
      { type: "string" },
      { type: "object", properties: {} },
      { type: "array", items: {} },
      { type: "number" },
      { type: "boolean" },
    ]);
    expect(content.anyOf?.map((b) => b.type)).toEqual([...FILE_CONTENT_JSON_TYPES]);
    expect(toParameterJsonSchema({ name: "l", type: "array", description: "", required: false }).items).toEqual({
      type: "string",
    });
  });

  it("object parameters: open object gets properties {}, open map keeps additionalProperties only", () => {
    expect(toParameterJsonSchema({ name: "o", type: "object", description: "", required: false })).toEqual({
      type: "object",
      description: "",
      properties: {},
    });
    expect(
      toParameterJsonSchema({
        name: "m",
        type: "object",
        description: "",
        required: false,
        additionalProperties: { type: "string" },
      }),
    ).toEqual({ type: "object", description: "", additionalProperties: { type: "string" } });
    const shaped = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
    expect(
      toParameterJsonSchema({ name: "a", type: "array", description: "", required: false, items: shaped }).items,
    ).toEqual(shaped);
  });

  it("built-in enums and the file-write widening reach the function-calling schema", () => {
    const props = (t: ToolDefinition) =>
      (toFunctionCallingTool(t).input_schema as { properties: Record<string, { type: unknown; enum?: unknown }> })
        .properties;
    const lang = dockerExecuteTool.parameters.find((p) => p.enum !== undefined);
    expect(lang).toBeDefined();
    if (lang) expect(props(dockerExecuteTool)[lang.name]?.enum).toEqual(lang.enum);
    const content = props(fileWriteTool).content as { type?: unknown; anyOf?: readonly { type: string }[] };
    expect(content.type).toBeUndefined();
    expect(content.anyOf?.map((b) => b.type)).toEqual([...FILE_CONTENT_JSON_TYPES]);
  });
});
