/**
 * Minimal stdio MCP server with one tool, `slow`, that never answers on its
 * own. When the client cancels the request (notifications/cancelled), the
 * SDK aborts the handler's signal and this server writes `cancelled <ms>` to
 * the file named by argv[2]. Used by
 * packages/tools/tests/tool-cancel-kill-seam.test.ts.
 */
import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const marker = process.argv[2] ?? "";

const server = new Server({ name: "cancel-observing-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler("tools/list", async () => ({
  tools: [{ name: "slow", description: "Waits until cancelled.", inputSchema: { type: "object", properties: {} } }],
}));

server.setRequestHandler("tools/call", (_req, ctx) =>
  new Promise((resolve) => {
    const started = Date.now();
    ctx.mcpReq.signal.addEventListener("abort", () => {
      writeFileSync(marker, `cancelled ${Date.now() - started}`);
      resolve({ content: [{ type: "text", text: "cancelled" }] });
    });
  }),
);

await server.connect(new StdioServerTransport());
