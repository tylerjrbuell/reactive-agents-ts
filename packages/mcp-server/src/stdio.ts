import type { Readable, Writable } from "node:stream";
import { serveStdio, StdioServerTransport, type ServeStdioOptions } from "@modelcontextprotocol/server/stdio";
import { buildAgentMcpServer, createRunSlots, type AgentMcpServerOptions } from "./agent-mcp-server.js";

/** Options for {@link serveAgentMcpStdio}. */
export interface ServeAgentMcpStdioOptions extends AgentMcpServerOptions {
  /** Input stream. Defaults to `process.stdin`. */
  readonly stdin?: Readable;
  /** Output stream. Defaults to `process.stdout`. */
  readonly stdout?: Writable;
  /**
   * How legacy (2025-era `initialize`) stdio connections are handled.
   * Defaults to `"serve"` (serves both MCP v2 `2026-07-28` and legacy `2025-*` clients).
   */
  readonly legacy?: ServeStdioOptions["legacy"];
}

/** A running MCP stdio server handle. */
export interface AgentMcpStdioServer {
  /** Stop serving and close the stdio transport. */
  stop(): Promise<void>;
}

/**
 * Serve an agent as an MCP server over stdio, supporting both MCP v2 (`server/discover`)
 * and legacy (`initialize`) connections via one factory.
 *
 * @param options - Agent server and optional stdio stream options
 * @returns Handle whose `stop()` closes the transport and pinned server instance
 */
export function serveAgentMcpStdio(options: ServeAgentMcpStdioOptions): AgentMcpStdioServer {
  const slots = createRunSlots(options.maxConcurrentRuns);
  const transport =
    options.stdin !== undefined || options.stdout !== undefined
      ? new StdioServerTransport(options.stdin, options.stdout)
      : undefined;
  const handle = serveStdio(() => buildAgentMcpServer(options, slots).server, {
    ...(options.legacy !== undefined ? { legacy: options.legacy } : {}),
    ...(transport !== undefined ? { transport } : {}),
  });
  return { stop: () => handle.close() };
}
