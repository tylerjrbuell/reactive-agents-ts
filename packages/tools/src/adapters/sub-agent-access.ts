/**
 * Sub-agent tool access and charter: which tools a delegated child may hold,
 * and the system-prompt block that tells it what it is.
 *
 * Pure functions. The runtime's spawn handler calls them; `@reactive-agents/tools`
 * owns the wording and the read-only rule so both have one home.
 */
import { isReadOnlyTool } from "../read-only.js";
import { isReadOnlyMCPTool } from "../mcp/read-only-classification.js";
import type { ToolDefinition } from "../types.js";

/**
 * Tool access for a delegated child.
 * - `"inherit"`: the child keeps every tool it was offered (default).
 * - `"read-only"`: only tools positively declared read-only or provably read-only MCP tools; fails closed.
 */
export type SubAgentToolAccess = "inherit" | "read-only";

type AccessDef = Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval"> &
  Partial<Pick<ToolDefinition, "name" | "source" | "annotations" | "destructive">>;

const isReadOnlyEligibleTool = (def: AccessDef): boolean => {
  if (def.requiresApproval === true || def.destructive === true || def.mutatesExternalState === true) {
    return false;
  }
  if (def.annotations?.destructiveHint === true || def.annotations?.readOnlyHint === false) {
    return false;
  }
  if (isReadOnlyTool(def)) return true;
  const isMcp =
    def.source === "mcp" ||
    (def.source === undefined && typeof def.name === "string" && def.name.includes("/"));
  if (isMcp && typeof def.name === "string") {
    return isReadOnlyMCPTool({
      name: def.name,
      annotations: def.annotations,
      destructive: def.destructive,
      mutatesExternalState: def.mutatesExternalState,
      requiresApproval: def.requiresApproval,
    });
  }
  return false;
};

/**
 * Filter tool definitions by sub-agent access. `"inherit"` returns all.
 * `"read-only"` keeps a tool when {@link isReadOnlyTool} says it is positively
 * declared read-only (`mutatesExternalState: false`, no approval), or when an
 * MCP tool passes {@link isReadOnlyMCPTool} (read-only annotation or read-only
 * verb name without any mutating/destructive signal). Fails closed otherwise.
 */
export const filterToolsByAccess = <T extends AccessDef>(
  defs: ReadonlyArray<T>,
  access: SubAgentToolAccess,
): ReadonlyArray<T> => (access === "read-only" ? defs.filter(isReadOnlyEligibleTool) : defs);

/** Inputs to {@link buildSubAgentCharter}. */
export interface SubAgentCharterInput {
  readonly parentName: string;
  readonly parentTask: string;
  readonly childTask: string;
  readonly toolNames: readonly string[];
  readonly access: SubAgentToolAccess;
  /** True when the parent may send guidance to the child mid-run. */
  readonly steerable: boolean;
}

/**
 * The child's system-prompt block: it is a delegate, its answer goes to the
 * parent as a tool result, what it holds, what to do when blocked.
 * Keeps the `FINAL ANSWER:` protocol. Not byte-equal to
 * `SUB_AGENT_DIRECTIVE` (in agent-tool-adapter.ts); callers opt in, the directive stays the default.
 */
export const buildSubAgentCharter = (input: SubAgentCharterInput): string => {
  const tools = input.toolNames.length > 0 ? input.toolNames.join(", ") : "(none)";
  const scope =
    input.access === "read-only"
      ? "Your tools are read-only; you cannot change anything outside this run."
      : "Use side-effecting tools only when your task requires them.";
  const lines = [
    `You are a delegate of parent agent "${input.parentName}". Parent task: ${input.parentTask}`,
    `Your task: ${input.childTask}`,
    "Your final answer is returned to the parent as a tool result, not shown to a user. The parent cannot answer follow-up questions.",
    `Tools you hold: ${tools}. ${scope}`,
    "Do not perform side effects outside your task, and do not do the parent's synthesis or publishing.",
    "Use tools when they help; do not narrate. Include raw values (numbers, code, data) and their sources, not descriptions.",
    "Reply with FINAL ANSWER: <findings with raw values and sources>.",
    "Then add a `BLOCKED:` line naming anything you could not do and why (`BLOCKED: none` if nothing), and your confidence (low/medium/high).",
  ];
  if (input.steerable) {
    lines.push(
      "The parent may send you guidance mid-run. Follow it and prefer it over your earlier instructions.",
    );
  }
  return lines.join("\n");
};
