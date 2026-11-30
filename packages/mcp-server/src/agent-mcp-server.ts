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
import { McpServerConfigError, messageOf } from "./errors.js";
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
  /**
   * Most agent runs in flight at once. A call past the limit gets a tool error
   * (`isError: true`, "Server busy") and the executor does not run. A slot is held
   * until the executor settles, even when the caller has disconnected. A positive
   * integer; defaults to {@link DEFAULT_MAX_CONCURRENT_RUNS}.
   */
  readonly maxConcurrentRuns?: number;
  /**
   * Receives the error when the executor throws. The caller only sees the generic
   * "Agent run failed" tool error, so this hook is where the detail goes. Defaults
   * to writing one line to stderr (`console.error`).
   */
  readonly onError?: (error: unknown) => void;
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

/** Default for {@link AgentMcpServerOptions.maxConcurrentRuns}. */
export const DEFAULT_MAX_CONCURRENT_RUNS = 4;

/** Tool error text for an executor throw. The detail goes to `onError`, never to the caller. */
export const RUN_FAILED_MESSAGE = "Agent run failed";

/** Tool error text when every run slot is taken. */
export const BUSY_MESSAGE = "Server busy: too many agent runs in progress. Retry later.";

/** A counter of in-flight runs, shared by every server built from it. */
export interface RunSlots {
  /** Takes a slot and returns its release function, or `undefined` when all are taken. */
  tryAcquire(): (() => void) | undefined;
}

/** Run slots for `max` concurrent runs. Throws {@link McpServerConfigError} unless `max` is a positive integer. */
export function createRunSlots(max: number = DEFAULT_MAX_CONCURRENT_RUNS): RunSlots {
  if (!Number.isInteger(max) || max < 1) {
    throw new McpServerConfigError(`maxConcurrentRuns must be a positive integer, got ${String(max)}`);
  }
  let inFlight = 0;
  return {
    tryAcquire: () => {
      if (inFlight >= max) return undefined;
      inFlight++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight--;
      };
    },
  };
}

const defaultOnError = (error: unknown): void => {
  console.error(`[mcp-server] agent run failed: ${messageOf(error)}`);
};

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
 * - An executor throw becomes `isError: true` with the generic "Agent run failed";
 *   the error itself goes to `onError`, never to the caller. The server keeps
 *   answering. A failed run never takes the server down.
 * - At most `maxConcurrentRuns` executor calls run at once; a call past the limit
 *   gets the "Server busy" tool error.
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
  return buildAgentMcpServer(options, createRunSlots(options.maxConcurrentRuns));
}

/**
 * {@link createAgentMcpServer} with caller-owned run slots. The stateless HTTP server
 * builds one MCP server per request, so it shares one {@link RunSlots} across them.
 */
export function buildAgentMcpServer(options: AgentMcpServerOptions, slots: RunSlots): AgentMcpServerHandle {
  const { executor } = options;
  const onError = options.onError ?? defaultOnError;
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
    // The requested name is caller input: never echo it back.
    if (request.params.name !== toolName) throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    const input = inputOf(request.params.arguments);
    const release = slots.tryAcquire();
    if (release === undefined) return textResult(BUSY_MESSAGE, true);
    try {
      const result = await executor(input, { signal: extra.signal });
      return textResult(result.output, !result.success);
    } catch (error) {
      try {
        onError(error);
      } catch {
        // A throwing reporter must not turn a failed run into a protocol error.
      }
      return textResult(RUN_FAILED_MESSAGE, true);
    } finally {
      release();
    }
  });

  return {
    server,
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
  };
}
