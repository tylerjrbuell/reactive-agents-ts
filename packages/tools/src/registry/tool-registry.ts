import { Effect, Ref, Schema } from "effect";

import type { ToolDefinition, FunctionCallingTool } from "../types.js";
import { ToolDefinitionSchema } from "../types.js";
import { ToolNotFoundError, ToolExecutionError, ToolDefinitionError } from "../errors.js";
import { healToolName } from "../healing/tool-name-healer.js";
import { toFunctionCallingTool } from "../function-calling/function-adapter.js";
import { activeAdditionalRoots, advertiseAdditionalRoots } from "../skills/root-advertisement.js";

/**
 * Definitions leave the registry with the active run's additional roots named
 * in the workspace file tools' path text (../skills/root-advertisement.ts).
 * Read per call on the calling fiber, never stored: the registry keeps the
 * default definition, so one agent's roots cannot leak into another's.
 */
const currentAdditionalRoots = Effect.sync(activeAdditionalRoots);

export interface RegisteredTool {
  readonly definition: ToolDefinition;
  readonly handler: (
    args: Record<string, unknown>,
  ) => Effect.Effect<unknown, ToolExecutionError>;
}

const decodeToolDefinition = Schema.decodeUnknownEither(ToolDefinitionSchema);

/**
 * A `ToolDefinition` arriving at `register()` is only compile-time typed —
 * a raw object literal (`.withTools({ tools: [...] })`), an `as any` cast, or
 * a definition assembled dynamically from an MCP server's advertised schema
 * can all bypass TypeScript entirely. Previously `register()` accepted
 * whatever it was handed with no runtime check, so a malformed definition
 * (missing `description`, a `parameters` entry with no `name`, etc.) was
 * silently stored and only surfaced much later — deep in execution, as a
 * generic failure with no indication the definition itself was ever the
 * problem (#57). Failing loudly here, at registration, names the tool and the
 * exact decode error instead.
 */
function validateToolDefinition(definition: ToolDefinition): void {
  const decoded = decodeToolDefinition(definition);
  if (decoded._tag === "Left") {
    const toolName =
      typeof (definition as { name?: unknown })?.name === "string"
        ? (definition as { name: string }).name
        : "<unknown>";
    throw new ToolDefinitionError({
      message: `Invalid tool definition for "${toolName}": ${decoded.left.message}`,
      toolName,
      field: "definition",
    });
  }
}

export const makeToolRegistry = Effect.gen(function* () {
  const toolsRef = yield* Ref.make<Map<string, RegisteredTool>>(new Map());

  const register = (
    definition: ToolDefinition,
    handler: (
      args: Record<string, unknown>,
    ) => Effect.Effect<unknown, ToolExecutionError>,
  ): Effect.Effect<void, never> =>
    Effect.sync(() => validateToolDefinition(definition)).pipe(
      Effect.zipRight(
        Ref.update(toolsRef, (tools) => {
          const newTools = new Map(tools);
          newTools.set(definition.name, { definition, handler });
          return newTools;
        }),
      ),
    );

  const get = (
    name: string,
  ): Effect.Effect<RegisteredTool, ToolNotFoundError> =>
    Effect.zipWith(lookup(name), currentAdditionalRoots, (tool, roots) => {
      const definition = advertiseAdditionalRoots(tool.definition, roots);
      return definition === tool.definition ? tool : { ...tool, definition };
    });

  const lookup = (
    name: string,
  ): Effect.Effect<RegisteredTool, ToolNotFoundError> =>
    Effect.gen(function* () {
      const tools = yield* Ref.get(toolsRef);
      const tool = tools.get(name);
      if (!tool) {
        const available = [...tools.keys()];
        // Self-heal near-miss tool names (wrong separator, minor typo — ≤2
        // edits) instead of hard-failing. Was previously only wired into the
        // blueprint strategy's own plan-verify step (a local reimplementation
        // of this same edit-distance logic); every other strategy (reactive,
        // plan-execute, direct, adaptive) routed calls through this registry
        // directly and got zero healing — a model calling "file/write" for
        // the registered "file-write" (1 edit) hard-failed on every retry
        // with no self-correction, observed burning a full budget on a
        // real-world stress task (rw-1, cogito:14b, 2026-08-15 benchmark).
        const healed = healToolName(name, available, {});
        if (healed.resolved !== null) {
          const healedTool = tools.get(healed.resolved);
          if (healedTool) return healedTool;
        }
        return yield* Effect.fail(
          new ToolNotFoundError({
            message: `Tool "${name}" not found`,
            toolName: name,
            availableTools: available,
          }),
        );
      }
      return tool;
    });

  const list = (filter?: {
    category?: string;
    source?: string;
    riskLevel?: string;
  }): Effect.Effect<readonly ToolDefinition[], never> =>
    Effect.gen(function* () {
      const tools = yield* Ref.get(toolsRef);
      const roots = yield* currentAdditionalRoots;
      let definitions = [...tools.values()].map((t) => advertiseAdditionalRoots(t.definition, roots));

      if (filter?.category)
        definitions = definitions.filter((d) => d.category === filter.category);
      if (filter?.source)
        definitions = definitions.filter((d) => d.source === filter.source);
      if (filter?.riskLevel)
        definitions = definitions.filter(
          (d) => d.riskLevel === filter.riskLevel,
        );

      return definitions;
    });

  const toFunctionCallingFormat = (): Effect.Effect<
    readonly FunctionCallingTool[],
    never
  > =>
    Effect.gen(function* () {
      const tools = yield* Ref.get(toolsRef);
      const roots = yield* currentAdditionalRoots;
      return [...tools.values()].map((t) => toFunctionCallingTool(advertiseAdditionalRoots(t.definition, roots)));
    });

  const unregister = (name: string): Effect.Effect<void, never> =>
    Ref.update(toolsRef, (tools) => {
      const entry = tools.get(name);
      if (!entry || entry.definition.source === "builtin") return tools;
      const next = new Map(tools);
      next.delete(name);
      return next;
    });

  return { register, get, list, toFunctionCallingFormat, unregister };
});
