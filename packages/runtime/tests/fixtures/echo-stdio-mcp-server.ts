/** Minimal stdio MCP server: one `echo` tool. Used by mcp-tools-vs-allowedtools.test.ts. */
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const server = new Server({ name: "echo-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler("tools/list", async () => ({
  tools: [
    {
      name: "echo",
      description: "Echo back the given text.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    {
      name: "shout",
      description: "Echo back the given text, upper-cased.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
  ],
}));

server.setRequestHandler("tools/call", async (req) => {
  const args = (req.params.arguments ?? {}) as { text?: string };
  const text = args.text ?? "";
  return { content: [{ type: "text", text: req.params.name === "shout" ? text.toUpperCase() : `echo:${text}` }] };
});

await server.connect(new StdioServerTransport());
