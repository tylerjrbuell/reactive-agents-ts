// The low-level `Server` keeps the tool input as plain JSON Schema without coupling
// consumers to a specific Zod version. One string field is easy to validate by hand.
import {
  INVALID_PARAMS,
  ProtocolError,
  Server,
  type CacheHint,
  type CallToolResult,
  type Resource,
  type Tool,
  type Transport,
} from "@modelcontextprotocol/server";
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
  /** Id of the run, so a host can look the run up in traces. */
  readonly runId?: string;
  /** The run's receipt (what ran and how it ended). Any JSON object; passed through unchanged. */
  readonly receipt?: Readonly<Record<string, unknown>>;
  /**
   * Any further JSON-serializable fields to expose. Named fields above win on a key clash,
   * so `extra` can never overwrite `answer`, `runId` or `receipt`.
   */
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** How a successful run's text content block is rendered. See {@link AgentMcpServerOptions.responseFormat}. */
export type McpResponseFormat = "text" | "json";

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
 * @param context - `signal` aborts on cancel, disconnect or timeout. `runId` is present only when the
 *   caller named the run id (the `runId` argument of the tool); use it as the run's id so the caller
 *   can steer that run.
 * @returns `success: false` is reported to the host as a tool error (`isError: true`).
 *   `structured` is optional; when present it becomes the result's `structuredContent`.
 */
export type AgentExecutor = (
  input: string,
  context: { readonly signal?: AbortSignal; readonly runId?: string },
) => Promise<{ readonly output: string; readonly success: boolean; readonly structured?: AgentRunStructured }>;

/** The agent's self-description, served at the `agent://card` resource. Must be JSON-serializable. */
export type AgentCardData = Readonly<Record<string, unknown>>;

/** Cache hints (`ttlMs` / `cacheScope`) for MCP v2 cacheable server operations. */
export type AgentMcpCacheHints = Partial<
  Record<"server/discover" | "tools/list" | "resources/list" | "resources/read", CacheHint>
>;

/** Default MCP v2 cache hints for agent discovery, tool/resource listings, and the agent card. */
export const DEFAULT_CACHE_HINTS: Readonly<
  Record<"server/discover" | "tools/list" | "resources/list" | "resources/read", CacheHint>
> = {
  "server/discover": { ttlMs: 60_000, cacheScope: "private" },
  "tools/list": { ttlMs: 60_000, cacheScope: "private" },
  "resources/list": { ttlMs: 60_000, cacheScope: "private" },
  "resources/read": { ttlMs: 60_000, cacheScope: "private" },
};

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
   * How a successful run's text content block is rendered. `"text"` (default) is the
   * plain answer. `"json"` is the JSON serialization of `structuredContent` (answer,
   * runId, receipt and any other reported fields), so a host that reads only text can
   * pipe it to `jq`. `structuredContent` itself is the same in both modes, and error
   * results stay plain text.
   */
  readonly responseFormat?: McpResponseFormat;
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
  /**
   * Opt-in. When set, the server also lists a `steer_run` tool (`{ runId, text }`) that calls this
   * function and returns its receipt as `structuredContent`. Absent by default: the tool list is
   * then exactly `run_agent`. Steering text becomes a user message the run acts on, so the
   * transport's authentication (bearer or OAuth on HTTP, process trust on stdio) is the only gate;
   * enable it only where every authenticated caller may direct the agent. Steer calls do not take a
   * run slot.
   */
  readonly steer?: AgentSteerFn;
  /**
   * Optional MCP v2 cache hints (`ttlMs` / `cacheScope`) for `server/discover`, `tools/list`,
   * `resources/list`, and `resources/read`. Merged over {@link DEFAULT_CACHE_HINTS}.
   */
  readonly cacheHints?: AgentMcpCacheHints;
}

/**
 * What a steer attempt reports back. Mirrors the runtime's steering receipt: `accepted: true` with
 * the queued message `id`, or `accepted: false` with a `reason` (the runtime names them, for example
 * `queue-full`, `too-long`, `empty`, `no-live-run`). This package passes the reason through; it does
 * not own the list.
 */
export interface SteerReceipt {
  readonly accepted: boolean;
  readonly id?: string;
  readonly reason?: string;
}

