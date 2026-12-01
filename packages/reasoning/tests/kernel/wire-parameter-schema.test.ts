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
  // 2026-12-01 (wiki/Research/Harness-Reports/2026-12-01-mcp-schema-token-cost.md):
  // verbatim MCP schemas carry nested descriptions (37% of the wire chars for
  // 34 Notion tools). Compact profiles strip them at every depth; the shape
  // (type, properties, required, items, enum, anyOf, validation keywords) stays.
  // RED-ON-CUT: strip only the top-level description in
  // buildWireParameterSchema -> this cell fails.
  describe("compact profile strips nested descriptions from a verbatim MCP schema", () => {
    const pages = {
      name: "pages",
      type: "array",
      description: "Pages to create",
      jsonSchema: {
        type: "array",
        description: "server-side description",
        minItems: 1,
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
            // A property NAMED "description" is shape, not an annotation: it stays.
            description: { type: "string", description: "The page description field", maxLength: 2000 },
            icon: { oneOf: [{ type: "string", enum: ["emoji", "file"], description: "kind" }, { type: "null" }] },
          },
        },
      },
    } as const;

    it("compact: no description keyword at any depth; shape kept", () => {
      const w = buildWireParameterSchema(pages, true);
      expect(w).toEqual({
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          required: ["properties"],
          properties: {
            properties: { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }] } },
            description: { type: "string", maxLength: 2000 },
            icon: { oneOf: [{ type: "string", enum: ["emoji", "file"] }, { type: "null" }] },
          },
        },
      });
    });

    it("full detail: the verbatim schema is unchanged", () => {
      const w = buildWireParameterSchema(pages, false);
      const { description: _d, ...verbatim } = pages.jsonSchema;
      expect(w).toEqual({ ...verbatim, description: "Pages to create" });
    });
  });

  it("keeps compact-profile + array behavior", () => {
    const w = buildWireParameterSchema({ name: "a", type: "array", description: "d" }, true);
    expect(w).toEqual({ type: "array", items: { type: "string" } });
  });
});
