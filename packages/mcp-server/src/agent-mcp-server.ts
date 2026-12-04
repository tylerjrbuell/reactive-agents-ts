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
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Resource,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { McpRunTimeoutError, McpServerConfigError, messageOf } from "./errors.js";
import { PACKAGE_VERSION } from "./version.js";

/**
 * Optional typed answer fields a run can report next to its text. Each field is
 * additive: a host that only reads `output` and `success` never sees them.
 */
export interface AgentRunStructured {
  /** The answer in its own words. Defaults to the run's `output` text when absent. */
  readonly answer?: string;
  /** Sources the answer relies on (URLs, document ids, file paths). */
  readonly sources?: readonly string[];
  /** Names of the tools the run called, in call order. */
  readonly tool_calls?: readonly string[];
  /** What the run could not establish. Empty or absent means nothing was reported as unknown. */
  readonly unknowns?: readonly string[];
}

/**
 * Runs the agent on one task. The package never imports the runtime: the host
 * (`agent.serveMCP()`, `rax serve`, or your own code) supplies this function.
 *
 * `context` deliberately carries no auth information (no bearer token, no
 * `AuthInfo`). That is the no-token-passthrough boundary from the MCP security
 * best practices: whatever authenticated the HTTP request never reaches the agent.
 * `signal` aborts when the host cancels, the connection closes, or the run times
 * out (`runTimeoutMs`).
 *
 * @param input - The task text the MCP host sent as the tool's `input` argument.
 * @param context - `signal` aborts on cancel, disconnect or timeout.
 * @returns `success: false` is reported to the host as a tool error (`isError: true`).
 *   `structured` is optional; when present it becomes the result's `structuredContent`.
 */
export type AgentExecutor = (
  input: string,
  context: { readonly signal?: AbortSignal },
) => Promise<{ readonly output: string; readonly success: boolean; readonly structured?: AgentRunStructured }>;

/** The agent's self-description, served at the `agent://card` resource. Must be JSON-serializable. */
export type AgentCardData = Readonly<Record<string, unknown>>;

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
   * until the executor settles, even when the caller has disconnected, or until the
   * run times out (`runTimeoutMs`), whichever comes first. A positive integer;
   * defaults to {@link DEFAULT_MAX_CONCURRENT_RUNS}.
   */
  readonly maxConcurrentRuns?: number;
  /**
   * Wall-clock budget for one run, in milliseconds. When it elapses the executor's
   * `signal` aborts, the caller gets the generic "Agent run timed out" tool error,
   * and the run's slot is freed. An executor that ignores `signal` may keep running
   * in the background; the slot is not held for it. A positive integer no larger than
   * {@link MAX_RUN_TIMEOUT_MS}; defaults to {@link DEFAULT_RUN_TIMEOUT_MS}.
   */
  readonly runTimeoutMs?: number;
  /**
   * The agent card served at the `agent://card` resource. Defaults to a card built
   * from `name`, `description`, `version`, the tool name and the limits. A host that
   * already builds an agent card (the A2A card) passes it here so both surfaces agree.
   * Served verbatim as JSON.
   */
  readonly card?: AgentCardData;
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

/** Default for {@link AgentMcpServerOptions.runTimeoutMs}: five minutes. */
export const DEFAULT_RUN_TIMEOUT_MS = 300_000;

/**
 * Largest accepted `runTimeoutMs`. `setTimeout` treats larger delays as "fire now",
 * so a bigger value would time every run out immediately.
 */
export const MAX_RUN_TIMEOUT_MS = 2_147_483_647;

/** URI of the agent card resource (`resources/read`). */
export const AGENT_CARD_URI = "agent://card";

/** Tool error text for an executor throw. The detail goes to `onError`, never to the caller. */
export const RUN_FAILED_MESSAGE = "Agent run failed";

/** Tool error text when a run exceeds `runTimeoutMs`. The detail goes to `onError`. */
export const RUN_TIMED_OUT_MESSAGE = "Agent run timed out";

/** Tool error text when every run slot is taken. */
export const BUSY_MESSAGE = "Server busy: too many agent runs in progress. Retry later.";

/** Minimum `input` length, in characters after trimming. Shown to the host in the tool description. */
const INPUT_MIN_LENGTH = 1;

/** The run-limit sentence appended to the tool description, so a host model reads the limits at tool-list time. */
export function limitsSentence(maxConcurrentRuns: number, runTimeoutMs: number): string {
  return (
    `Limits: input must be at least ${INPUT_MIN_LENGTH} non-blank character; ` +
    `at most ${maxConcurrentRuns} runs at once (a call past that gets a busy error); ` +
    `each run times out after ${runTimeoutMs} ms.`
  );
}

/** Throws {@link McpServerConfigError} unless `ms` is a positive integer no larger than {@link MAX_RUN_TIMEOUT_MS}. */
export function checkRunTimeoutMs(ms: number): number {
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_RUN_TIMEOUT_MS) {
    throw new McpServerConfigError(
      `runTimeoutMs must be a positive integer no larger than ${MAX_RUN_TIMEOUT_MS}, got ${String(ms)}`,
    );
  }
  return ms;
}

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

/** Advertised `outputSchema`. `answer` is present on every successful run; the other fields only when the run reported them. */
const OUTPUT_SCHEMA: NonNullable<Tool["outputSchema"]> = {
  type: "object",
  properties: {
    answer: { type: "string", description: "The answer in plain language." },
    sources: { type: "array", items: { type: "string" }, description: "Sources the answer relies on, when reported." },
    tool_calls: { type: "array", items: { type: "string" }, description: "Names of the tools the run called, in order." },
    unknowns: { type: "array", items: { type: "string" }, description: "What the run could not establish." },
  },
  required: ["answer"],
};