/**
 * Queues a steering message (user input the live run applies at its next iteration boundary) onto
 * the run with the given id. The runtime enforces the text length cap and the queue bound and says so
 * in the receipt. A throw is reported to `onError`; the caller sees the generic {@link STEER_FAILED_MESSAGE}.
 */
export type AgentSteerFn = (runId: string, text: string) => Promise<SteerReceipt>;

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

/** Name of the optional steering tool. See {@link AgentMcpServerOptions.steer}. */
export const STEER_TOOL_NAME = "steer_run";

/**
 * Longest `steer_run` text the server accepts. Equals the runtime steering queue's
 * `MAX_STEERING_CHARS`. This package never imports the runtime, so the number is stated once
 * here. Keep the two in step.
 */
export const MAX_STEER_TEXT_CHARS = 4_000;

/** Tool error text when the steer function throws. The detail goes to `onError`. */
export const STEER_FAILED_MESSAGE = "Steering failed";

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

/** Throws {@link McpServerConfigError} unless `format` is `"text"` or `"json"`; returns it. */
export function checkResponseFormat(format: string): McpResponseFormat {
  if (format !== "text" && format !== "json") {
    throw new McpServerConfigError(`responseFormat must be "text" or "json", got ${JSON.stringify(format)}`);
  }
  return format;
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

/**
 * Advertised `outputSchema`. `answer` is present on every successful run; the other fields only
 * when the run reported them. Extra fields are allowed (`additionalProperties`).
 */
const OUTPUT_SCHEMA: NonNullable<Tool["outputSchema"]> = {
  type: "object",
  additionalProperties: true,
  properties: {
    answer: { type: "string", description: "The answer in plain language." },
    runId: { type: "string", description: "Id of the run, when reported." },
    receipt: { type: "object", additionalProperties: true, description: "The run's receipt, when reported." },
    sources: { type: "array", items: { type: "string" }, description: "Sources the answer relies on, when reported." },
    tool_calls: { type: "array", items: { type: "string" }, description: "Names of the tools the run called, in order." },
    unknowns: { type: "array", items: { type: "string" }, description: "What the run could not establish." },
  },
  required: ["answer"],
};

/** Heavy result fields a caller may request per call through the `include` argument. */
export const INCLUDE_FIELDS = ["receipt", "tool_calls", "sources", "unknowns", "extra"] as const;

/** One value of the `include` argument. */
export type IncludeField = (typeof INCLUDE_FIELDS)[number];

/** Per-call options parsed from the tool arguments. */
interface CallOptions {
  readonly include: ReadonlySet<IncludeField>;
  readonly format: McpResponseFormat;
  /** Caller-chosen run id, when given. */
  readonly runId?: string;
}

/** A caller-chosen run id: 1-128 characters of letters, digits and `_ . : -`. */
const RUN_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Keys `structuredOf` sets itself. `extra` can never supply them, so a typed field is never unrequested or mistyped. */
const RESERVED_STRUCTURED_KEYS: ReadonlySet<string> = new Set(["answer", "runId", "receipt", "sources", "tool_calls", "unknowns"]);

/** `extra` without the reserved keys. */
function unreservedExtra(extra: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(extra ?? {}).filter(([key]) => !RESERVED_STRUCTURED_KEYS.has(key)));
}

/**
 * `structuredContent` for a successful run: `answer` and `runId` (when reported) always; every
 * other field only when the caller named it in `include`. Unreported fields are never invented.
 * `extra` never carries a reserved key.
 */
function structuredOf(
  result: { readonly output: string; readonly structured?: AgentRunStructured },
  include: ReadonlySet<IncludeField>,
  requestedRunId?: string,
): Record<string, unknown> {
  const s = result.structured;
  const runId = s?.runId ?? requestedRunId;
  return {
    ...(include.has("extra") ? unreservedExtra(s?.extra) : undefined),
    answer: s?.answer ?? result.output,
    ...(runId === undefined ? {} : { runId }),
    ...(!include.has("receipt") || s?.receipt === undefined ? {} : { receipt: s.receipt }),
    ...(!include.has("sources") || s?.sources === undefined ? {} : { sources: [...s.sources] }),
    ...(!include.has("tool_calls") || s?.tool_calls === undefined ? {} : { tool_calls: [...s.tool_calls] }),
    ...(!include.has("unknowns") || s?.unknowns === undefined ? {} : { unknowns: [...s.unknowns] }),
  };
}

