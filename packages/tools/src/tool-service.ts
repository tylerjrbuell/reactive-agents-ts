import { Cause, Effect, Context, Layer, Option } from "effect";

import type {
  ToolInput,
  ToolOutput,
  ToolDefinition,
  MCPServer,
  FunctionCallingTool,
} from "./types.js";
import {
  ToolNotFoundError,
  ToolExecutionError,
  ToolTimeoutError,
  ToolValidationError,
  ToolAuthorizationError,
  MCPConnectionError,
} from "./errors.js";
import { makeToolRegistry } from "./registry/tool-registry.js";
import { makeMCPClient } from "./mcp/mcp-client.js";
import { makeSandbox } from "./execution/sandbox.js";
import { normalizeToolArguments, validateToolInput } from "./validation/input-validator.js";
import { EventBus, errorMessage } from "@reactive-agents/core";
import { builtinTools } from "./skills/builtin.js";
import { ToolResultCache, invalidatesCachedResults, isResultCacheable } from "./caching/tool-result-cache.js";
import {
  ToolApprovalGate,
  consumePreApprovedToolCall,
  definitionRequiresApproval,
  evaluateToolApprovalGate,
  withPreApprovedToolCall,
} from "./governance/tool-approval-gate.js";
import {
  ToolPolicyGate,
  evaluateToolPolicyGate,
  inspectToolPolicyGate,
} from "./governance/tool-policy-gate.js";
import { annotateToolNameCorrection, resolveToolName } from "./registry/resolve-tool-name.js";
import { failureKindOf } from "./tool-failure.js";
import { currentFileRoot } from "./skills/file-root.js";
import { classifyMCPToolMutation, mcpToolAnnotationsHash, mcpToolDefinitionsHash } from "./mcp/read-only-classification.js";
import { resolveToolEffect, type ToolEffect } from "./read-only.js";
import { jsonSchemaToTypeString } from "./mcp/output-schema-type.js";
import { mcpInputSchemaToParameters } from "./mcp/input-schema-parameters.js";
import {
  makeLazyMCPHydrator,
  splitMCPToolName,
  type MCPServerConnectConfig,
} from "./mcp/lazy-hydration.js";

// ─── Service Tag ───

/**
 * Tool service for managing and executing tools, MCP servers, and tool discovery.
 *
 * Provides a unified interface for:
 * - Registering and executing tools (built-in, custom, MCP)
 * - MCP server lifecycle (connect, disconnect, list)
 * - Tool discovery and filtering (by category, source, risk level)
 * - Format conversion for function calling (Anthropic/OpenAI format)
 * - Input validation and execution with timeout/sandbox protection
 *
 * @remarks
 * Built-in tools (file-write, file-read, web-search, http-get, code-execute, scratchpad-write, scratchpad-read)
 * are automatically registered on service startup. MCP tools are dynamically registered
 * when an MCP server connects. All tool executions are wrapped in sandboxes with timeout protection.
 *
 * @see {@link ToolDefinition} for tool metadata
 * @see {@link ToolInput} for execution parameters
 * @see {@link ToolOutput} for execution results
 */
