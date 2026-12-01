// Run: bun run repo test apps/cortex/server/tests/tool-catalog-mcp-parameters.test.ts
//
// The catalog builds a cached MCP tool's parameters from its stored inputSchema through the framework
// converter (mcpInputSchemaToParameters), so the Tools UI and playground can render arguments.
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import { buildToolCatalog } from "../services/tool-catalog.js";

const NOTION_SCHEMA = {
  type: "object",
  properties: {
    pages: {
      type: "array",
      description: "Pages to create",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          kind: { type: "string", enum: ["doc", "db"] },
        },
        required: ["title"],
      },
    },
    parent: { type: "string", description: "Parent id" },
  },
  required: ["pages"],
};

function setup(inputSchema?: Record<string, unknown>, rawJson?: string) {
  const db = new Database(":memory:");
  applySchema(db);
  insertMcpServer(db, "notion", { name: "notion", transport: "stdio", command: "echo" });
  replaceMcpCachedTools(db, "notion", [{ toolName: "notion-create-pages", description: "Create", ...(inputSchema ? { inputSchema } : {}) }]);
  if (rawJson !== undefined) {
    db.prepare(`UPDATE cortex_mcp_cached_tools SET input_schema_json = ? WHERE server_id = 'notion'`).run(rawJson);
  }
  const entry = buildToolCatalog(db).find((e) => e.kind === "mcp");
  if (!entry) throw new Error("mcp entry missing");
  return entry;
}

describe("tool catalog MCP parameters", () => {
  it("builds parameters from the stored schema, keeping the server's jsonSchema", () => {
    const entry = setup(NOTION_SCHEMA);
    expect(entry.parameters.map((p) => [p.name, p.required])).toEqual([
      ["pages", true],
      ["parent", false],
    ]);
    const pages = entry.parameters[0];
    expect(pages?.type).toBe("array");
    expect(pages?.jsonSchema).toMatchObject({ type: "array", items: { type: "object" } });
    expect(entry.executableHint).toBeUndefined();
  });

  it("keeps the refresh hint and empty parameters when no schema is stored", () => {
    const entry = setup(undefined);
    expect(entry.parameters).toEqual([]);
    expect(entry.executableHint).toContain("Refresh tools");
  });

  it("treats invalid or non-object stored JSON as no schema", () => {
    for (const raw of ["{not json", "null", "[1]"]) {
      const entry = setup(undefined, raw);
      expect(entry.parameters).toEqual([]);
      expect(entry.executableHint).toContain("Refresh tools");
    }
  });
});
