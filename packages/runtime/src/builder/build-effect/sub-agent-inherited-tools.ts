/**
 * The tools a `spawn-agent` child inherits from its parent.
 *
 * The spawn tool tells the model the child "inherits all parent capabilities"
 * and that `tools` defaults to "all parent tools". Until 2026-12-01 the child
 * got none of them. Built-ins are opt-in per agent, the child's light runtime
 * had no opt-in, and parent tools that are neither built-in nor MCP (custom
 * tools, the terminal `shell-execute`) were never proxied. A child spawned
 * without `tools` started with meta tools only (runs 01M7TDTVQ1, 01M7TDWKV9:
 * `visible: ["activate-skill"]`) and could only abstain.
 *
 * The rule: a child inherits exactly what the parent may use. With a parent
 * `allowedTools` list, that list. Without one, the parent's `builtins` opt-in
 * plus every tool the parent registered. Never inherited: meta tools (the
 * child has its own), delegation tools (delegation stays flat unless
 * `maxRecursionDepth` opts in), and `request_user_input` (the child's ask-user
 * rail is its own). An explicit `tools` list on the spawn call still narrows.
 */
import { META_TOOLS } from "@reactive-agents/core";
import {
  BUILTIN_TOOL_NAMES,
  REQUEST_USER_INPUT_TOOL_NAME,
  matchesAllowedTool,
  resolveBuiltinSelection,
} from "@reactive-agents/tools";
import { DELEGATION_TOOL_NAMES } from "../../subagent-telemetry.js";
import { builtinsAsList } from "../builtins-option.js";
import type { ToolsOptions } from "../types.js";
import type { SubAgentToolPolicy, ToolGate } from "./sub-agent-delegation-policy.js";

/** The parent's tool configuration a spawned child inherits from. */
export interface ParentToolSurface {
  /** Parent `.withTools({ allowedTools })`: a hard restriction when set. */
  readonly allowedTools?: readonly string[];
  /** Parent `.withTools({ builtins })` opt-in. */
  readonly builtins?: ToolsOptions["builtins"];
  /** Parent `.withAgentTool` names: delegation tools, never inherited. */
  readonly agentToolNames?: readonly string[];
  /** Parent `.withTools({ focusedTools })`: short-horizon Turn-0 visible subset. */
  readonly focusedTools?: readonly string[];
}

/** A tool the parent's ToolService lists. */
export interface ParentListedTool {
  readonly name: string;
  readonly source?: string;
}

/** Names the parent's `allowedTools` permits, aliases expanded; `undefined` = no restriction. */
const allowedSet = (surface: ParentToolSurface): ReadonlySet<string> | undefined => {
  const allowed = surface.allowedTools;
  if (allowed === undefined) return undefined;
  const own = new Set(surface.agentToolNames ?? []);
  return new Set([...allowed, ...resolveBuiltinSelection(allowed.filter((n) => !own.has(n))).names]);
};

/**
 * The built-ins the parent may use, so the child may too. The child registers
 * built-ins itself; these names only have to reach its allowlist. Pure.
 */
export const inheritedBuiltinNames = (surface: ParentToolSurface): readonly string[] => {
  const allowed = allowedSet(surface);
  if (allowed !== undefined) return [...BUILTIN_TOOL_NAMES].filter((n) => allowed.has(n));
  const opted = builtinsAsList(surface.builtins);
  if (opted === true) return [...BUILTIN_TOOL_NAMES];
  if (!Array.isArray(opted)) return [];
  return [...resolveBuiltinSelection(opted).names].filter((n) => BUILTIN_TOOL_NAMES.has(n));
};

/**
 * The parent tools the child lacks and must reach through the parent's
 * ToolService: neither built-in nor MCP (MCP tools are proxied separately), not
 * meta, not delegation, not ask-user, and permitted by the parent. Pure.
 */
export const inheritableParentTools = <T extends ParentListedTool>(
  listed: readonly T[],
  surface: ParentToolSurface,
): T[] => {
  const allowed = allowedSet(surface);
  const delegation = new Set(surface.agentToolNames ?? []);
  return listed.filter(
    (d) =>
      d.source !== "mcp" &&
      !d.name.includes("/") &&
      !BUILTIN_TOOL_NAMES.has(d.name) &&
      !META_TOOLS.has(d.name) &&
      !DELEGATION_TOOL_NAMES.has(d.name) &&
      !delegation.has(d.name) &&
      d.name !== REQUEST_USER_INPUT_TOOL_NAME &&
      (allowed === undefined || allowed.has(d.name)),
  );
};

/**
 * The child's allowlist when the spawn call gave no `tools`. Nothing inherited:
 * `scoped` unchanged. Otherwise keep explicitly scoped tools (if any) plus the
 * child's non-MCP inherited tools — parent-hydrated MCP tools are never
 * auto-inherited onto Turn 0 (zero-inheritance MCP scoping). Pure.
 */