export class ToolService extends Context.Tag("ToolService")<
  ToolService,
  {
    /**
     * Execute a tool with input validation, sandbox protection, and timeout.
     *
     * Steps:
     * 1. Look up tool in registry by name
     * 2. Validate input arguments against tool's parameter schema
     * 3. Execute handler in sandbox with configured timeout
     * 4. Derive `success` from the completed handler result (see failure
     *    contract below), cache it, publish `ToolCallCompleted`, return it
     *
     * Handler failure contract: a completed handler result that is a plain
     * object with `success === false` yields a FAILED ToolOutput and
     * `tools.executed` with `success: false` — a failed observation, not a
     * defect. The refusal payload still rides in `result` verbatim.
     *
     * @param input - Tool execution request (toolName, arguments, agentId, sessionId)
     * @returns ToolOutput with result, success flag, and executionTimeMs
     *
     * @throws {@link ToolNotFoundError} if tool name not registered
     * @throws {@link ToolValidationError} if arguments don't match schema
     * @throws {@link ToolExecutionError} if handler throws or sandbox detects security violation
     * @throws {@link ToolTimeoutError} if execution exceeds tool's `timeoutMs`
     * @throws {@link ToolAuthorizationError} if execution not approved (requiresApproval: true)
     *
     * @example
     * ```typescript
     * const result = yield* toolService.execute({
     *   toolName: "file-write",
     *   arguments: { path: "./output.txt", content: "Hello" },
     *   agentId: "my-agent",
     *   sessionId: "session-123",
     * });
     * // `path` is the RESOLVED absolute path under the active file root
     * console.log(result.result); // { written: true, path: "/abs/root/output.txt" }
     * ```
     */
    readonly execute: (
      input: ToolInput,
    ) => Effect.Effect<
      ToolOutput,
      | ToolNotFoundError
      | ToolExecutionError
      | ToolTimeoutError
      | ToolValidationError
      | ToolAuthorizationError
    >;

    /**
     * Register a custom tool in the registry.
     *
     * @param definition - Tool metadata (name, description, parameters, riskLevel, timeout, etc.)
     * @param handler - Effect-returning async function that receives validated arguments and returns the tool result.
     *   The arguments object is keyed by parameter name, matching the `parameters` array in `definition`.
     *   Return any serializable value; it becomes `ToolOutput.result`. Throw or return `ToolExecutionError` on failure.
     * @returns Effect that completes when registration is successful
     *
     * @remarks
     * Registration is idempotent — registering a tool with the same name overwrites the previous one.
     * Built-in tools are auto-registered; use this to add custom tools or override existing ones.
     *
     * @example
     * ```typescript
     * yield* toolService.register(
     *   {
     *     name: "my-db-query",
     *     description: "Execute a database query",
     *     parameters: [
     *       { name: "query", type: "string", description: "SQL query", required: true },
     *     ],
     *     riskLevel: "high",
     *     timeoutMs: 10_000,
     *     requiresApproval: true,
     *     source: "custom",
     *   },
     *   (args) => Effect.promise(async () => {
     *     // Execute database query
     *     return await db.query(args.query);
     *   }),
     * );
     * ```
     */
    readonly register: (
      definition: ToolDefinition,
      handler: (
        args: Record<string, unknown>,
      ) => Effect.Effect<unknown, ToolExecutionError>,
    ) => Effect.Effect<void, never>;

    /**
     * Connect to an MCP (Model Context Protocol) server.
     *
     * Establishes connection, discovers tools from the server, and automatically
     * registers them in the tool registry with MCP metadata. Publishes
     * `ToolMCPConnected` event to EventBus.
     *
     * @param config - MCP server configuration (name, transport, endpoint, command, args)
     * @returns MCPServer object with connection status and available tools
     *
     * @throws {@link MCPConnectionError} if connection fails, server unreachable, or discovery fails
     *
     * @remarks
     * Tool names are prefixed with `{serverName}/` to avoid conflicts.
     * MCP tools inherit risk level "medium" and timeout 30s unless overridden in server config.
     *
     * @example
     * ```typescript
     * const server = yield* toolService.connectMCPServer({
     *   name: "filesystem",
     *   transport: "stdio",
     *   command: "node",
     *   args: ["./mcp-filesystem-server.js"],
     * });
     * // Tools now available: "filesystem/read-file", "filesystem/write-file", etc.
     * ```
     */
    readonly connectMCPServer: (
      config: Omit<
        Pick<
          MCPServer,
          | "name"
          | "transport"
          | "endpoint"
          | "command"
          | "args"
          | "cwd"
          | "env"
          | "headers"
          | "auth"
          | "tokenStore"
          | "defaultRiskLevel"
          | "readOnly"
          | "trustAnnotations"
          | "trustMode"
          | "userInstalled"
        >,
        "transport"
      > & {
        /** Optional: inferred from `command` (stdio) or `endpoint` (sse / streamable-http). */
        readonly transport?: MCPServer["transport"];
      },
    ) => Effect.Effect<MCPServer, MCPConnectionError>;

    /**
     * Disconnect from an MCP server.
     *
     * Closes the connection and unregisters all tools from that server.
     * Publishes `ToolMCPDisconnected` event to EventBus.
     *
     * @param serverName - Name of the MCP server to disconnect
     * @returns Effect that completes when disconnection is successful
     *
     * @throws {@link MCPConnectionError} if disconnection fails
     *
     * @example
     * ```typescript
     * yield* toolService.disconnectMCPServer("filesystem");
     * ```
     */
    readonly disconnectMCPServer: (
      serverName: string,
    ) => Effect.Effect<void, MCPConnectionError>;

    /**
     * List all available tools, optionally filtered by category, source, or risk level.
     *
     * @param filter - Optional filter object. All fields are optional; omit to return all tools.
     * @param filter.category - Filter by functional category: `"search"` | `"file"` | `"code"` | `"http"` | `"data"` | `"custom"`. @default undefined (no filter)
     * @param filter.source - Filter by tool origin: `"builtin"` | `"mcp"` | `"function"` | `"plugin"`. @default undefined (no filter)
     * @param filter.riskLevel - Filter by risk: `"low"` | `"medium"` | `"high"` | `"critical"`. @default undefined (no filter)
     * @returns Array of ToolDefinition objects matching the filter
     *
     * @remarks
     * - `category`: "search" | "file" | "code" | "http" | "data" | "custom"
     * - `source`: "builtin" | "mcp" | "function" | "plugin"
     * - `riskLevel`: "low" | "medium" | "high" | "critical"
     *
     * @example
     * ```typescript
     * const searchTools = yield* toolService.listTools({ category: "search" });
     * const mcpTools = yield* toolService.listTools({ source: "mcp" });
     * const highRiskTools = yield* toolService.listTools({ riskLevel: "high" });
     * ```
     */
    readonly listTools: (filter?: {
      category?: string;
      source?: string;
      riskLevel?: string;
    }) => Effect.Effect<readonly ToolDefinition[], never>;

    /**
     * Get a specific tool definition by name.
     *
     * @param name - Exact tool name (including MCP prefix if applicable)
     * @returns ToolDefinition with full metadata
     *
     * @throws {@link ToolNotFoundError} if tool name is not registered
     *
     * @example
     * ```typescript
     * const fileTool = yield* toolService.getTool("file-write");
     * console.log(fileTool.parameters);
     * ```
     */
    readonly getTool: (
      name: string,
    ) => Effect.Effect<ToolDefinition, ToolNotFoundError>;

    /**
     * Convert all tools to function calling format (Anthropic/OpenAI compatible).
     *
     * Returns tool definitions in the standardized format used by Claude and ChatGPT.
     * This is used internally by reasoning strategies to inject tool schemas
     * into LLM prompts.
     *
     * @returns Array of FunctionCallingTool objects with name, description, input_schema
     *
     * @remarks
     * Each tool's `parameters` array is converted to a JSON Schema `input_schema` object.
     * Parameter `type` fields map to JSON Schema types; `required` array includes all required params.
     *
     * @example
     * ```typescript
     * const functions = yield* toolService.toFunctionCallingFormat();
     * // Each element: { name, description, input_schema: { type, properties, required } }
     * ```
     */
    readonly toFunctionCallingFormat: () => Effect.Effect<
      readonly FunctionCallingTool[],
      never
    >;

    /**
     * List all connected MCP servers.
     *
     * @returns Array of MCPServer objects with connection status and tool lists
     *
     * @example
     * ```typescript
     * const servers = yield* toolService.listMCPServers();
     * servers.forEach(s => console.log(`${s.name}: ${s.status}`));
     * ```
     */
    readonly listMCPServers: () => Effect.Effect<readonly MCPServer[], never>;

    /**
     * Remove a previously registered custom tool from the registry.
     *
     * Built-in tools (source: "builtin") are protected and cannot be removed.
     * Attempting to unregister an unknown tool name is a no-op (no error thrown).
     *
     * @param name - Exact tool name to remove
     * @returns Effect that completes when unregistration is done
     *
     * @example
     * ```typescript
     * yield* toolService.unregisterTool("my-db-query");
     * ```
     */
    readonly unregisterTool: (name: string) => Effect.Effect<void, never>;

    /**
     * Register an MCP server for cold auto-hydration without connecting it.
     *
     * A later `execute` of `<server>/<tool>` that finds no registered tool
     * connects this server in one hop (concurrent calls share one connect),
     * then runs the tool through the normal policy and approval gates. The
     * registration is the allowlist: only registered servers are ever
     * auto-connected. Explicit `connectMCPServer` behavior is unchanged.
     *
     * Optional so other `ToolService` implementers (mocks, replay) need not
     * provide it.
     *
     * @param config - Connection config used when the server is first needed
     */
    readonly registerLazyMCPServer?: (
      config: MCPServerConnectConfig,
    ) => Effect.Effect<void, never>;

    /**
     * List the names of all MCP servers registered for cold auto-hydration.
     *
     * Used by the reasoning kernel's `availableToolGuard` so a direct
     * `<server>/<tool>` call reaches `ToolService.execute`'s one-hop
     * cold-hydration path instead of being rejected as an unknown tool.
     *
     * Optional so other `ToolService` implementers (mocks, replay) need not
     * provide it.
     */
    readonly listLazyMCPServers?: () => Effect.Effect<readonly string[], never>;
  }
