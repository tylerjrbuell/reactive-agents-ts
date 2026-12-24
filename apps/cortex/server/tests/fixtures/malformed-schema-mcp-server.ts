/**
 * Minimal stdio MCP server for the chat strategy matrix. Exposes:
 *  - `echo`: a well-formed tool the scripted turn can call.
 *  - `run_funnel`: carries the Task 1 malformed schema (an `anyOf` array branch
 *    with no `items`), as the Umami MCP server does in the wild.
 *
 * Optional first argument: a log file. The server appends `start` when it launches and
 * `call:<tool>` for each call it receives, so a test can prove what reached the process.
 */
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const logFile = process.argv[2];
const log = (line: string): void => {
  if (logFile) appendFileSync(logFile, `${line}\n`);
};
log("start");

const server = new Server({ name: "matrix-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler("tools/list", async () => ({
  tools: [
    {
      name: "echo",
      description: "Echo back the given text.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    {
      name: "run_funnel",
      description: "Run a funnel over the given steps (malformed schema fixture).",
      inputSchema: { type: "object", properties: { steps: { anyOf: [{ type: "array" }, { type: "string" }] } } },
    },
  ],
}));

server.setRequestHandler("tools/call", async (req) => {
  log(`call:${req.params.name}`);
  const args = (req.params.arguments ?? {}) as { text?: string };
  return { content: [{ type: "text", text: `echo:${args.text ?? ""}` }] };
});

await server.connect(new StdioServerTransport());
