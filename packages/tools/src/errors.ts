import { Data } from "effect";
import { errorMessage } from "@reactive-agents/core";

export class ToolNotFoundError extends Data.TaggedError("ToolNotFoundError")<{
  readonly message: string;
  readonly toolName: string;
  readonly availableTools?: readonly string[];
}> {}

export class ToolExecutionError extends Data.TaggedError(
  "ToolExecutionError",
)<{
  readonly message: string;
  readonly toolName: string;
  readonly input?: unknown;
  readonly cause?: unknown;
}> {}

/**
 * Combinator for building a catch-handler that converts an unknown thrown
 * value into a `ToolExecutionError` with a correctly-formatted message.
 *
 * Guards against the "Error: Error: ENOENT..." double-prefix that results
 * from naively interpolating an `Error` object (`${e}` calls `.toString()`,
 * which already includes the "Error: " prefix) — this extracts `.message`
 * instead, falling back to `String(e)` for non-Error throws.
 *
 * Usage: `catch: toToolError("file-write", "File write failed")`
 */
export const toToolError =
  (toolName: string, label: string) =>
  (e: unknown): ToolExecutionError =>
    new ToolExecutionError({
      message: `${label} failed: ${errorMessage(e)}`,
      toolName,
      cause: e,
    });

/**
 * Raised by `defineTool` when the options object is malformed — e.g. the
 * caller passed intuitive-but-wrong field names (`parameters`/`execute`)
 * instead of the canonical `input`/`handler`. This replaces the raw
 * `TypeError: undefined is not an object (evaluating 'schema.ast')` crash
 * with a typed, actionable error that names the correct fields.
 */
export class ToolDefinitionError extends Data.TaggedError(
  "ToolDefinitionError",
)<{
  readonly message: string;
  /** Tool name if it could be read from the options; otherwise "<unknown>". */
  readonly toolName: string;
  /** The option key that was wrong or missing (e.g. "input", "handler"). */
  readonly field: string;
}> {}

export class ToolTimeoutError extends Data.TaggedError("ToolTimeoutError")<{
  readonly message: string;
  readonly toolName: string;
  readonly timeoutMs: number;
}> {}

/**
 * Raised by `defineTool` when a handler's resolved return value fails to
 * decode against the tool's declared `output` schema. Only fires when the
 * tool author opted in via `output: ToolSchema<O>` — tools without one keep
 * today's unvalidated-return behavior.
 */
export class ToolOutputValidationError extends Data.TaggedError(
  "ToolOutputValidationError",
)<{
  readonly message: string;
  readonly toolName: string;
  readonly rawOutput?: unknown;
}> {}

export class ToolValidationError extends Data.TaggedError(
  "ToolValidationError",
)<{
  readonly message: string;
  readonly toolName: string;
  readonly parameter: string;
  readonly expected: string;
  readonly received: string;
}> {}

/**
 * Why an MCP connect failed, when the client can tell. `"auth-required"`: the
 * server wants credentials the client does not have (a 401 challenge, or a
 * non-interactive authorization-code login that needs `mcpLogin` /
 * `rax mcp login`). Hosts show a "Sign in" action for it.
 */
export type MCPConnectionFailureReason = "auth-required";

/**
 * An MCP server could not be connected, listed or disconnected.
 *
 * `status` is the HTTP status the server answered with, when one was seen
 * anywhere in the failure's cause chain. `reason` is set when the failure has
 * a known meaning (see {@link MCPConnectionFailureReason}). Check `reason`
 * instead of parsing `message`; `message` is redacted and may change.
 */
export class MCPConnectionError extends Data.TaggedError(
  "MCPConnectionError",
)<{
  readonly message: string;
  readonly serverName: string;
  readonly transport: string;
  readonly cause?: unknown;
  readonly status?: number;
  readonly reason?: MCPConnectionFailureReason;
}> {}

/**
 * Raised when a `web-search` backend rejects a request with a non-OK HTTP
 * status. The provider chain records `message` as the attempt text and falls
 * through to the next configured backend.
 */
export class WebSearchProviderError extends Data.TaggedError(
  "WebSearchProviderError",
)<{
  readonly message: string;
  /** Provider label as shown in attempt text (e.g. "Keenable"). */
  readonly provider: string;
  /** HTTP status code returned by the provider. */
  readonly status: number;
}> {}

/**
 * Raised when every configured `web-search` backend failed or returned no rows.
 * `message` is model-facing; `cause` carries developer-only setup advice.
 */
export class WebSearchExhaustedError extends Data.TaggedError(
  "WebSearchExhaustedError",
)<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * Structured reason for a {@link ToolAuthorizationError}.
 *
 * - `"approval-denied"`: a `ToolApprovalGate` denied execution (or was absent when required by policy)
 * - `"policy-denied"`: a `ToolPolicyGate` rule denied execution or failed closed
 * - `"budget-exceeded"`: a `ToolPolicyGate` call-count or cost budget was exceeded
 */
export type ToolAuthorizationDenialReason =
  | "approval-denied"
  | "policy-denied"
  | "budget-exceeded";

export class ToolAuthorizationError extends Data.TaggedError(
  "ToolAuthorizationError",
)<{
  readonly message: string;
  readonly toolName: string;
  readonly agentId: string;
  readonly reason?: ToolAuthorizationDenialReason;
}> {}
