/**
 * act/workspace-writes.ts — which tool calls change the workspace: the one
 * rule the act guards (`guard.ts`: duplicate replay, repetition, side-effect)
 * and gather-dedup (`assembly/gather-dedup.ts`) share for when an earlier read
 * result is stale (the workspace-write epoch).
 *
 * Pure: schema and name lookups only. Declared effects come from the tool's
 * schema, never from its name or server.
 */
import type { KernelInput } from "../../state/kernel-state.js";

/** Built-in tools whose success changes the workspace a later identical call would observe. */
export const WORKSPACE_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "file-write",
  "file-edit",
  "shell-execute",
  "code-execute",
]);

/** Built-in workspace tools that write files. */
export const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(["file-write", "file-edit"]);

/** Workspace tools that execute commands or code (the mutating ones that are not file writes). */
export const isExecutionTool = (name: string): boolean => WORKSPACE_MUTATING_TOOLS.has(name) && !FILE_WRITE_TOOLS.has(name);

/**
 * True when the tool DECLARED that its call changes something outside the run
 * (`effect: "write"` or `mutatesExternalState: true` on its schema). Never
 * guessed from the tool's name: a name-word list (`send`, `create`, `update`,
 * ...) refused distinct calls to any tool so named, and spared writes named
 * otherwise (guard no-harm audit 2026-12-02, F2).
 */
export function declaresWrite(input: KernelInput, name: string): boolean {
  const schema = (input.allToolSchemas ?? input.availableToolSchemas ?? []).find((t) => t.name === name);
  return schema !== undefined && (schema.effect === "write" || schema.effect === "destructive" || schema.mutatesExternalState === true);
}

/**
 * The workspace-write epoch rule: a successful call to `name` makes earlier
 * read results stale. True for the built-in workspace tools and, given the
 * run's `input`, any tool declared to write ({@link declaresWrite}): a
 * successful MCP page update made the earlier fetch of that page stale, yet it
 * was replayed (run 01M8SF6K3FATMX9BBB2458VCJ7, iterations 11-12).
 */
export function isWorkspaceWrite(input: KernelInput | undefined, name: string): boolean {
  return WORKSPACE_MUTATING_TOOLS.has(name) || (input !== undefined && declaresWrite(input, name));
}
