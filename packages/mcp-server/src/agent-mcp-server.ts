// The low-level `Server` (JSDoc-deprecated in favour of `McpServer`, still supported in SDK 1.x)
// keeps the tool input as plain JSON Schema. `McpServer.registerTool` needs a zod schema from the
// SDK's own zod copy: the workspace's hoisted zod 3.25 gives TS2589 (excessively deep) and a
// separate zod 4 copy is not assignable to the SDK's `AnySchema`. Same ruling as
// `@reactive-agents/docs-mcp` (`packages/docs-mcp/src/server.ts`). One string field is easy to
// validate by hand.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { messageOf } from "./errors.js";
import { PACKAGE_VERSION } from "./version.js";

/**
 * Runs the agent on one task. The package never imports the runtime: the host
 * (`agent.serveMCP()`, `rax serve`, or your own code) supplies this function.
 *
 * `context` deliberately carries no auth information (no bearer token, no
 * `AuthInfo`). That is the no-token-passthrough boundary from the MCP security
 * best practices: whatever authenticated the HTTP request never reaches the agent.
 *
 * @param input - The task text the MCP host sent as the tool's `input` argument.
 * @param context - `signal` aborts when the host cancels the call or the connection closes.
 * @returns `success: false` is reported to the host as a tool error (`isError: true`).
 */
export type AgentExecutor = (
  input: string,
  context: { readonly signal?: AbortSignal },
) => Promise<{ readonly output: string; readonly success: boolean }>;

/** Options for {@link createAgentMcpServer}. */
export interface AgentMcpServerOptions {
  /** Server name advertised in the MCP `initialize` handshake. Also used as the tool title. */
  readonly name: string;
  /** What the agent does. Becomes the tool description the host's model reads. */
  readonly description: string;
  /**
   * Server version advertised in the handshake. Defaults to this package's version
   * ({@link PACKAGE_VERSION}), which tracks the lockstep framework release.
   */
  readonly version?: string;
  /** Runs the agent. See {@link AgentExecutor}. */
  readonly executor: AgentExecutor;
  /** Tool name. Defaults to {@link DEFAULT_TOOL_NAME} (`run_agent`). */
  readonly toolName?: string;
}

/** A configured MCP server exposing one agent tool. Connect it to any MCP transport. */
export interface AgentMcpServerHandle {
  /** The underlying SDK server, for hosts that need to register more capabilities. */
  readonly server: Server;
  /** Connect to a transport (stdio, streamable HTTP, in-memory). One transport per handle. */
  connect(transport: Transport): Promise<void>;
  /** Close the transport. In-flight tool calls see their `signal` abort. */
  close(): Promise<void>;
}

/** Default name of the single tool the server advertises. */
export const DEFAULT_TOOL_NAME = "run_agent";

function textResult(text: string, isError: boolean): CallToolResult {
  return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

/** The `input` argument when it is a non-empty string; otherwise an `InvalidParams` protocol error. */
function inputOf(args: Record<string, unknown> | undefined): string {
  const input = args?.["input"];
  if (typeof input !== "string" || input.trim() === "") {
    throw new McpError(ErrorCode.InvalidParams, "Invalid arguments: `input` must be a non-empty string");
  }
  return input;
}

/**
 * Build an MCP server that exposes one agent as one tool (default `run_agent`,
 * input `{ input: string }`).
 *
 * - `success: false` from the executor becomes `isError: true` with the output text.
 * - An executor throw becomes `isError: true` with the error message; the server
 *   keeps answering. A failed run never takes the server down.
 * - Missing, empty or non-string `input`, or an unknown tool name, is an MCP
 *   `InvalidParams` protocol error; the executor does not run.
 *
 * @example
 * ```ts
 * const handle = createAgentMcpServer({
 *   name: "researcher",
 *   description: "Researches a topic and returns a cited summary",
 *   executor: async (input) => ({ output: await research(input), success: true }),
 * });
 * await handle.connect(new StdioServerTransport());
 * ```
 */
export function createAgentMcpServer(options: AgentMcpServerOptions): AgentMcpServerHandle {
  const { executor } = options;
  const toolName = options.toolName ?? DEFAULT_TOOL_NAME;
  const tool: Tool = {
    name: toolName,
    title: options.name,
    description: options.description,
    inputSchema: {
      type: "object",
      properties: {
        input: { type: "string", minLength: 1, description: "The task or question for the agent, in plain language." },
      },
      required: ["input"],
    },
  };

  const server = new Server({ name: options.name, version: options.version ?? PACKAGE_VERSION }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [tool] }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    if (request.params.name !== toolName) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    }
    const input = inputOf(request.params.arguments);
    try {
      const result = await executor(input, { signal: extra.signal });
      return textResult(result.output, !result.success);
    } catch (error) {
      return textResult(messageOf(error), true);
    }
  });

  return {
    server,
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
  };
}
