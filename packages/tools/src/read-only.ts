import { Schema } from "effect";
import type { ToolDefinition } from "./types.js";

/**
 * True only when a tool is positively declared read-only: it sets
 * `mutatesExternalState: false` AND does not require approval.
 *
 * Fails closed: a definition that omits `mutatesExternalState` (user tools,
 * MCP tools, `defineTool` default) is NOT read-only.
 */
export const isReadOnlyTool = (
  def: Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval">,
): boolean => def.mutatesExternalState === false && !def.requiresApproval;

/**
 * Filter tool definitions down to the read-only ones (see {@link isReadOnlyTool}).
 * Use to build a restricted tool surface, e.g. for non-owner channel senders.
 */
export const readOnlyTools = <T extends Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval">>(
  defs: ReadonlyArray<T>,
): ReadonlyArray<T> => defs.filter(isReadOnlyTool);

/**
 * What a tool does to the world, as the tool DECLARED it.
 *
 * - `"read"`: declared read-only and needs no approval ({@link isReadOnlyTool}).
 * - `"write"`: declared to change state outside the run.
 * - `"destructive"`: declared to change state in a way that is hard or
 *   impossible to undo (an explicit `destructive` marker on the definition, or
 *   an MCP `destructiveHint: true`). Checked before read/write.
 * - `"unknown"`: nothing declared (user tools, unannotated MCP tools), or a
 *   read-only tool that needs approval. NOT eligible wherever only read-only
 *   tools may run; never guessed from the tool name or description.
 */
export type ToolEffect = "read" | "write" | "destructive" | "unknown";

/** Schema for a per-call effect classifier (`ToolDefinition.effectOf`). */
export const effectOfSchema = Schema.declare(
  (u: unknown): u is (args: Readonly<Record<string, unknown>>) => ToolEffect =>
    typeof u === "function",
);

/**
 * Resolve a definition's STATIC {@link ToolEffect} from its `destructive`
 * marker, `mutatesExternalState` and `requiresApproval`. For the effect of one
 * call (which may depend on its arguments) use {@link resolveToolEffect}.
 */
export const toolEffect = (
  def: Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval" | "destructive">,
): ToolEffect =>
  def.destructive === true
    ? "destructive"
    : isReadOnlyTool(def)
      ? "read"
      : def.mutatesExternalState === true
        ? "write"
        : "unknown";

/**
 * Resolve the {@link ToolEffect} of ONE call: the definition's `effectOf(args)`
 * when it declares one, else the static {@link toolEffect}. This is the single
 * boundary where risk is classified per call (e.g. `ls` vs `rm` through one
 * shell tool).
 */
export const resolveToolEffect = (
  def: Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval" | "destructive" | "effectOf">,
  args: Readonly<Record<string, unknown>>,
): ToolEffect => def.effectOf?.(args) ?? toolEffect(def);
