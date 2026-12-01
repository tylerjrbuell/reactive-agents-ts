// Run: bun test packages/tools/tests/mcp-input-schema-seam.test.ts --timeout 30000
//
// MCP tools keep their inputSchema per parameter (mcp/input-schema-parameters.ts).
// Before, registration copied only name/type/description/required, so an
// array parameter's items defaulted to `{ type: "string" }` on the wire: a
// model was told Notion's `pages` is `string[]` and sent `["title"]` (qwen3:4b)
// or had `[{...}]` rejected by the provider ("/pages/0 expected string, but got
// object", Groq). Trace 01M8QTCZ80WW9NVSETNA2QCXP3, 2026-12-01.
//
// RED-ON-CUT: drop the `jsonSchema` branch in toParameterJsonSchema, or
// register MCP tools with the old name/type/description/required copy, and
// the wire and integration cases fail.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { join } from "node:path";

import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../src/tool-service.js";
import { mcpInputSchemaToParameters, toFunctionCallingTool, validateToolInput } from "../src/index.js";
import type { ToolDefinition } from "../src/types.js";
import { NOTION_CREATE_PAGES_INPUT_SCHEMA as SCHEMA } from "./fixtures/notion-create-pages-schema.js";

const FIXTURE = join(import.meta.dir, "fixtures", "notion-shaped-stdio-mcp-server.ts");

const definition = (parameters: ToolDefinition["parameters"]): ToolDefinition => ({
  name: "notion/notion-create-pages",
  description: "Create pages.",
  parameters,
  riskLevel: "medium",
  timeoutMs: 30_000,
  requiresApproval: false,
  source: "mcp",
});

type WireProps = Record<string, Record<string, unknown>>;
const wireProps = (d: ToolDefinition): WireProps =>
  (toFunctionCallingTool(d).input_schema as { properties: WireProps }).properties;

const PAGE = { properties: { title: "Bitcoin price" }, content: "BTC is up." };

describe("mcpInputSchemaToParameters", () => {
  const params = mcpInputSchemaToParameters(SCHEMA);
  const byName = new Map(params.map((p) => [p.name, p]));

  it("derives typed fields and keeps each property's schema verbatim", () => {
    expect(params.map((p) => [p.name, p.type, p.required])).toEqual([
      ["pages", "array", true],
      ["parent", "object", false],
      ["icon_mode", "string", false],
      ["note", "string", false],
      ["position", "number", false],
      ["value", "string", false],
    ]);
    const pages = byName.get("pages")!;
    expect(pages.items?.type).toBe("object");
    expect(pages.items?.required).toEqual(["properties"]);
    expect(Object.keys(pages.items?.properties ?? {})).toEqual(["properties", "content", "template_id"]);
    expect(pages.jsonSchema).toEqual(SCHEMA.properties.pages);
    expect(byName.get("icon_mode")?.enum).toEqual(["emoji", "none"]);
    expect(byName.get("icon_mode")?.default).toBe("none");
    expect(byName.get("parent")?.jsonSchema).toEqual(SCHEMA.properties.parent);
  });

  it("returns [] for a missing or property-less schema", () => {
    expect(mcpInputSchemaToParameters(undefined)).toEqual([]);
    expect(mcpInputSchemaToParameters({ type: "object" })).toEqual([]);
  });

  it("wire schema: pages is an array of page objects, not strings; anyOf/enum/nested shapes survive", () => {
    const props = wireProps(definition(params));
    const { description: _d, ...pagesWire } = props.pages!;
    const { description: _s, ...pagesServer } = SCHEMA.properties.pages;
    expect(pagesWire).toEqual(pagesServer);
    expect((props.pages!.items as { type: string }).type).toBe("object");
    expect(props.parent!.anyOf).toEqual(SCHEMA.properties.parent.anyOf);
    expect(props.icon_mode!.enum).toEqual(["emoji", "none"]);
    expect(props.note!.type).toEqual(["string", "null"]);
    expect(props.pages!.description).toBe("The pages to create.");
  });

  it("validation accepts [{...}] and rejects [\"title\"] with the item index", async () => {
    const d = definition(params);
    const ok = await Effect.runPromise(validateToolInput(d, { pages: [PAGE], parent: { page_id: "p1" } }));
    expect(ok.pages).toEqual([PAGE]);
    const bad = await Effect.runPromise(Effect.flip(validateToolInput(d, { pages: ["Bitcoin price"] })));
    expect(bad.parameter).toBe("pages");
    expect(bad.message).toContain("item 0 is string");
    expect(bad.message).toContain("properties, content, template_id");
  });

  it("a multi-type parameter accepts each of its types; a single-type one still type-checks", async () => {
    const d = definition(params);
    for (const value of ["a", ["a", "b"]]) {
      const ok = await Effect.runPromise(validateToolInput(d, { pages: [PAGE], value }));
      expect(ok.value).toEqual(value);
    }
    const bad = await Effect.runPromise(Effect.flip(validateToolInput(d, { pages: [PAGE], position: true })));
    expect(bad.parameter).toBe("position");
  });
});

describe("MCP registration uses the converter (stdio integration)", () => {
  it("a registered MCP tool's wire schema and validation see the server's shape", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* ToolService;
        yield* tools.connectMCPServer({ name: "fx", transport: "stdio", command: "bun", args: [FIXTURE] });
        const def = yield* tools.getTool("fx/create-pages");
        const bad = yield* Effect.either(
          tools.execute({ toolName: "fx/create-pages", arguments: { pages: ["Bitcoin price"] }, agentId: "a", sessionId: "s" }),
        );
        const good = yield* tools.execute({
          toolName: "fx/create-pages",
          arguments: { pages: [PAGE] },
          agentId: "a",
          sessionId: "s",
        });
        yield* tools.disconnectMCPServer("fx");
        return { def, bad, good };
      }).pipe(Effect.provide(ToolServiceLive.pipe(Layer.provide(EventBusLive)))),
    );

    const props = wireProps(result.def);
    expect((props.pages!.items as { type: string; required: string[] }).type).toBe("object");
    expect((props.pages!.items as { required: string[] }).required).toEqual(["properties"]);
    expect(props.parent!.anyOf).toBeDefined();
    expect(result.bad._tag).toBe("Left");
    expect(result.good.success).toBe(true);
    // The server's declared default is applied by the validator.
    expect(JSON.parse(String(result.good.result))).toEqual({ pages: [PAGE], icon_mode: "none" });
  }, 30_000);
});
