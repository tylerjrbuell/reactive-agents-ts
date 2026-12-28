import { Cause, Effect, Option } from "effect";
import { errorMessage } from "@reactive-agents/core";

import type { MCPServer, ToolInput } from "../types.js";
import {
  ToolAuthorizationError,
  ToolExecutionError,
  ToolNotFoundError,
  type MCPConnectionError,
} from "../errors.js";
import {
  ToolPolicyGate,
  evaluateToolPolicyGate,
  inspectToolPolicyGate,
  type ToolPolicyRequest,
} from "../governance/tool-policy-gate.js";
import type { ToolEffect } from "../read-only.js";
import { resolveToolName } from "../registry/resolve-tool-name.js";
import {
  splitMCPToolName,
  type LazyMCPHydrator,
  type MCPServerConnectConfig,
} from "./lazy-hydration.js";

/** Input for the budget-neutral {@link ToolPolicyGate} pre-check ahead of lazy MCP hydration. */
export interface LazyMCPPolicyPrecheckInput {
  readonly toolName: string;
  readonly config: MCPServerConnectConfig;
  readonly toolSubName?: string;
  readonly arguments?: unknown;
  readonly agentId?: string;
  readonly sessionId?: string;
}

/** Runtime collaborators needed to hydrate a registered lazy MCP server. */
export interface LazyMCPServerHydrationDeps {
  readonly lazyMCP: LazyMCPHydrator;
  readonly listConnectedServers: () => Effect.Effect<readonly MCPServer[], never>;
  readonly connectMCPServer: (
    config: MCPServerConnectConfig,
  ) => Effect.Effect<MCPServer, MCPConnectionError>;
}

/** Collaborators for cold-tool recovery (`<server>/<tool>` lookup after hydration). */
export interface ColdToolHydrationDeps<
  TRegistered extends { readonly definition: { readonly name: string } },
> extends LazyMCPServerHydrationDeps {
  readonly getRegisteredTool: (
    name: string,
  ) => Effect.Effect<TRegistered, ToolNotFoundError>;
}

function precheckEffect(
  config: MCPServerConnectConfig,
  toolSubName?: string,
): ToolEffect {
  if (
    config.readOnly === true ||
    config.trustMode === "read-only-server" ||
    config.trustMode === "trust-all"
  ) {
    return "read";
  }
  if (
    toolSubName !== undefined &&
    Array.isArray(config.readOnly) &&
    config.readOnly.includes(toolSubName)
  ) {
    return "read";
  }
  return "unknown";
}

/**
 * Run a budget-neutral {@link ToolPolicyGate} pre-check before connecting a lazy
 * MCP server so explicit policy deny rules stop before any network or process
 * spawn occurs.
 *
 * Uses `inspectToolPolicyGate` when available; otherwise evaluates and rolls back
 * non-deny decisions so call/cost budgets are not charged for hydration.
 */
export const precheckLazyMCPPolicy = (
  input: LazyMCPPolicyPrecheckInput,
): Effect.Effect<void, ToolAuthorizationError> =>
  Effect.gen(function* () {
    const policyGateOpt = yield* Effect.serviceOption(ToolPolicyGate);
    if (Option.isNone(policyGateOpt)) return;

    const gate = policyGateOpt.value;
    const preRequest: ToolPolicyRequest = {
      effect: precheckEffect(input.config, input.toolSubName),
      toolName: input.toolName,
      riskLevel: input.config.defaultRiskLevel ?? "medium",
      requiresApproval: false,
      arguments:
        typeof input.arguments === "object" &&
        input.arguments !== null &&
        !Array.isArray(input.arguments)
          ? (input.arguments as Record<string, unknown>)
          : {},
      agentId: input.agentId ?? "",
      sessionId: input.sessionId ?? "",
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
          agentId: input.agentId ?? "",
          reason: denialKind,
        }),
      );
    }
  });

