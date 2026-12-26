/**
 * Ephemeral MCP connect + tools/list for Cortex “Refresh tools” (Tools tab).
 * Disconnects after discovery so the desk does not hold long-lived MCP transports.
 */
import { Effect } from "effect";
import { makeMCPClient, pickMCPToolAnnotations, type MCPToolAnnotations } from "@reactive-agents/tools";
import type { MCPServerConfig } from "@reactive-agents/runtime";
import { cortexLog } from "../cortex-log.js";
import { toMcpConnectConfig } from "./mcp-connect-config.js";

export type DiscoveredMcpTool = {
  toolName: string;
  description?: string;
  /** The tool's JSON Schema input as the server reported it. */
  inputSchema?: Record<string, unknown>;
  /** Advisory MCP ToolAnnotations reported by the server (`readOnlyHint`, `destructiveHint`, etc.). */
  annotations?: MCPToolAnnotations;
};

export function discoverMcpTools(config: MCPServerConfig): Promise<DiscoveredMcpTool[]> {
  // Name and transport only: endpoints and command lines often carry tokens in the query string or args.
  cortexLog("info", "mcp", `discover "${config.name}" transport=${config.transport}`);
  return Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* makeMCPClient;
      // The same connect request the playground uses (saved OAuth `auth` included), via the one builder.
      const server = yield* client.connect(toMcpConnectConfig(config));
      const schemas = server.toolSchemas ?? [];
      const out: DiscoveredMcpTool[] = [];
      for (let i = 0; i < server.tools.length; i++) {
        const raw = server.tools[i];
        const toolName = `${server.name}/${raw}`;
        const description = schemas[i]?.description;
        const inputSchema = schemas[i]?.inputSchema;
        const annotations = pickMCPToolAnnotations(schemas[i]?.annotations);
        out.push({
          toolName,
          ...(description !== undefined && description !== "" ? { description } : {}),
          ...(inputSchema !== undefined && inputSchema !== null ? { inputSchema } : {}),
          ...(annotations !== undefined ? { annotations } : {}),
        });
      }
      yield* client.disconnect(server.name);
      yield* Effect.logInfo(`[MCP discover] "${config.name}" → ${out.length} tool(s) cached`);
      return out;
    }),
  ).catch((err: unknown) => {
    cortexLog("error", "mcp", `discover "${config.name}" FAILED: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  });
}