const invalidArguments = (what: string): ProtocolError => new ProtocolError(INVALID_PARAMS, `Invalid arguments: ${what}`);

/**
 * The optional `include` and `format` arguments. A bad value is an `InvalidParams` protocol
 * error that never echoes the value back. Absent means: no extra fields, the server's format.
 */
function callOptionsOf(args: Record<string, unknown> | undefined, serverFormat: McpResponseFormat): CallOptions {
  const rawInclude = args?.["include"];
  const include = new Set<IncludeField>();
  if (rawInclude !== undefined) {
    if (!Array.isArray(rawInclude)) throw invalidArguments("`include` must be an array");
    for (const item of rawInclude) {
      const field = INCLUDE_FIELDS.find((f) => f === item);
      if (field === undefined) throw invalidArguments("`include` has an unsupported entry");
      include.add(field);
    }
  }
  const rawFormat = args?.["format"];
  if (rawFormat !== undefined && rawFormat !== "text" && rawFormat !== "json") {
    throw invalidArguments("`format` must be \"text\" or \"json\"");
  }
  const rawRunId = args?.["runId"];
  if (rawRunId !== undefined && (typeof rawRunId !== "string" || !RUN_ID_PATTERN.test(rawRunId))) {
    throw invalidArguments("`runId` must be 1-128 characters of letters, digits, `_`, `.`, `:` or `-`");
  }
  return { include, format: rawFormat ?? serverFormat, ...(rawRunId === undefined ? {} : { runId: rawRunId }) };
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
    throw new ProtocolError(INVALID_PARAMS, "Invalid arguments: `input` must be a non-empty string");
  }
  return input;
}

const STEER_OUTPUT_SCHEMA: NonNullable<Tool["outputSchema"]> = {
  type: "object",
  additionalProperties: false,
  properties: {
    accepted: { type: "boolean", description: "True when the message was queued for the run." },
    id: { type: "string", description: "Id of the queued steering message, when accepted." },
    reason: { type: "string", description: "Why the message was not queued, when rejected." },
  },
  required: ["accepted"],
};

/** `runId` and `text` when both are non-blank strings; otherwise an `InvalidParams` error that never echoes values. */
function steerArgsOf(args: Record<string, unknown> | undefined): { runId: string; text: string } {
  const runId = args?.["runId"];
  const text = args?.["text"];
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw invalidArguments("`runId` must be 1-128 characters of letters, digits, `_`, `.`, `:` or `-`");
  }
  if (typeof text !== "string" || text.trim() === "") throw invalidArguments("`text` must be a non-empty string");
  if (text.length > MAX_STEER_TEXT_CHARS) throw invalidArguments(`\`text\` must be at most ${MAX_STEER_TEXT_CHARS} characters`);
  return { runId, text };
}

