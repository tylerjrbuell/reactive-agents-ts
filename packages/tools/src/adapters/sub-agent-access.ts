/**
 * Sub-agent tool access and charter: which tools a delegated child may hold,
 * and the system-prompt block that tells it what it is.
 *
 * Pure functions. The runtime's spawn handler calls them; `@reactive-agents/tools`
 * owns the wording and the read-only rule so both have one home.
 */
import { isReadOnlyTool } from "../read-only.js";
import type { ToolDefinition } from "../types.js";
import { SUB_AGENT_DIRECTIVE } from "./agent-tool-adapter.js";

/**
 * Tool access for a delegated child.
 * - `"inherit"`: the child keeps every tool it was offered (default).
 * - `"read-only"`: only tools positively declared read-only; fails closed.
 */
export type SubAgentToolAccess = "inherit" | "read-only";

type AccessDef = Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval">;

/**
 * Filter tool definitions by sub-agent access. `"inherit"` returns all.
 * `"read-only"` keeps a tool only when {@link isReadOnlyTool} says it is
 * positively declared read-only (`mutatesExternalState: false`, no approval).
 * MCP tools get that declaration only from the operator (`readOnly`) or a
 * trusted `readOnlyHint: true` that is not contradicted by `destructiveHint`;
 * an unannotated tool is excluded, never guessed.
 */
export const filterToolsByAccess = <T extends AccessDef>(
  defs: ReadonlyArray<T>,
  access: SubAgentToolAccess,
): ReadonlyArray<T> => (access === "read-only" ? defs.filter(isReadOnlyTool) : defs);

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
 * {@link SUB_AGENT_DIRECTIVE}; callers opt in, the directive stays the default.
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
