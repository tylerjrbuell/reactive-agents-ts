/**
 * tool-handler.ts: the one place a tool handler's error channel is widened to
 * what `ToolService.register` declares.
 *
 * `register` types a handler as `(args) => Effect<unknown, ToolExecutionError>`,
 * while the handlers this package registers fail with plain `Error` (spawn
 * handlers, MCP shims) or with the tool errors of a proxied parent call. The
 * errors flow through unchanged at runtime; the cast only widens the static
 * signature. Both registration sites (`tool-init-layer.ts` and the sub-agent
 * executor's child tool registration) use this helper, so the cast lives once.
 */
import type { Context, Effect } from "effect";
import type { ToolService } from "@reactive-agents/tools";

/** The handler type `ToolService.register` accepts. */
export type RegisterHandler = Parameters<Context.Tag.Service<typeof ToolService>["register"]>[1];

/** A handler for any error channel, widened to {@link RegisterHandler}. */
export const adaptToolHandler = <E>(
  handler: (args: Record<string, unknown>) => Effect.Effect<unknown, E>,
): RegisterHandler => handler as unknown as RegisterHandler;