/** The receipt reduced to its three known fields, so a steer function cannot leak extra data to the caller. */
function steerStructuredOf(receipt: SteerReceipt): Record<string, unknown> {
  return {
    accepted: receipt.accepted === true,
    ...(typeof receipt.id === "string" ? { id: receipt.id } : {}),
    ...(typeof receipt.reason === "string" ? { reason: receipt.reason } : {}),
  };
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
  readonly options: CallOptions;
  readonly onError: (error: unknown) => void;
  readonly release: () => void;
}): Promise<CallToolResult> {
  const { executor, input, caller, runTimeoutMs, options, onError, release } = args;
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
      const result = await executor(input, {
        signal: controller.signal,
        ...(options.runId === undefined ? {} : { runId: options.runId }),
      });
      if (!result.success) return textResult(result.output, true);
      const structuredContent = structuredOf(result, options.include, options.runId);
      const text = options.format === "json" ? JSON.stringify(structuredContent) : result.output;
      return { content: [{ type: "text", text }], structuredContent };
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
 * - `success: true` also carries `structuredContent`: `{ answer, runId? }` by default. The caller
 *   adds `receipt`, `tool_calls`, `sources`, `unknowns` or `extra` fields by naming them in the
 *   `include` argument (matching the advertised `outputSchema`). The text is the plain `output`,
 *   or the JSON of `structuredContent` when the call's `format` argument (default: the
 *   `responseFormat` option) is `"json"`. A bad `include` or `format` is an `InvalidParams` error.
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
  const responseFormat = checkResponseFormat(options.responseFormat ?? "text");
  const maxRuns = options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
  const card = options.card ?? defaultCard(options, toolName, version, maxRuns, runTimeoutMs);
  const tool: Tool = {
    name: toolName,
    title: options.name,
    description:
      `${options.description}\n\n${limitsSentence(maxRuns, runTimeoutMs)}\n\n` +
      `Returns answer and runId; ask for more with include (${INCLUDE_FIELDS.join(", ")}) and set format to json for a JSON text block.`,
    inputSchema: {
      type: "object",
      properties: {
        input: {
          type: "string",
          minLength: INPUT_MIN_LENGTH,
          description: "The task or question for the agent, in plain language.",
        },
        include: {
          type: "array",
          items: { type: "string", enum: [...INCLUDE_FIELDS] },
          description: "Extra result fields to return; default none (answer and runId only).",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description: "Text block as plain answer or as the result JSON.",
        },
        runId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9_.:-]+$",
          description: "Optional id to give this run, so steer_run can target it while it runs.",
        },
      },
      required: ["input"],
    },
    outputSchema: OUTPUT_SCHEMA,
  };
  const { steer } = options;
  if (steer !== undefined && toolName === STEER_TOOL_NAME) {
    throw new McpServerConfigError(`toolName must not be "${STEER_TOOL_NAME}" when steer is set`);
  }
  const steerTool: Tool = {
    name: STEER_TOOL_NAME,
    title: `${options.name} steer`,
    description:
      "Send a steering message to a run that is still in progress. The agent reads it as a user message " +
      "at its next iteration boundary. runId is the id of the live run. Returns accepted, plus the queued " +
      "message id, or a reason when the message was not queued.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$", description: "Id of the live run to steer." },
        text: { type: "string", minLength: 1, maxLength: MAX_STEER_TEXT_CHARS, description: "The steering message, in plain language." },
      },
      required: ["runId", "text"],
    },
    outputSchema: STEER_OUTPUT_SCHEMA,
  };
  const tools: Tool[] = steer === undefined ? [tool] : [tool, steerTool];
  const cardResource: Resource = {
    uri: AGENT_CARD_URI,
    name: "agent-card",
    title: `${options.name} agent card`,
    description: "What this agent does, its tool and its run limits.",
    mimeType: "application/json",
  };

  const cacheHints = { ...DEFAULT_CACHE_HINTS, ...options.cacheHints };
  const server = new Server(
    { name: options.name, version },
    { capabilities: { tools: {}, resources: {} }, cacheHints },
  );

  server.setRequestHandler("tools/list", () => ({ tools }));
  server.setRequestHandler("resources/list", () => ({ resources: [cardResource] }));
  server.setRequestHandler("resources/read", (request) => {
    // The requested URI is caller input: never echo it back.
    if (request.params.uri !== AGENT_CARD_URI) throw new ProtocolError(INVALID_PARAMS, "Unknown resource");
    return { contents: [{ uri: AGENT_CARD_URI, mimeType: "application/json", text: JSON.stringify(card) }] };
  });
  server.setRequestHandler("tools/call", async (request, ctx): Promise<CallToolResult> => {
    if (steer !== undefined && request.params.name === STEER_TOOL_NAME) {
      const { runId, text } = steerArgsOf(request.params.arguments);
      try {
        const structuredContent = steerStructuredOf(await steer(runId, text));
        return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
      } catch (error) {
        try {
          onError(error);
        } catch {
          // A throwing reporter must not turn a failed steer into a protocol error.
        }
        return textResult(STEER_FAILED_MESSAGE, true);
      }
    }
    // The requested name is caller input: never echo it back.
    if (request.params.name !== toolName) throw new ProtocolError(INVALID_PARAMS, "Unknown tool");
    const input = inputOf(request.params.arguments);
    const callOptions = callOptionsOf(request.params.arguments, responseFormat);
    const release = slots.tryAcquire();
    if (release === undefined) return textResult(BUSY_MESSAGE, true);
    return runWithBudget({ executor, input, caller: ctx.mcpReq.signal, runTimeoutMs, options: callOptions, onError, release });
  });

  return {
    server,
    connect: (transport) => server.connect(transport),
    close: () => server.close(),
  };
}
