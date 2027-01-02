/**
 * MCP v2 SDK client factory.
 *
 * Negotiates the 2026-07-28 stateless protocol (`server/discover`, `Mcp-Method` /
 * `Mcp-Name` routing headers, response cache hints) on `streamable-http` with automatic
 * fallback to 2025-era `initialize`. `stdio` and legacy `sse` stay on direct connect so
 * Docker probe containers never collide on `--name` and stderr HTTP auto-detection sees
 * output immediately.
 */
import type { Client } from "@modelcontextprotocol/client";
import type { MCPServer } from "../types.js";
import { loadMcpClient } from "./load-mcp-client.js";

/**
 * Create a configured MCP v2 `Client` for the given transport type.
 *
 * @param transport - Resolved MCP transport (`"streamable-http"`, `"sse"`, or `"stdio"`)
 * @returns Configured SDK `Client` instance
 */
export async function createMcpSdkClient(transport: MCPServer["transport"]): Promise<Client> {
  const { Client } = await loadMcpClient();
  return new Client(
    { name: "reactive-agents", version: "1.0.0" },
    transport === "streamable-http"
      ? { capabilities: {}, versionNegotiation: { mode: "auto" } }
      : { capabilities: {} },
  );
}
