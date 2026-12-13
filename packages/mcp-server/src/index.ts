/**
 * @reactive-agents/mcp-server: expose a Reactive Agents agent as an MCP server.
 *
 * The agent arrives as an injected {@link AgentExecutor}; this package depends on
 * neither the runtime nor the reasoning layer.
 *
 * @packageDocumentation
 */
export {
  AGENT_CARD_URI,
  createAgentMcpServer,
  DEFAULT_CACHE_HINTS,
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_RUN_TIMEOUT_MS,
  DEFAULT_TOOL_NAME,
  STEER_TOOL_NAME,
  type AgentCardData,
  type AgentExecutor,
  type AgentMcpCacheHints,
  type AgentSteerFn,
  type SteerReceipt,
  type AgentMcpServerHandle,
  type AgentMcpServerOptions,
  type AgentRunStructured,
  type McpResponseFormat,
} from "./agent-mcp-server.js";
export { McpServerConfigError } from "./errors.js";
export { serveAgentMcpHttp, type AgentMcpHttpServer, type ServeAgentMcpHttpOptions } from "./http.js";
export { serveAgentMcpStdio, type AgentMcpStdioServer, type ServeAgentMcpStdioOptions } from "./stdio.js";
export type { AuthInfo, McpOAuthOptions, OAuthTokenVerifier } from "./oauth.js";