>() {}

// ─── Live Implementation ───

/**
 * Detect an IN-PAYLOAD handler failure: a COMPLETED result that is a plain
 * object with `success === false` (e.g. shell-execute's
 * `{ executed: false, success: false, error }` denial). `execute` surfaces
 * these as failed ToolOutputs — like kernel-internal tool-policy/approval-deny
 * blocks — instead of the previously hardcoded success:true; the refusal
 * payload still rides in `result` verbatim.
 */
function handlerReportsFailure(result: unknown): boolean {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return false;
  }
  return (result as Record<string, unknown>).success === false;
}

/** `{ failureKind }` from a failed payload (see tool-failure.ts), else `{}`. */
function failureKindField(success: boolean, result: unknown): Pick<ToolOutput, "failureKind"> {
  const kind = success ? undefined : failureKindOf(result);
  return kind === undefined ? {} : { failureKind: kind };
}

/**
 * Live Effect-TS Layer providing the full ToolService implementation.
 *
 * On startup this layer:
 * 1. Constructs the tool registry, MCP client, and sandbox
 * 2. Subscribes to the EventBus for tool lifecycle events
 * 3. Auto-registers all 7 built-in tools:
 *    `file-write`, `file-read`, `web-search`, `http-get`,
 *    `code-execute`, `scratchpad-write`, `scratchpad-read`
 *
 * All `execute()` calls flow through input validation, sandbox execution,
 * and EventBus event publishing. MCP tool names are prefixed with `"{serverName}/"`.
 *
 * @example
 * ```typescript
 * const runtime = createRuntime({
 *   agentId: "my-agent",
 *   enableTools: true, // wires ToolServiceLive automatically
 * });
 * ```
 *
 * @see {@link ToolService} for the service interface
 */
