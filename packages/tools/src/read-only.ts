import { Schema } from "effect";
import type { ToolDefinition } from "./types.js";

/** Subset of {@link ToolDefinition} inspected for static read-only / effect classification. */
type ReadOnlyToolInput = Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval"> &
  Partial<Pick<ToolDefinition, "destructive" | "annotations" | "mcpTrustMode" | "source">>;

/**
 * True only when a tool is positively declared read-only and does not require
 * approval:
 * - `annotations.readOnlyHint === true` (with no destructive/mutating conflict),
 *   requiring `mcpTrustMode` in `"trust-hints" | "read-only-server" | "trust-all"`
 *   when `source === "mcp"` (and `mcpTrustMode !== "ask"` otherwise), OR
 * - `mutatesExternalState === false` (with no destructive/write annotation conflict).
 *
 * Fails closed: a definition that omits both `mutatesExternalState` and
 * `annotations.readOnlyHint` (unannotated user or MCP tools, `defineTool`
 * default), or an MCP tool (`source: "mcp"`) whose `mcpTrustMode` is unset or
 * `"ask"` without `mutatesExternalState === false`, is NOT read-only.
 * Contradictory `{ readOnlyHint: true, destructiveHint: true }` is never read-only.
 */
export const isReadOnlyTool = (def: ReadOnlyToolInput): boolean => {
  if (def.requiresApproval) return false;
  if (def.destructive === true || def.annotations?.destructiveHint === true) return false;
  if (def.mutatesExternalState === true || def.annotations?.readOnlyHint === false) return false;
  const trustedMcpHint =
    def.mcpTrustMode === "trust-hints" ||
    def.mcpTrustMode === "read-only-server" ||
    def.mcpTrustMode === "trust-all";
  const trustedReadOnlyHint =
    def.annotations?.readOnlyHint === true &&
    (def.source === "mcp" ? trustedMcpHint : def.mcpTrustMode !== "ask");
  return trustedReadOnlyHint || def.mutatesExternalState === false;
};

/**
 * Filter tool definitions down to the read-only ones (see {@link isReadOnlyTool}).
 * Use to build a restricted tool surface, e.g. for non-owner channel senders.
 */
export const readOnlyTools = <T extends ReadOnlyToolInput>(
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
 * marker, MCP `annotations`, `mutatesExternalState`, and `requiresApproval`.
 * For the effect of one call (which may depend on its arguments) use
 * {@link resolveToolEffect}.
 */
export const toolEffect = (
  def: Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval" | "destructive"> &
    Partial<Pick<ToolDefinition, "annotations" | "mcpTrustMode" | "source">>,
): ToolEffect =>
  def.destructive === true || def.annotations?.destructiveHint === true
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
  def: Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval" | "destructive" | "effectOf"> &
    Partial<Pick<ToolDefinition, "annotations" | "mcpTrustMode" | "source">>,
  args: Readonly<Record<string, unknown>>,
): ToolEffect => def.effectOf?.(args) ?? toolEffect(def);