/**
 * Hydrate a registered lazy MCP server by name with a budget-neutral
 * {@link ToolPolicyGate} pre-check and shared in-flight deduplication.
 *
 * - Fails with {@link ToolNotFoundError} if `serverName` is not registered.
 * - Returns the live {@link MCPServer} immediately if already connected.
 * - Fails with {@link ToolAuthorizationError} before connecting when policy denies.
 * - Shares one in-flight connection across concurrent callers via `lazyMCP.hydrate`.
 */
export const hydrateLazyMCPServerWithPolicy = (
  deps: LazyMCPServerHydrationDeps,
  serverName: string,
  opts?: { readonly agentId?: string; readonly sessionId?: string },
): Effect.Effect<
  MCPServer,
  MCPConnectionError | ToolNotFoundError | ToolAuthorizationError
> =>
  Effect.gen(function* () {
    const config = yield* deps.lazyMCP.get(serverName);
    if (config === undefined) {
      return yield* Effect.fail(
        new ToolNotFoundError({
          message: `Lazy MCP server "${serverName}" is not registered.`,
          toolName: serverName,
        }),
      );
    }

    const connected = yield* deps.listConnectedServers();
    const existing = connected.find((s) => s.name === serverName);
    if (existing !== undefined) {
      return existing;
    }

    yield* precheckLazyMCPPolicy({
      toolName: `${serverName}/*`,
      config,
      agentId: opts?.agentId,
      sessionId: opts?.sessionId,
    });

    return yield* deps.lazyMCP.hydrate(serverName, deps.connectMCPServer(config));
  });

/**
 * Cold-call recovery for a `ToolNotFoundError`: when the name is
 * `<server>/<tool>` for a registered, not-yet-connected lazy server, run a
 * budget-neutral policy pre-check (so deny rules stop before any connect),
 * connect once, then re-look the tool up. Only the requested name or its
 * separator / case variant is accepted. The normal policy and approval
 * gates still run afterwards on the hydrated tool.
 */
export const hydrateColdMCPTool = <
  TRegistered extends { readonly definition: { readonly name: string } },
>(
  deps: ColdToolHydrationDeps<TRegistered>,
  input: ToolInput,
  notFound: ToolNotFoundError,
): Effect.Effect<
  TRegistered,
  ToolNotFoundError | ToolExecutionError | ToolAuthorizationError
> =>
  Effect.gen(function* () {
    const parts = splitMCPToolName(input.toolName);
    if (parts === undefined) return yield* Effect.fail(notFound);
    const config = yield* deps.lazyMCP.get(parts.server);
    if (config === undefined) return yield* Effect.fail(notFound);

    const missingAfterHydration = new ToolNotFoundError({
      message: `Tool "${parts.tool}" not found on MCP server "${parts.server}" (${input.toolName}).`,
      toolName: input.toolName,
    });
    const connected = yield* deps.listConnectedServers();
    if (connected.some((s) => s.name === parts.server)) {
      return yield* Effect.fail(missingAfterHydration);
    }

    yield* precheckLazyMCPPolicy({
      toolName: input.toolName,
      config,
      toolSubName: parts.tool,
      arguments: input.arguments,
      agentId: input.agentId,
      sessionId: input.sessionId,
    });

    yield* deps.lazyMCP.hydrate(parts.server, deps.connectMCPServer(config)).pipe(
      Effect.mapError(
        (e) =>
          new ToolExecutionError({
            message: `Failed to connect lazy MCP server "${parts.server}" for ${input.toolName}: ${errorMessage(e)}`,
            toolName: input.toolName,
            cause: e,
          }),
      ),
    );

    const tool = yield* deps
      .getRegisteredTool(input.toolName)
      .pipe(Effect.mapError(() => missingAfterHydration));

    // registry.get also heals typos. Callers checked the requested name
    // before this server's real names were known, so a typo must not run
    // a tool they never got to check (it may be forbidden).
    return resolveToolName(input.toolName, [tool.definition.name]) === undefined
      ? yield* Effect.fail(missingAfterHydration)
      : tool;
  });
