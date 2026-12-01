/**
 * Minimal stdio MCP server with one tool, `slow`, that never answers on its
 * own. When the client cancels the request (notifications/cancelled), the
 * SDK aborts the handler's signal and this server writes `cancelled <ms>` to
 * the file named by argv[2]. Used by
 * packages/tools/tests/tool-cancel-kill-seam.test.ts.
 */
import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const marker = process.argv[2] ?? "";

const server = new Server({ name: "cancel-observing-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "slow", description: "Waits until cancelled.", inputSchema: { type: "object", properties: {} } }],
}));

server.setRequestHandler(CallToolRequestSchema, (_req, extra) =>
  new Promise((resolve) => {
    const started = Date.now();
    extra.signal.addEventListener("abort", () => {
      writeFileSync(marker, `cancelled ${Date.now() - started}`);
      resolve({ content: [{ type: "text", text: "cancelled" }] });
    });
  }),
);

await server.connect(new StdioServerTransport());
