/**
 * Connect an agent's MCP servers at build time.
 *
 * MCP servers connect inside the tool init layer (`tool-init-layer.ts`), and
 * `ManagedRuntime.make` builds that layer lazily: on the agent's first
 * runtime call. Left lazy, a failed connect (unreachable URL, a server that
 * answers 401 and needs a sign-in, a stdio command that does not start)
 * passed `build()` silently, then rejected every `run()` with a `FiberFailure`
 * wrapper and rejected `dispose()` again, because disposing rebuilt the layer
 * to disconnect the servers.
 *
 * When the agent has MCP servers, this builds the runtime eagerly, so the
 * connect runs once, inside `build()` / `buildEffect()`. A failure fails the
 * build with the raw typed `MCPConnectionError` (`serverName`, `transport`,
 * `status`, `reason: "auth-required"` for a 401), after the partly built
 * runtime is disposed (closes any server that did connect). A success leaves
 * the built runtime memoized, so the first run reuses it.
 */
import { types } from "node:util";
import { Cause, Effect, Runtime, type ManagedRuntime } from "effect";
import { errorMessage } from "@reactive-agents/core";
import { ExecutionError } from "../../errors.js";

/** The part of a `ReactiveAgent` this step reads: its ManagedRuntime. */
interface HasRuntime {
  readonly runtime: ManagedRuntime.ManagedRuntime<unknown, never>;
}

/**
 * Build `agent`'s runtime now when it has MCP servers; with none, a no-op
 * (the runtime stays lazy). Fails with the layer's first typed failure
 * (an `MCPConnectionError` for a failed connect) as-is, never re-wrapped.
 */
export const connectMcpAtBuild = <A extends HasRuntime>(
  agent: A,
  mcpServerCount: number,
): Effect.Effect<A, Error> => {
  if (mcpServerCount === 0) return Effect.succeed(agent);
  // `runtimeEffect` is typed with E = never (agent-instantiation.ts casts the
  // composed layer); a failed layer build still arrives here as a cause.
  return agent.runtime.runtimeEffect.pipe(
    Effect.as(agent),
    Effect.catchAllCause((cause) =>
      Effect.promise(() => agent.runtime.dispose()).pipe(
        Effect.catchAllDefect(() => Effect.void),
        Effect.zipRight(Effect.fail(buildFailureOf(cause))),
      ),
    ),
  );
};

/**
 * The raw `MCPConnectionError` a rejected `Effect.runPromise(buildEffect())`
 * carries, else `undefined`. `build()` rethrows it as-is instead of
 * flattening it with `unwrapError()`, so callers keep `serverName`, `status`
 * and `reason` (Cortex's Sign in offer keys off `reason: "auth-required"`).
 */
export const mcpConnectFailureOf = (rejection: unknown): Error | undefined => {
  if (!Runtime.isFiberFailure(rejection)) return undefined;
  const [first] = Cause.failures(rejection[Runtime.FiberFailureCauseId]);
  return isMcpConnectionError(first) ? first : undefined;
};

const isMcpConnectionError = (v: unknown): v is Error =>
  types.isNativeError(v) && "_tag" in v && v._tag === "MCPConnectionError";

/**
 * The failure to report: the first typed failure, else the squashed cause.
 * A value that is not an Error (a layer that failed with a string) rides as
 * the `cause` of an `ExecutionError` (phase `mcp-connect`).
 */
const buildFailureOf = (cause: Cause.Cause<unknown>): Error => {
  const [first] = Cause.failures(cause);
  const value = first !== undefined ? first : Cause.squash(cause);
  if (types.isNativeError(value)) return value;
  return new ExecutionError({
    message: `MCP servers failed to connect at build: ${errorMessage(value)}`,
    taskId: "build",
    phase: "mcp-connect",
    cause: value,
  });
};
