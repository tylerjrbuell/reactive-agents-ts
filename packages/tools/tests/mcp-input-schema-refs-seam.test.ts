// Run: bun test packages/tools/tests/mcp-input-schema-refs-seam.test.ts --timeout 30000
//
// An MCP inputSchema may reach a parameter's shape through `$ref` into the
// schema's ROOT `$defs`/`definitions`. mcpInputSchemaToParameters copies each
// parameter's schema on its own, so the root is gone on the wire and a raw
// `"#/$defs/X"` points at nothing: the model cannot see the shape and a strict
// provider may reject the tool. Found 2026-12-01 on 4 live Notion tools
// (notion-update-data-source, query-data-sources, query-meeting-notes,
// query-sessions): wiki/Research/Harness-Reports/2026-12-01-mcp-schema-token-cost.md.
//
// Unbounded inlining was the first fix and grew notion-query-data-sources from
// 26k to 103k chars, so the converter shows each definition (and each large
// repeated anyOf/oneOf branch) in full once per parameter, as a stand-in after,
// and cuts a tool still over budget from its deepest level up
// (mcp/input-schema-bounds.ts).
//
// RED-ON-CUT: pass `prop` instead of `resolveParameterSchema(...)` in
// mcpInputSchemaToParameters and the ref cases fail (the validation case
// passes either way and guards against a regression); make the build-pass
// claim always expand and the recursion and both stand-in cases fail; skip
// fitToolSchemaBudget in the converter and the budget case fails.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";

import { mcpInputSchemaToParameters, toFunctionCallingTool, validateToolInput } from "../src/index.js";
import { fitToolSchemaBudget, MCP_TOOL_SCHEMA_BUDGET_CHARS } from "../src/mcp/input-schema-bounds.js";
import type { ToolDefinition } from "../src/types.js";
import { NOTION_UPDATE_DATA_SOURCE_INPUT_SCHEMA as SCHEMA } from "./fixtures/notion-update-data-source-schema.js";

const definition = (inputSchema: Record<string, unknown>): ToolDefinition => ({
  name: "notion/notion-update-data-source",
  description: "Update a data source.",
  parameters: mcpInputSchemaToParameters(inputSchema),
  riskLevel: "medium",
  timeoutMs: 30_000,
  requiresApproval: false,
  source: "mcp",
});

type WireProps = Record<string, Record<string, unknown>>;
const wireProps = (d: ToolDefinition): WireProps =>
  (toFunctionCallingTool(d).input_schema as { properties: WireProps }).properties;

const hasRef = (v: unknown): boolean => JSON.stringify(v).includes('"$ref"');

