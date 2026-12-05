/**
 * reason/tool-surface-change.ts — why the wire tools array changed, and the
 * tool index text, as exchange trace fields.
 *
 * Cache spike 2026-12-05: the cached share of the prompt collapses when the
 * tool surface changes, and the trace could not say why it changed (or show
 * the tool index, which the system-prompt cap cut). Instrumentation only:
 * these fields ride `request.traceContext` onto `LLMExchangeEmitted`; nothing
 * here touches the prompt, the tool array or tool selection.
 *
 * The trigger is derived deterministically from kernel state:
 *   - `discover-tools`: an added tool is in the run's discovered set.
 *   - `mcp-load`: every added tool is MCP-provenance.
 *   - `mcp-drop`: only removals, every removed tool was MCP on the previous call.
 *   - `unknown`: anything else (allocator re-selection is not distinguishable
 *     at the wire boundary, so it is not claimed).
 */
import { Effect, Ref } from "effect";
import { currentDiscoveredToolsStore } from "@reactive-agents/tools";
import type { LLMTraceContext } from "@reactive-agents/llm-provider";
import { sanitizeToolName } from "../attend/context-utils.js";
import { diffToolSurface, type ToolProvenance } from "./wire-facts.js";

declare module "../../state/kernel-state.js" {
  interface KernelMeta {
    /** Wire names of the MCP tools shipped on the previous think call (for the `mcp-drop` trigger). */
    readonly lastShippedMcpTools?: readonly string[];
  }
}

/** Cap on the recorded tool index text; its own limit, not the system-prompt cap. */
export const TOOL_INDEX_TRACE_MAX = 16_000;

type SurfaceChange = NonNullable<LLMTraceContext["toolSurfaceChange"]>;

/** The tool index text, capped at {@link TOOL_INDEX_TRACE_MAX}; `undefined` when empty. */
export function capToolIndex(text: string | undefined): string | undefined {
  if (text === undefined || text.length === 0) return undefined;
  return text.length > TOOL_INDEX_TRACE_MAX ? text.slice(0, TOOL_INDEX_TRACE_MAX) : text;
}

/** Pure: the change record for one call, `undefined` when the surface did not change (or first call). */
export function classifyToolSurfaceChange(i: {
  readonly previous: readonly string[] | undefined;
  readonly current: readonly string[];
  readonly provenance: ReadonlyMap<string, ToolProvenance>;
  /** Discovered tool names (canonical or wire); compared by wire name. */
  readonly discovered: Iterable<string>;
  readonly previousMcp: readonly string[] | undefined;
}): SurfaceChange | undefined {
  const diff = diffToolSurface(i.previous, i.current);
  if (diff === undefined || (diff.added.length === 0 && diff.removed.length === 0)) return undefined;
  const discovered = new Set([...i.discovered].map(sanitizeToolName));
  const prevMcp = new Set(i.previousMcp ?? []);
  const trigger: SurfaceChange["trigger"] =
    diff.added.some((n) => discovered.has(n))
      ? "discover-tools"
      : diff.added.length > 0 && diff.added.every((n) => i.provenance.get(n) === "mcp")
        ? "mcp-load"
        : diff.added.length === 0 && diff.removed.every((n) => prevMcp.has(n))
          ? "mcp-drop"
          : "unknown";
  return {
    trigger,
    ...(diff.added.length > 0 ? { added: diff.added } : {}),
    ...(diff.removed.length > 0 ? { removed: diff.removed } : {}),
  };
}

/** Wire names of the shipped tools whose provenance is MCP. */
export const shippedMcpTools = (
  current: readonly string[],
  provenance: ReadonlyMap<string, ToolProvenance>,
): readonly string[] => current.filter((n) => provenance.get(n) === "mcp");

/**
 * The `traceContext` fields for this call. Call BEFORE `emitWireRequest`
 * overwrites `lastShippedTools`. Absent fields stay absent.
 */
export function toolTraceFields(i: {
  readonly previous: readonly string[] | undefined;
  readonly current: readonly string[];
  readonly provenance: ReadonlyMap<string, ToolProvenance>;
  readonly previousMcp: readonly string[] | undefined;
  readonly toolIndexText: string | undefined;
}): Effect.Effect<Pick<LLMTraceContext, "toolIndex" | "toolSurfaceChange">> {
  return Effect.gen(function* () {
    const discovered = yield* Ref.get(yield* currentDiscoveredToolsStore);
    const change = classifyToolSurfaceChange({ ...i, discovered });
    const index = capToolIndex(i.toolIndexText);
    return {
      ...(index !== undefined ? { toolIndex: index } : {}),
      ...(change !== undefined ? { toolSurfaceChange: change } : {}),
    };
  });
}
