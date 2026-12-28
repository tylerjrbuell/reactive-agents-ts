import { describe, it, expect } from "bun:test";
import { buildWireParameterSchema } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";

describe("buildWireParameterSchema", () => {
  it("forwards additionalProperties when present", () => {
    const w = buildWireParameterSchema(
      { name: "headers", type: "object", description: "h", additionalProperties: { type: "string" } },
      false,
    );
    expect(w.additionalProperties).toEqual({ type: "string" });
  });
  it("omits additionalProperties when absent", () => {
    const w = buildWireParameterSchema({ name: "u", type: "string", description: "d" }, false);
    expect("additionalProperties" in w).toBe(false);
  });
  describe("lossless MCP wire schemas preserve nested descriptions and $ref/$defs", () => {
    const pages = {
      name: "pages",
      type: "array",
      description: "Pages to create",
      jsonSchema: {
        type: "array",
        description: "server-side description",
        minItems: 1,
        $defs: {
          IconSpec: {
            type: "object",
            description: "Icon descriptor",
            properties: {
              emoji: { type: "string", description: "Single emoji character" },
            },
          },
        },
        items: {
          type: "object",
          description: "One page",
          required: ["properties"],
          properties: {
            properties: {
              type: "object",
              description: "Page properties",
              additionalProperties: { anyOf: [{ type: "string", description: "text" }, { type: "number" }] },
            },
            description: { type: "string", description: "The page description field", maxLength: 2000 },
            icon: { $ref: "#/$defs/IconSpec", description: "Optional page icon" },
          },
        },
      },
    } as const;

    it("preserves nested descriptions and $ref/$defs verbatim regardless of profile flag", () => {
      const wCompact = buildWireParameterSchema(pages, true);
      const wFull = buildWireParameterSchema(pages, false);
      const { description: _d, ...verbatim } = pages.jsonSchema;
      expect(wFull).toEqual({ ...verbatim, description: "Pages to create" });
      expect(wCompact).toEqual(wFull);
      expect(JSON.stringify(wCompact)).toContain("Page properties");
      expect(JSON.stringify(wCompact)).toContain("The page description field");
      expect(JSON.stringify(wCompact)).toContain("Single emoji character");
      expect(JSON.stringify(wCompact)).toContain("#/$defs/IconSpec");
    });
  });

  it("preserves description on array parameters", () => {
    const w = buildWireParameterSchema({ name: "a", type: "array", description: "d" }, true);
    expect(w).toEqual({ type: "array", description: "d", items: { type: "string" } });
  });
});