export const ToolServiceLive = Layer.effect(
  ToolService,
  Effect.gen(function* () {
    const eventBus = yield* EventBus;
    const registry = yield* makeToolRegistry;
    const mcpClient = yield* makeMCPClient;
    const sandbox = makeSandbox();
    const lazyMCP = yield* makeLazyMCPHydrator;

    /**
     * Cold-call recovery for a `ToolNotFoundError`: when the name is
     * `<server>/<tool>` for a registered, not-yet-connected lazy server, run a
     * budget-neutral policy pre-check (so deny rules stop before any connect),
     * connect once, then re-look the tool up. Only the requested name or its
     * separator / case variant is accepted. The normal policy and approval
     * gates still run afterwards on the hydrated tool.
     */
    const hydrateColdTool = (
      input: ToolInput,
      notFound: ToolNotFoundError,
    ) =>
      Effect.gen(function* () {
        const parts = splitMCPToolName(input.toolName);
        if (parts === undefined) return yield* Effect.fail(notFound);
        const config = yield* lazyMCP.get(parts.server);
        if (config === undefined) return yield* Effect.fail(notFound);

        const missingAfterHydration = new ToolNotFoundError({
          message: `Tool "${parts.tool}" not found on MCP server "${parts.server}" (${input.toolName}).`,
          toolName: input.toolName,
        });
        const connected = yield* mcpClient.listServers();
        if (connected.some((s) => s.name === parts.server)) {
          return yield* Effect.fail(missingAfterHydration);
        }

        const policyGateOpt = yield* Effect.serviceOption(ToolPolicyGate);
        if (Option.isSome(policyGateOpt)) {
          const gate = policyGateOpt.value;
          const preRequest = {
            toolName: input.toolName,
            riskLevel: config.defaultRiskLevel ?? "medium",
            requiresApproval: false,
            arguments:
              typeof input.arguments === "object" &&
              input.arguments !== null &&
              !Array.isArray(input.arguments)
                ? (input.arguments as Record<string, unknown>)
                : {},
            agentId: input.agentId,
            sessionId: input.sessionId,
          };
          const inspected = yield* inspectToolPolicyGate(gate, preRequest);
          // No `inspect`: a real evaluation reserves budget, so release it again.
          const decision =
            inspected ??
            (yield* evaluateToolPolicyGate(gate, preRequest).pipe(
              Effect.tap((d) =>
                d.decision === "deny" || gate.rollback === undefined
                  ? Effect.void
                  : Effect.suspend(() => gate.rollback!(preRequest)).pipe(
                      Effect.catchAllCause((cause) =>
                        Cause.isInterruptedOnly(cause) ? Effect.failCause(cause) : Effect.void,
                      ),
                    ),
              ),
            ));
          if (decision.decision === "deny") {
            const denialKind = decision.kind ?? "policy-denied";
            return yield* Effect.fail(
              new ToolAuthorizationError({
                message:
                  decision.reason ??
                  `Tool "${input.toolName}" was denied by tool policy (${denialKind}).`,
                toolName: input.toolName,
                agentId: input.agentId,
                reason: denialKind,
              }),
            );
          }
        }

        yield* lazyMCP
          .hydrate(parts.server, connectMCPServer(config))
          .pipe(
            Effect.mapError(
              (e) =>
                new ToolExecutionError({
                  message: `Failed to connect lazy MCP server "${parts.server}" for ${input.toolName}: ${errorMessage(e)}`,
                  toolName: input.toolName,
                  cause: e,
                }),
            ),
          );
        const tool = yield* registry
          .get(input.toolName)
          .pipe(Effect.mapError(() => missingAfterHydration));
        // registry.get also heals typos. Callers checked the requested name
        // before this server's real names were known, so a typo must not run
        // a tool they never got to check (it may be forbidden).
        return resolveToolName(input.toolName, [tool.definition.name]) === undefined
          ? yield* Effect.fail(missingAfterHydration)
          : tool;
      });

    const execute = (
      input: ToolInput,
    ): Effect.Effect<
      ToolOutput,
      | ToolNotFoundError
      | ToolExecutionError
      | ToolTimeoutError
      | ToolValidationError
      | ToolAuthorizationError
    > =>
      Effect.gen(function* () {
        const startTime = Date.now();

        // Step 1: Look up tool. registry.get heals a near-miss name (separator
        // or case variant such as `umami_get_website_stats`, or a small typo)
        // to the registered tool; everything below uses the name that RAN and
        // the result says so (registry/resolve-tool-name.ts), so the model
        // learns the real name instead of being healed silently.
        const tool = yield* registry
          .get(input.toolName)
          .pipe(
            Effect.catchTag("ToolNotFoundError", (notFound) =>
              hydrateColdTool(input, notFound),
            ),
          );
        const toolName = tool.definition.name;
        const noteName = (r: unknown): unknown =>
          toolName === input.toolName ? r : annotateToolNameCorrection(r, input.toolName, toolName);
        const nameMetadata = toolName === input.toolName ? {} : { calledAs: input.toolName };

        // Step 2: Normalize, then validate input. Untyped callers (the
        // code-action sandbox, MCP bridges) may send `arguments: undefined`
        // for a zero-argument call; that means `{}`. A non-object is a typed
        // validation error. Everything below (approval, cache, handler) sees
        // the normalized object.
        const args = yield* normalizeToolArguments(tool.definition, input.arguments);
        const validatedArgs = yield* validateToolInput(tool.definition, args);

        // Step 2.3: Policy & budget gate (opt-in — ToolPolicyGate may not be
        // provided). Evaluates per-tool allow/deny/require-approval rules and
        // call/cost budgets before approval or handler execution.
        const policyGateOpt = yield* Effect.serviceOption(ToolPolicyGate);
        const workspaceRoot = yield* currentFileRoot;
        const policyRequest = {
          effect: resolveToolEffect(tool.definition, validatedArgs),
          toolName,
          riskLevel: tool.definition.riskLevel,
          requiresApproval: definitionRequiresApproval(tool.definition),
          arguments: validatedArgs,
          agentId: input.agentId,
          sessionId: input.sessionId,
          workspaceRoot,
          ...(tool.definition.mcpServer !== undefined ? { mcpServer: tool.definition.mcpServer } : {}),
          ...(tool.definition.annotations !== undefined ? { annotations: tool.definition.annotations } : {}),
          ...(tool.definition.annotationsHash !== undefined
            ? { annotationsHash: tool.definition.annotationsHash }
            : {}),
          ...(tool.definition.definitionsHash !== undefined
            ? { definitionsHash: tool.definition.definitionsHash }
            : {}),
          ...(tool.definition.mcpTrustMode !== undefined
            ? { mcpTrustMode: tool.definition.mcpTrustMode }
            : {}),
          ...(tool.definition.mcpUserInstalled !== undefined
            ? { mcpUserInstalled: tool.definition.mcpUserInstalled }
            : {}),
        };
        let policyRequiresApproval = false;
        let policyExplicitAllow = false;
        if (Option.isSome(policyGateOpt)) {
          const policyDecision = yield* evaluateToolPolicyGate(
            policyGateOpt.value,
            policyRequest,
          );
          if (policyDecision.decision === "deny") {
            const denialKind = policyDecision.kind ?? "policy-denied";
            return yield* Effect.fail(
              new ToolAuthorizationError({
                message:
                  policyDecision.reason ??
                  `Tool "${toolName}" was denied by tool policy (${denialKind}).`,
                toolName,
                agentId: input.agentId,
                reason: denialKind,
              }),
            );
          }
          if (policyDecision.decision === "require-approval") {
            policyRequiresApproval = true;
          }
          policyExplicitAllow =
            policyDecision.decision === "allow" && policyDecision.explicit === true;
        }

        const rollbackPolicyIfPresent =
          Option.isSome(policyGateOpt) && policyGateOpt.value.rollback !== undefined
            ? Effect.suspend(() => policyGateOpt.value.rollback!(policyRequest)).pipe(
                Effect.catchAllCause((cause) =>
                  Cause.isInterruptedOnly(cause) ? Effect.failCause(cause) : Effect.void,
                ),
              )
            : Effect.void;

        // Step 2.4: Authorization gate (hotfix 0.5-3, opt-in — ToolApprovalGate
        // may not be provided). Fail closed for requiresApproval tools when a
        // gate is wired; unprovided = today's behavior (no regression) unless
        // ToolPolicyGate explicitly escalated with "require-approval" (which
        // fails closed if ToolApprovalGate is absent).
        const needsApproval =
          (definitionRequiresApproval(tool.definition) && !policyExplicitAllow) ||
          policyRequiresApproval;
        // True only when somebody approved THIS call. A requiresApproval tool
        // that runs because no gate is wired was approved by nobody.
        let approved = needsApproval
          ? yield* consumePreApprovedToolCall(toolName, args, validatedArgs)
          : false;
        if (needsApproval && !approved) {
          const gateOpt = yield* Effect.serviceOption(ToolApprovalGate);
          if (Option.isNone(gateOpt)) {
            if (policyRequiresApproval) {
              yield* rollbackPolicyIfPresent;
              return yield* Effect.fail(
                new ToolAuthorizationError({
                  message: `Tool "${toolName}" requires approval by policy, but no ToolApprovalGate is provided — denied (fail-closed).`,
                  toolName,
                  agentId: input.agentId,
                  reason: "approval-denied",
                }),
              );
            }
          } else {
            const decision = yield* evaluateToolApprovalGate(gateOpt.value, {
              toolName,
              riskLevel: tool.definition.riskLevel,
              requiresApproval: true,
              arguments: validatedArgs,
              agentId: input.agentId,
              sessionId: input.sessionId,
            });
            if (!decision.approved) {
              yield* rollbackPolicyIfPresent;
              return yield* Effect.fail(
                new ToolAuthorizationError({
                  message:
                    decision.reason ??
                    `Tool "${toolName}" requires approval and was not authorized.`,
                  toolName,
                  agentId: input.agentId,
                  reason: "approval-denied",
                }),
              );
            }
            approved = true;
          }
        }

        // Step 2.5: Check cache (opt-in — ToolResultCache may not be provided).
        // Only tools declaring `isCacheable: true` are cached; see
        // caching/tool-result-cache.ts for the metadata rules.
        const cacheOpt = yield* Effect.serviceOption(ToolResultCache);
        const cacheable = isResultCacheable(tool.definition);
        // Entries are scoped by the run's file root: the same relative path in
        // another workspace is another file.
        const cacheScope = cacheable ? yield* currentFileRoot : undefined;
        if (Option.isSome(cacheOpt) && cacheable) {
          const cached = yield* cacheOpt.value.check(
            toolName,
            validatedArgs,
            cacheScope,
          );
          if (cached) {
            const executionTimeMs = Date.now() - startTime;
            yield* eventBus.publish({
              _tag: "Custom",
              type: "tools.executed",
              payload: {
                toolName,
                success: cached.success,
                executionTimeMs,
                cached: true,
              },
            });
            return {
              toolName,
              success: cached.success,
              ...failureKindField(cached.success, cached.result),
              result: noteName(cached.result),
              executionTimeMs,
              metadata: { cached: true, ...nameMetadata },
            } satisfies ToolOutput;
          }
        }

        // Step 3: Execute in sandbox with timeout. A tool that can change state
        // clears cached results when it ends, whatever the outcome: a failed or
        // timed-out write may still have written.
        // An approved call may be forwarded once by its handler (a sub-agent's
        // proxy to its parent's ToolService). Fixed before the handler is
        // called, so arguments it changes in place are not covered.
        const keepApproval = approved ? withPreApprovedToolCall(toolName, validatedArgs) : undefined;
        const handled = sandbox.execute(
          () => tool.handler(validatedArgs),
          {
            // Raw-object tool registrations (`.withTools({ tools: [...] })`)
            // may omit timeoutMs; default to 30 s rather than pass undefined
            // (which becomes a 1 ms NaN-coerced timeout). The sandbox guards
            // this too — belt and suspenders on the primary custom-tool path.
            timeoutMs: tool.definition.timeoutMs ?? 30_000,
            toolName,
          },
        );
        const run = keepApproval === undefined ? handled : keepApproval(handled);
        const result = yield* Option.isSome(cacheOpt) && invalidatesCachedResults(tool.definition)
          ? Effect.ensuring(run, cacheOpt.value.clear())
          : run;

        const executionTimeMs = Date.now() - startTime;

        // Step 3.5: Derive observation status from the handler result (in-payload
        // {success:false} = failed observation — see handlerReportsFailure).
        const handlerSuccess = !handlerReportsFailure(result);

        const output: ToolOutput = {
          toolName,
          success: handlerSuccess,
          ...failureKindField(handlerSuccess, result),
          result: noteName(result),
          executionTimeMs,
          ...(toolName === input.toolName ? {} : { metadata: nameMetadata }),
        };

        // Step 3.7: Store in cache if available.
        if (Option.isSome(cacheOpt) && cacheable && output.success) {
          yield* cacheOpt.value.store(
            toolName,
            validatedArgs,
            output.result,
            output.success,
            tool.definition.cacheTtlMs,
            cacheScope,
          );
        }

        // Step 4: Emit event
        yield* eventBus.publish({
          _tag: "Custom",
          type: "tools.executed",
          payload: {
            toolName,
            success: output.success,
            executionTimeMs,
          },
        });

        return output;
      });

    const register = (
      definition: ToolDefinition,
      handler: (
        args: Record<string, unknown>,
      ) => Effect.Effect<unknown, ToolExecutionError>,
    ): Effect.Effect<void, never> => registry.register(definition, handler);

    const connectMCPServer = (
      config: Omit<
        Pick<
          MCPServer,
          | "name"
          | "transport"
          | "endpoint"
          | "command"
          | "args"
          | "cwd"
          | "env"
          | "headers"
          | "auth"
          | "tokenStore"
          | "defaultRiskLevel"
          | "readOnly"
          | "trustAnnotations"
          | "trustMode"
          | "userInstalled"
        >,
        "transport"
      > & { readonly transport?: MCPServer["transport"] },
    ): Effect.Effect<MCPServer, MCPConnectionError> =>
      Effect.gen(function* () {
        const server = yield* mcpClient.connect(config);
        const explicitTrustMode =
          config.trustMode ??
          (config.readOnly === true
            ? ("read-only-server" as const)
            : config.trustAnnotations === true
              ? ("trust-hints" as const)
              : undefined);

        // Register each MCP tool in the registry with full schema info
        const schemas = server.toolSchemas ?? [];
        for (let i = 0; i < server.tools.length; i++) {
          const toolName = server.tools[i];
          const schema = schemas[i];

          const parameters = mcpInputSchemaToParameters(schema?.inputSchema);
          const mutates = classifyMCPToolMutation(config, toolName, schema?.annotations);
          const staticEffect: ToolEffect =
            schema?.annotations?.destructiveHint === true
              ? "destructive"
              : mutates === false
                ? "read"
                : mutates === true
                  ? "write"
                  : "unknown";
          const annotationsHash = mcpToolAnnotationsHash(schema?.annotations, staticEffect);
          const definitionsHash = mcpToolDefinitionsHash({
            name: toolName,
            description: schema?.description,
            inputSchema: schema?.inputSchema,
            annotations: schema?.annotations,
            effect: staticEffect,
          });
          const returnType = jsonSchemaToTypeString(schema?.outputSchema);
          yield* registry.register(
            {
              name: `${server.name}/${toolName}`,
              description: `[${server.name}/${toolName}] ${schema?.description ?? `MCP tool from ${server.name}`}`,
              parameters,
              riskLevel: config.defaultRiskLevel ?? "medium",
              timeoutMs: 30_000,
              requiresApproval: false,
              source: "mcp",
              // MCP tools return data into the run by default (audit 01-F1 / C2);
              // a server that writes files can declare `produces: "file"`.
              produces: "data",
              mcpServer: server.name,
              annotationsHash,
              definitionsHash,
              ...(explicitTrustMode !== undefined ? { mcpTrustMode: explicitTrustMode } : {}),
              ...(config.userInstalled === true ? { mcpUserInstalled: true } : {}),
              ...(schema?.annotations ? { annotations: schema.annotations } : {}),
              // Operator-declared only; undefined = unclassified (not read-only).
              ...(mutates === undefined ? {} : { mutatesExternalState: mutates }),
              // destructiveHint beats every read declaration: effect "destructive".
              ...(schema?.annotations?.destructiveHint === true ? { destructive: true } : {}),
              // Server-declared outputSchema as a compact type (code-action `Returns:`).
              ...(returnType === undefined ? {} : { returnType }),
            },
            (args) =>
              mcpClient.callTool(server.name, toolName, args).pipe(
                Effect.mapError(
                  (e) =>
                    new ToolExecutionError({
                      message: `MCP tool ${toolName} failed: ${errorMessage(e)}`,
                      toolName,
                      cause: e,
                    }),
                ),
              ),
          );
        }

        yield* eventBus.publish({
          _tag: "Custom",
          type: "tools.mcp-connected",
          payload: { serverName: server.name, tools: server.tools },
        });

        // Register notification listener to forward MCP server notifications to EventBus
        mcpClient.onNotification(config.name, (method, params) => {
          if (method === "notifications/message") {
            Effect.runPromise(
              eventBus.publish({
                _tag: "ChannelMessageReceived",
                sender: String(params.sender ?? "unknown"),
                platform: String(params.platform ?? "unknown"),
                message: String(params.message ?? ""),
                timestamp: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
                mcpServer: config.name,
                groupId: params.groupId != null ? String(params.groupId) : undefined,
              }),
            ).catch(() => { /* don't let EventBus errors break MCP */ });
          }
        });

        return server;
      });

    const disconnectMCPServer = (
      serverName: string,
    ): Effect.Effect<void, MCPConnectionError> =>
      Effect.gen(function* () {
        yield* mcpClient.disconnect(serverName);
        yield* eventBus.publish({
          _tag: "Custom",
          type: "tools.mcp-disconnected",
          payload: { serverName },
        });
      });

    const listTools = (filter?: {
      category?: string;
      source?: string;
      riskLevel?: string;
    }): Effect.Effect<readonly ToolDefinition[], never> =>
      registry.list(filter);

    const getTool = (
      name: string,
    ): Effect.Effect<ToolDefinition, ToolNotFoundError> =>
      registry.get(name).pipe(Effect.map((t) => t.definition));

    const toFunctionCallingFormat = (): Effect.Effect<
      readonly FunctionCallingTool[],
      never
    > => registry.toFunctionCallingFormat();

    const listMCPServers = (): Effect.Effect<readonly MCPServer[], never> =>
      mcpClient.listServers();

    const unregisterTool = (name: string): Effect.Effect<void, never> =>
      registry.unregister(name);

    const registerLazyMCPServer = (
      config: MCPServerConnectConfig,
    ): Effect.Effect<void, never> => lazyMCP.register(config);

    const listLazyMCPServers = (): Effect.Effect<readonly string[], never> =>
      lazyMCP.listNames();

    // Register built-in tools automatically
    for (const tool of builtinTools) {
      yield* registry.register(tool.definition, tool.handler);
    }

    return {
      execute,
      register,
      connectMCPServer,
      disconnectMCPServer,
      listTools,
      getTool,
      toFunctionCallingFormat,
      listMCPServers,
      unregisterTool,
      registerLazyMCPServer,
      listLazyMCPServers,
    };
  }),
);