/** `structuredContent` for a successful run. Optional fields are copied only when the executor set them. */
function structuredOf(result: { readonly output: string; readonly structured?: AgentRunStructured }): Record<string, unknown> {
  const s = result.structured;
  return {
    answer: s?.answer ?? result.output,
    ...(s?.sources === undefined ? {} : { sources: [...s.sources] }),
    ...(s?.tool_calls === undefined ? {} : { tool_calls: [...s.tool_calls] }),
    ...(s?.unknowns === undefined ? {} : { unknowns: [...s.unknowns] }),
  };
}

/** The card a server serves when the host supplies none: identity, the tool, and the limits. */
function defaultCard(options: AgentMcpServerOptions, toolName: string, version: string, maxRuns: number, timeoutMs: number): AgentCardData {
  return {
    name: options.name,
    description: options.description,
    version,
    tool: { name: toolName, input: { type: "string", minLength: INPUT_MIN_LENGTH } },
    limits: { maxConcurrentRuns: maxRuns, runTimeoutMs: timeoutMs },
  };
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
 * One tool call's run, bounded by `runTimeoutMs`. The run's `signal` aborts when the
 * caller cancels or disconnects, and again when the budget elapses. The run slot is
 * released when the run settles or the budget elapses, whichever comes first.
 */
async function runWithBudget(args: {
  readonly executor: AgentExecutor;
  readonly input: string;
  readonly caller: AbortSignal;
  readonly runTimeoutMs: number;
  readonly onError: (error: unknown) => void;
  readonly release: () => void;
}): Promise<CallToolResult> {
  const { executor, input, caller, runTimeoutMs, onError, release } = args;
  const report = (error: unknown): void => {
    try {
      onError(error);
    } catch {
      // A throwing reporter must not turn a failed run into a protocol error.
    }
  };
  const controller = new AbortController();
  const abortRun = (): void => controller.abort();
  if (caller.aborted) controller.abort();
  else caller.addEventListener("abort", abortRun, { once: true });

  // The async wrapper turns a synchronous throw from the executor into a rejection too.
  const run = (async (): Promise<CallToolResult> => {
    try {
      const result = await executor(input, { signal: controller.signal });
      return result.success
        ? { content: [{ type: "text", text: result.output }], structuredContent: structuredOf(result) }
        : textResult(result.output, true);
    } catch (error) {
      report(error);
      return textResult(RUN_FAILED_MESSAGE, true);
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<CallToolResult>((resolve) => {
    timer = setTimeout(() => {
      report(new McpRunTimeoutError(runTimeoutMs));
      controller.abort();
      resolve(textResult(RUN_TIMED_OUT_MESSAGE, true));
    }, runTimeoutMs);
  });
  try {
    return await Promise.race([run, budget]);
  } finally {
    clearTimeout(timer);
    caller.removeEventListener("abort", abortRun);
    release();
  }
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
 * - A run past `runTimeoutMs` aborts its `signal` and gets the "Agent run timed out"
 *   tool error; its slot is freed.
 * - `success: true` also carries `structuredContent` (`{ answer, sources?, tool_calls?,
 *   unknowns? }`, matching the advertised `outputSchema`). The text `output` is unchanged.
 * - The server exposes an `agent://card` resource (`resources/read`): the `card` option
 *   when given, else name, description, version, tool and limits.
 * - Missing, empty or non-string `input`, or an unknown tool or resource name, is an MCP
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
  const version = options.version ?? PACKAGE_VERSION;
  const runTimeoutMs = checkRunTimeoutMs(options.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
  const maxRuns = options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
  const card = options.card ?? defaultCard(options, toolName, version, maxRuns, runTimeoutMs);
  const tool: Tool = {
    name: toolName,
    title: options.name,
    description: `${options.description}\n\n${limitsSentence(maxRuns, runTimeoutMs)}`,
    inputSchema: {
      type: "object",
      properties: {
        input: {
          type: "string",
          minLength: INPUT_MIN_LENGTH,
          description: "The task or question for the agent, in plain language.",
        },
      },
      required: ["input"],
    },
    outputSchema: OUTPUT_SCHEMA,
  };
  const cardResource: Resource = {
    uri: AGENT_CARD_URI,
    name: "agent-card",
    title: `${options.name} agent card`,
    description: "What this agent does, its tool and its run limits.",
    mimeType: "application/json",
  };

  const server = new Server(
    { name: options.name, version },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [tool] }));
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [cardResource] }));
  server.setRequestHandler(ReadResourceRequestSchema, (request) => {
    // The requested URI is caller input: never echo it back.
    if (request.params.uri !== AGENT_CARD_URI) throw new McpError(ErrorCode.InvalidParams, "Unknown resource");
    return { contents: [{ uri: AGENT_CARD_URI, mimeType: "application/json", text: JSON.stringify(card) }] };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    // The requested name is caller input: never echo it back.
    if (request.params.name !== toolName) throw new McpError(ErrorCode.InvalidParams, "Unknown tool");
    const input = inputOf(request.params.arguments);
    const release = slots.tryAcquire();
    if (release === undefined) return textResult(BUSY_MESSAGE, true);
    return runWithBudget({ executor, input, caller: extra.signal, runTimeoutMs, onError, release });
  });

  return {
    server,
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
  };
}