describe("MCP $ref into root $defs: the wire schema is self-contained", () => {
  it("inlines referenced definitions (and the ones they reference); ships no $ref and no unreferenced def", () => {
    const props = wireProps(definition(SCHEMA));
    const layout = props.page_layout!;
    expect(hasRef(props)).toBe(false);
    const sidebar = (layout.properties as WireProps).sidebar!;
    const [propertiesModule, propertyModule] = (sidebar.items as { anyOf: Record<string, unknown>[] }).anyOf;
    expect(propertyModule).toEqual(SCHEMA.$defs.pageLayoutPropertyModule);
    expect(propertiesModule).toEqual({
      ...SCHEMA.$defs.pageLayoutPropertiesModule,
      properties: {
        ...SCHEMA.$defs.pageLayoutPropertiesModule.properties,
        properties: { type: "array", items: SCHEMA.$defs.pageLayoutPropertyEntry },
      },
    });
    expect(JSON.stringify(props)).not.toContain("must not ship");
  });

  it("a parameter that is a bare $ref (draft-07 `definitions`) gets the target's type; its own description wins", () => {
    const [filter] = mcpInputSchemaToParameters({
      type: "object",
      properties: { filter: { $ref: "#/definitions/Filter", description: "Which rows." } },
      definitions: { Filter: { type: "object", description: "def", properties: { field: { type: "string" } } } },
    });
    expect(filter!.type).toBe("object");
    expect(filter!.description).toBe("Which rows.");
    expect(filter!.jsonSchema).toEqual({
      type: "object",
      description: "Which rows.",
      properties: { field: { type: "string" } },
    });
  });

  it("a recursive definition is inlined once and is a typed stand-in at the cycle, not expanded forever", () => {
    const [tree] = mcpInputSchemaToParameters({
      type: "object",
      properties: { tree: { $ref: "#/$defs/Node" } },
      $defs: {
        Node: {
          type: "object",
          properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#/$defs/Node" } } },
        },
      },
    });
    expect(hasRef(tree!.jsonSchema)).toBe(false);
    expect(tree!.jsonSchema).toEqual({
      type: "object",
      properties: {
        name: { type: "string" },
        children: {
          type: "array",
          items: { type: "object", description: "Same shape as Node, shown in full at tree." },
        },
      },
    });
  });

  it("a definition used twice in a parameter is shown in full once (shallowest), then as a typed stand-in", () => {
    const filter = { type: "object", properties: { field: { type: "string" }, equals: { type: "string" } } };
    const [where] = mcpInputSchemaToParameters({
      type: "object",
      properties: {
        where: {
          type: "object",
          properties: {
            and: { type: "array", items: { type: "object", properties: { nested: { $ref: "#/$defs/Filter" } } } },
            first: { $ref: "#/$defs/Filter" },
          },
        },
      },
      $defs: { Filter: filter },
    });
    const props = where!.jsonSchema!.properties as Record<string, unknown>;
    expect(props.first).toEqual(filter);
    expect(props.and).toEqual({
      type: "array",
      items: {
        type: "object",
        properties: { nested: { type: "object", description: "Same shape as Filter, shown in full at where.first." } },
      },
    });
  });

  it("a large anyOf branch repeated in a parameter is shown in full once, then as a stand-in", () => {
    const big = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`field_${i}`, { type: "string" }])),
    };
    const [p] = mcpInputSchemaToParameters({
      type: "object",
      properties: {
        p: {
          type: "object",
          properties: { a: { anyOf: [big, { type: "string" }] }, b: { anyOf: [{ type: "null" }, big] } },
        },
      },
    });
    const props = p!.jsonSchema!.properties as Record<string, { anyOf: unknown[] }>;
    expect(props.a!.anyOf[0]).toEqual(big);
    expect(props.b!.anyOf[1]).toEqual({
      type: "object",
      description: "Same shape as the option, shown in full at p.a.anyOf[0].",
    });
  });

  it(`a tool over the ${MCP_TOOL_SCHEMA_BUDGET_CHARS}-char budget is cut from its deepest level; under budget is unchanged`, () => {
    const small = { type: "object", properties: { id: { type: "string" } } };
    const deep = {
      type: "object",
      properties: {
        outer: {
          type: "object",
          properties: {
            inner: {
              type: "object",
              properties: { code: { type: "string", enum: Array.from({ length: 2_000 }, (_, i) => `code_${i}`) } },
            },
          },
        },
      },
    };
    expect(fitToolSchemaBudget([small], MCP_TOOL_SCHEMA_BUDGET_CHARS)).toEqual([small]);
    const [fitSmall, fitDeep] = fitToolSchemaBudget([small, deep], MCP_TOOL_SCHEMA_BUDGET_CHARS);
    expect(JSON.stringify([fitSmall, fitDeep]).length).toBeLessThanOrEqual(MCP_TOOL_SCHEMA_BUDGET_CHARS);
    expect(fitSmall).toEqual(small);
    expect(fitDeep).toEqual({
      type: "object",
      properties: { outer: { type: "object", properties: { inner: { type: "object", properties: {} } } } },
    });

    // Through the converter: the wire is cut, validation types still come from the full shape.
    const [param] = mcpInputSchemaToParameters({
      type: "object",
      properties: { rows: { type: "array", items: deep } },
    });
    expect(param!.type).toBe("array");
    expect(Object.keys(param!.items?.properties ?? {})).toEqual(["outer"]);
    expect(JSON.stringify(param!.jsonSchema).length).toBeLessThanOrEqual(MCP_TOOL_SCHEMA_BUDGET_CHARS);
  });

  it("a $ref that resolves to nothing is dropped (an open schema), not shipped dangling", () => {
    const [p] = mcpInputSchemaToParameters({
      type: "object",
      properties: { p: { type: "array", items: { $ref: "#/$defs/missing" } } },
    });
    expect(p!.jsonSchema).toEqual({ type: "array", items: {} });
  });

  it("validation accepts a value of the inlined shape", async () => {
    const value = {
      sidebar: [
        { type: "properties", properties: [{ property: "Status", visibility: "show" }] },
        { type: "property", property: "Owner" },
      ],
    };
    const ok = await Effect.runPromise(
      validateToolInput(definition(SCHEMA), { data_source_id: "ds1", page_layout: value }),
    );
    expect(ok.page_layout).toEqual(value);
  });
});
