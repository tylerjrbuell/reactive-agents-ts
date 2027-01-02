/**
 * Lazy loaders for `@modelcontextprotocol/client` and its stdio entrypoint.
 *
 * Keeps the ~75–85 ms MCP SDK parse/init cost off cold-start paths whenever
 * no MCP server connection or OAuth flow is invoked. Relies on the runtime's
 * native ES module cache (zero mutable module-level state).
 */

/**
 * Dynamically imports `@modelcontextprotocol/client` on demand.
 *
 * @returns The resolved `@modelcontextprotocol/client` module namespace
 */
export function loadMcpClient(): Promise<typeof import("@modelcontextprotocol/client")> {
  return import("@modelcontextprotocol/client");
}

/**
 * Dynamically imports `@modelcontextprotocol/client/stdio` on demand.
 *
 * @returns The resolved `@modelcontextprotocol/client/stdio` module namespace
 */
export function loadMcpStdioClient(): Promise<typeof import("@modelcontextprotocol/client/stdio")> {
  return import("@modelcontextprotocol/client/stdio");
}
