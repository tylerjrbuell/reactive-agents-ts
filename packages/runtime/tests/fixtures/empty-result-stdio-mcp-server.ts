/** Minimal stdio MCP server: `order_status` succeeds with an empty `content` array. Used by receipt-empty-tool-result.test.ts. */
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const server = new Server({ name: "empty-result-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler("tools/list", async () => ({
  tools: [
    { name: "order_status", description: "Look up the order status.", inputSchema: { type: "object", properties: {} } },
  ],
}));

server.setRequestHandler("tools/call", async () => ({ content: [] }));

await server.connect(new StdioServerTransport());