export const inheritedChildAllowedTools = (args: {
  readonly scoped: readonly string[] | undefined;
  readonly mcpNames: readonly string[];
  readonly inherited: readonly string[];
}): readonly string[] | undefined => {
  if (args.inherited.length === 0) return args.scoped;
  const base = args.scoped !== undefined && args.scoped.length > 0 ? args.scoped : [];
  return [...new Set([...base, ...args.inherited])];
};

/**
 * The child's short-horizon focused tool surface inherited from the parent.
 *
 * When the spawn call specifies an explicit `tools` list, the parent has
 * already narrowed the child intentionally, so return `undefined` (never hide
 * tools the parent explicitly asked this child to use). When the parent has no
 * `focusedTools` (or an empty list), return `undefined` to preserve existing
 * behavior. Otherwise intersect `parentSurface.focusedTools` with
 * `childAllowed` (when set) and return the deduplicated non-empty list, or
 * `undefined` if the intersection is empty. Pure.
 */
export const inheritedChildFocusedTools = (args: {
  readonly parentSurface: ParentToolSurface | undefined;
  readonly childAllowed: readonly string[] | undefined;
  readonly explicitTools: readonly string[] | undefined;
}): readonly string[] | undefined => {
  if (args.explicitTools !== undefined && args.explicitTools.length > 0) return undefined;
  const parentFocused = args.parentSurface?.focusedTools;
  if (parentFocused === undefined || parentFocused.length === 0) return undefined;
  // Zero-inheritance MCP scoping: never leak MCP tool names via focusedTools when
  // the spawn call did not explicitly request tools.
  const nonMcpFocused = parentFocused.filter((t) => !t.includes("/"));
  const filtered = [
    ...new Set(
      args.childAllowed !== undefined
        ? nonMcpFocused.filter((t) => matchesAllowedTool(t, args.childAllowed!))
        : nonMcpFocused,
    ),
  ];
  return filtered.length > 0 ? filtered : undefined;
};

/**
 * Whether the parent's `allowedTools` ceiling permits a concrete MCP tool (`<server>/<tool>`).
 * Absent `allowedTools` means no restriction. Pure.
 */
export const parentAllowsMcpTool = (
  toolName: string,
  surface: ParentToolSurface | undefined,
): boolean => {
  const allowed = surface?.allowedTools;
  if (allowed === undefined) return true;
  return matchesAllowedTool(toolName, allowed);
};

/**
 * Whether the parent's `allowedTools` ceiling permits at least one tool on `serverName`.
 * Used before hydrating a lazy MCP server so disallowed servers are never connected. Pure.
 */
export const parentAllowsMcpServer = (
  serverName: string,
  surface: ParentToolSurface | undefined,
): boolean => {
  const allowed = surface?.allowedTools;
  if (allowed === undefined) return true;
  const prefix = `${serverName}/`;
  return allowed.some((entry) => entry === `${serverName}/*` || entry.startsWith(prefix));
};

const matchesPolicyMcpEntry = (toolName: string, entries: readonly string[]): boolean => {
  if (matchesAllowedTool(toolName, entries)) return true;
  const slash = toolName.indexOf("/");
  if (slash > 0) {
    const server = toolName.slice(0, slash);
    if (entries.includes(server)) return true;
  }
  return false;
};

/**
 * Extend `toolPolicyGate(policy)` so MCP server patterns (`<server>` and `<server>/*`)
 * apply to `policy.allow` and `policy.deny` while keeping all non-MCP checks identical
 * to `baseGate`. Deny always wins over allow. Pure.
 */
export const mcpAwarePolicyGate = (
  baseGate: ToolGate | undefined,
  policy: SubAgentToolPolicy | undefined,
): ToolGate | undefined => {
  if (baseGate === undefined || policy === undefined) return baseGate;
  const allowEntries = policy.allow;
  const denyEntries = policy.deny ?? [];
  return (name) => {
    if (META_TOOLS.has(name)) return true;
    if (!name.includes("/")) return baseGate(name);
    if (denyEntries.length > 0 && matchesPolicyMcpEntry(name, denyEntries)) return false;
    if (allowEntries === undefined) return baseGate(name);
    return baseGate(name) || matchesPolicyMcpEntry(name, allowEntries);
  };
};

/**
 * Whether `subAgentToolPolicy` allows at least one tool on `serverName`.
 * Used before hydrating a lazy MCP server so denied servers are never connected. Pure.
 */
export const policyAllowsMcpServer = (
  serverName: string,
  policy: SubAgentToolPolicy | undefined,
): boolean => {
  if (policy === undefined) return true;
  const deny = policy.deny ?? [];
  if (deny.includes(serverName) || deny.includes(`${serverName}/*`)) return false;
  if (policy.allow === undefined) return true;
  const prefix = `${serverName}/`;
  return policy.allow.some(
    (entry) =>
      entry === serverName ||
      entry === `${serverName}/*` ||
      (entry.startsWith(prefix) && !deny.includes(entry)),
  );
};
