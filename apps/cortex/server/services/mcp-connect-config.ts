/**
 * The one place a saved Cortex MCP server (`MCPServerConfig`, parsed from its row by
 * `parseMcpConfig`) becomes the connect request the framework's MCP client takes.
 *
 * Discovery (Refresh tools), the probe/test, and the playground invoke all connect through this,
 * so a connection field added to the saved config (OAuth `auth`, `headers`, ...) reaches every
 * connect path at once. Agent runs (desk, chat, gateway, channel hub) hand the saved config to the
 * builder's `.withMCP` as is (one resolver, `getEnabledMcpConfigsByIds`), so nothing is copied there.
 * Agent-only policy fields (`readOnly`, `defaultRiskLevel`, `trustAnnotations`) are not connection
 * settings: the client's `connect` does not take them, and a probe or playground call needs none.
 * `auth` is passed through untouched: a URL-only server (no `auth`) lets the framework reuse a login
 * stored by `rax mcp login`, `auth: false` opts out of that, and an OAuth object is used as saved.
 */
import type { Effect } from "effect";
import type { makeMCPClient } from "@reactive-agents/tools";
import type { MCPServerConfig } from "@reactive-agents/runtime";
import { inferHttpMcpTransport } from "./mcp-config-import.js";

/** What the MCP client's `connect` takes (also accepted by `ToolService.connectMCPServer`). */
export type McpConnectConfig = Parameters<Effect.Effect.Success<typeof makeMCPClient>["connect"]>[0];

/** The transport a saved config implies: its own, else stdio for a command, else sse / streamable-http for an endpoint. */
const transportOf = (cfg: MCPServerConfig): MCPServerConfig["transport"] =>
  cfg.transport ?? (cfg.command ? "stdio" : cfg.endpoint ? inferHttpMcpTransport(cfg.endpoint) : undefined);

/** Saved MCP server config to the framework connect request: every connection field, `auth` included. */
export function toMcpConnectConfig(cfg: MCPServerConfig): McpConnectConfig {
  const transport = transportOf(cfg);
  return {
    name: cfg.name,
    ...(transport !== undefined ? { transport } : {}),
    ...(cfg.endpoint !== undefined ? { endpoint: cfg.endpoint } : {}),
    ...(cfg.command !== undefined ? { command: cfg.command } : {}),
    ...(cfg.args !== undefined ? { args: cfg.args } : {}),
    ...(cfg.cwd !== undefined ? { cwd: cfg.cwd } : {}),
    ...(cfg.env !== undefined ? { env: cfg.env } : {}),
    ...(cfg.headers !== undefined ? { headers: cfg.headers } : {}),
    ...(cfg.auth !== undefined ? { auth: cfg.auth } : {}),
    ...(cfg.tokenStore !== undefined ? { tokenStore: cfg.tokenStore } : {}),
  };
}
