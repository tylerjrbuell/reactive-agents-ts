/**
 * Minimal stdio MCP server with one tool, `create-pages`, whose inputSchema
 * has the shape of Notion's `notion-create-pages` (approximated; the live
 * schema was not recorded in the 2026-12-01 trace). Used by
 * packages/tools/tests/mcp-input-schema-seam.test.ts.
 */
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { NOTION_CREATE_PAGES_INPUT_SCHEMA } from "./notion-create-pages-schema.js";

const server = new Server({ name: "notion-shaped-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler("tools/list", async () => ({
  tools: [{ name: "create-pages", description: "Create pages.", inputSchema: NOTION_CREATE_PAGES_INPUT_SCHEMA }],
}));

server.setRequestHandler("tools/call", async (req) => ({
  content: [{ type: "text", text: JSON.stringify(req.params.arguments ?? {}) }],
}));

await server.connect(new StdioServerTransport());
