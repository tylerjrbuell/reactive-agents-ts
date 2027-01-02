/**
 * sub-agent-tool-surface.ts: which tools a spawned sub-agent is given.
 *
 * Moved out of `sub-agent-executor.ts` as one cohesive step. From the parent's
 * proxied tool definitions, the spawn call's `tools` request, the developer
 * tool policy and the access level it resolves the child's final allowlist
 * (`childAllowed`), its required tools and whether it runs with tools off, or a
 * refusal when the request leaves nothing usable. Names are resolved against
 * the tools the child will really have (`umami_get_x` to `umami/get_x`) before
 * they become its allowlist; the parent's per-spawn `tools` can only narrow;
 * with no `tools` the child inherits the parent's tool surface (allowed, never
 * required); a policy that leaves nothing runs the child with tools off (an
 * empty allowlist would mean "unrestricted").
 */
import { Effect } from "effect";
import { META_TOOLS } from "@reactive-agents/core";
import { BUILTIN_TOOL_NAMES, matchesAllowedTool, type ToolDefinition, type SubAgentResult } from "@reactive-agents/tools";
import { DELEGATION_TOOL_NAMES } from "../../subagent-telemetry.js";
import type { LightRuntimeOptions } from "../../runtime.js";
import { isReadOnlyAccessDef, narrowRequestedTools, type SubAgentToolAccess } from "./sub-agent-access.js";
import {
  dropUnregisteredDelegation,
  policyChildAllowed,
  refusedSpawnResult,
  type ToolGate,
} from "./sub-agent-delegation-policy.js";
import {
  inheritedBuiltinNames,
  inheritedChildAllowedTools,
  type ParentToolSurface,
} from "./sub-agent-inherited-tools.js";
import {
  invalidSubAgentToolsResult,
  resolveSubAgentToolNames,
  unresolvedSubAgentToolsResult,
  type SubAgentToolResolution,
} from "./sub-agent-tool-names.js";

/** Tool definition proxied from the parent's ToolService (MCP or the parent's own tools). */
export type ParentMcpToolDef = ToolDefinition;

/** What {@link resolveChildToolSurface} needs; all of it is known before the child runtime is built. */
export interface ChildToolSurfaceInput {
  /** The spawn call: the task text (relevance scoping), the child's name and the requested `tools`. */
  readonly task: {
    readonly task: string;
    readonly name: string;
    readonly tools?: readonly string[];
    readonly isContinuation?: boolean;
  };
  readonly toolsMod: {
    readonly computeEffectiveTools: typeof import("@reactive-agents/tools").computeEffectiveTools;
    readonly ALWAYS_INCLUDE_TOOLS: typeof import("@reactive-agents/tools").ALWAYS_INCLUDE_TOOLS;
  };
  readonly parentToolSurface: ParentToolSurface | undefined;
  /** Parent MCP tools plus the parent's own inheritable tools. */
  readonly proxiedToolDefs: readonly ParentMcpToolDef[];
  readonly parentMcpToolDefs: readonly ParentMcpToolDef[];
  readonly parentOwnToolDefs: readonly ParentMcpToolDef[];
  /** False while MCP servers are configured but their tools could not be listed: names pass through. */
  readonly childToolNamesKnown: boolean;
  /** The developer tool policy gate and the access gate; `gate` is both (undefined = neither restricts). */
  readonly policyGate: ToolGate | undefined;
  readonly readOnlyGate: ToolGate | undefined;
  readonly gate: ToolGate | undefined;
  /** Proxied tools the policy permits, and the MCP subset of them. */
  readonly proxyToRegister: readonly ParentMcpToolDef[];
  readonly scopedMcpDefs: readonly ParentMcpToolDef[];
  /** Delegation tools the child is really given (empty unless nesting is open). */
  readonly childSpawnToolNames: readonly string[];
}

/** The child's resolved tool surface. */
export interface ChildToolSurface {
  readonly toolResolution: SubAgentToolResolution | undefined;
  /** Notes naming what the policy or access level dropped from the request; told to the parent's model. */
  readonly requestNote: string | undefined;
  /** The child's allowlist; undefined = unrestricted. */
  readonly childAllowed: LightRuntimeOptions["allowedTools"];
  /** True when the policy left the child no tool: run it with tools off. */
  readonly childHasNoTools: boolean;
  readonly subRequiredTools: LightRuntimeOptions["requiredTools"];
}

/** Either a refusal (nothing starts) or the resolved surface. */
export type ChildToolSurfaceOutcome =
  | { readonly refused: SubAgentResult }
  | { readonly refused?: undefined; readonly surface: ChildToolSurface };

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * True when `text` explicitly negates or replaces `toolName` (e.g.
 * `"not the airbnb MCP server"`, `"instead of airbnb"`, `"do not use airbnb"`). Pure.
 */
export const isToolNegatedInText = (text: string, toolName: string): boolean => {
  const lower = text.toLowerCase();
  const idents = new Set<string>([toolName.toLowerCase()]);
  const slash = toolName.indexOf("/");
  if (slash > 0) {
    idents.add(toolName.slice(0, slash).toLowerCase());
    idents.add(toolName.slice(slash + 1).toLowerCase());
  }
  for (const ident of idents) {
    if (ident.length < 2) continue;
    const flex = escapeRegex(ident).replace(/[-_]/g, "[-_\\s]+");
    const negRe = new RegExp(
      `\\b(?:not|do\\s+not\\s+use|don't\\s+use|never\\s+use|avoid(?:\\s+using)?|skip|without(?:\\s+using)?|instead\\s+of(?:\\s+using)?|rather\\s+than(?:\\s+using)?)\\s+(?:the\\s+)?${flex}\\b`,
      "i",
    );
    if (negRe.test(lower)) return true;
  }
  return false;
};

/**
 * True when `task` mentions `toolName` only conditionally, as a fallback, or negated
 * (e.g. `"if available"`, `"if unavailable or fails, fall back to ..."`, `"not the X MCP server"`),
 * so it must never be promoted into a hard `requiredTools` requirement. Pure.
 */
export const isToolConditionalOrNegatedInTask = (task: string, toolName: string): boolean => {
  if (isToolNegatedInText(task, toolName)) return true;
  const lower = task.toLowerCase();
  const idents = new Set<string>([toolName.toLowerCase()]);
  const slash = toolName.indexOf("/");
  if (slash > 0) {
    idents.add(toolName.slice(0, slash).toLowerCase());
    idents.add(toolName.slice(slash + 1).toLowerCase());
  }
  const condAfter =
    "(?:if\\s+available|if\\s+possible|if\\s+present|if\\s+working|if\\s+it\\s+works|if\\s+unavailable|if\\s+it\\s+fails|or\\s+fall\\s*back|fall\\s*back|fallback|optionally|as\\s+a\\s+fallback|when\\s+available)";
  const condBefore =
    "(?:if\\s+available|if\\s+possible|if\\s+unavailable|if\\s+\\S+\\s+fails|fall\\s*back\\s+to|fallback\\s+to|otherwise\\s+use|or\\s+else\\s+use|optionally\\s+use|try\\s+using|as\\s+a\\s+fallback)";
  for (const ident of idents) {
    if (ident.length < 2) continue;
    const flex = escapeRegex(ident).replace(/[-_]/g, "[-_\\s]+");
    const afterRe = new RegExp(`\\b${flex}\\b[^.!?\\n]{0,60}\\b${condAfter}\\b`, "i");
    const beforeRe = new RegExp(`\\b${condBefore}\\b[^.!?\\n]{0,60}\\b${flex}\\b`, "i");
    if (afterRe.test(lower) || beforeRe.test(lower)) return true;
  }
  return false;
};

/**
 * Filter parent-proxied tool definitions registered onto a child's `ToolService`.
 *
 * Zero-inheritance MCP scoping:
 * - Without explicit `tools` on spawn, parent-hydrated MCP tools are never
 *   auto-registered onto Turn 0 (the child starts with core tools plus
 *   `load_mcp_server` / `discover-tools` and loads MCP servers on demand).
 * - When `childAllowed` is set, proxied tools strictly filter to `childAllowed`
 *   so sibling MCP servers never leak onto the child's `ToolService`.
 */
export const selectProxiedToolsForChild = (args: {
  readonly proxyToRegister: readonly ParentMcpToolDef[];
  readonly explicitTools: readonly string[] | undefined;
  readonly childAllowed: readonly string[] | undefined;
  readonly access?: SubAgentToolAccess;
}): readonly ParentMcpToolDef[] => {
  const { proxyToRegister, explicitTools, childAllowed, access } = args;
  const hasExplicitTools = explicitTools !== undefined && explicitTools.length > 0;
  return proxyToRegister.filter((def) => {
    if (access === "read-only" && !isReadOnlyAccessDef(def)) return false;
    const isMcp = def.source === "mcp" || def.name.includes("/");
    if (isMcp) {
      if (!hasExplicitTools) return false;
      if (childAllowed !== undefined) return matchesAllowedTool(def.name, childAllowed);
      return true;
    }
    if (childAllowed !== undefined) return matchesAllowedTool(def.name, childAllowed);
    return true;
  });
};

/** Resolve the child's tool surface. Never fails; a request that leaves no usable tool is a `refused` outcome. */
export const resolveChildToolSurface = (
  input: ChildToolSurfaceInput,
): Effect.Effect<ChildToolSurfaceOutcome> =>
  Effect.gen(function* () {
    const {
      task: t,
      toolsMod,
      parentToolSurface,
      proxiedToolDefs,
      parentMcpToolDefs,
      parentOwnToolDefs,
      childToolNamesKnown,
      policyGate,
      readOnlyGate,
      gate,
      proxyToRegister,
      scopedMcpDefs,
      childSpawnToolNames,
    } = input;

    // Compute the parent's monotonic delegatable tool universe: builtins
    // permitted by `parentToolSurface` (all builtins when the parent set
    // neither `allowedTools` nor `builtins`), proxied parent/MCP tools, and
    // any delegation tools registered for this child.
    const allowedBuiltins: Iterable<string> =
      parentToolSurface !== undefined &&
      (parentToolSurface.allowedTools !== undefined || parentToolSurface.builtins !== undefined)
        ? inheritedBuiltinNames(parentToolSurface)
        : BUILTIN_TOOL_NAMES;
    const proxiedNames = proxiedToolDefs.map((m) => m.name);
    // Include DELEGATION_TOOL_NAMES in resolutionUniverse so unregistered
    // delegation requests produce the specific delegation refusal note below,
    // while `validDelegatable` lists only tools this child is actually allowed.
    const resolutionUniverse = new Set<string>([
      ...allowedBuiltins,
      ...proxiedNames,
      ...childSpawnToolNames,
      ...DELEGATION_TOOL_NAMES,
      ...META_TOOLS,
      ...toolsMod.ALWAYS_INCLUDE_TOOLS,
    ]);
    const validDelegatable = new Set<string>(
      [...allowedBuiltins, ...proxiedNames, ...childSpawnToolNames].filter(
        (n) => !META_TOOLS.has(n) && (gate === undefined || gate(n)),
      ),
    );

    // Resolve the requested names against the parent's monotonic universe
    // (`umami_get_website_stats` → `umami/get_website_stats`) before they
    // become its allowlist and required tools. Any unknown or parent-disallowed
    // tool fails fast before spawning with an explicit bounded list of valid
    // delegatable parent tools.
    // Omitted or empty `tools` both mean "no explicit tool list" (zero-inheritance
    // MCP scoping: 0 parent MCP tools on Turn 0, while policy/read-only gates still apply).
    const hasExplicitTools = t.tools !== undefined && t.tools.length > 0;
    const toolResolution =
      hasExplicitTools && childToolNamesKnown
        ? resolveSubAgentToolNames(t.tools!, resolutionUniverse)
        : undefined;
    if (toolResolution && toolResolution.unresolved.length > 0) {
      return {
        refused:
          toolResolution.tools.length === 0
            ? unresolvedSubAgentToolsResult(t.name, toolResolution, validDelegatable)
            : invalidSubAgentToolsResult(t.name, toolResolution.unresolved, validDelegatable),
      };
    }

    // The parent's per-spawn `tools` can only narrow: check unregistered
    // delegation tools and policy / read-only gates. Any explicitly named
    // (non-prefix-expanded) tool that is disallowed fails fast before spawning
    // with the reason and valid delegatable tools.
    const requestedTools = hasExplicitTools ? (toolResolution?.tools ?? t.tools) : undefined;
    const delegation =
      requestedTools !== undefined
        ? dropUnregisteredDelegation(requestedTools, childSpawnToolNames)
        : undefined;
    const policyCheck =
      delegation !== undefined ? narrowRequestedTools(delegation.tools, policyGate, readOnlyGate) : undefined;
    const requestNote = [delegation?.note, policyCheck?.note].filter((n) => n !== undefined).join(" ") || undefined;
    const prefixExpanded = new Set<string>(toolResolution?.expandedFromPrefix ?? []);
    if (requestedTools !== undefined && requestedTools.length > 0 && policyCheck !== undefined) {
      const grantedSet = new Set(policyCheck.granted);
      const droppedExplicit = requestedTools.filter(
        (n) => !grantedSet.has(n) && !prefixExpanded.has(n),
      );
      if (droppedExplicit.length > 0) {
        return {
          refused: invalidSubAgentToolsResult(t.name, droppedExplicit, validDelegatable, requestNote),
        };
      }
      if (policyCheck.granted.length === 0) {
        return {
          refused: refusedSpawnResult(
            t.name,
            `Sub-agent not started: none of the requested tools can be used. ${requestNote ?? ""}`.trim(),
          ),
        };
      }
    }
    const grantedTools = policyCheck?.granted;

    // Zero-inheritance MCP scoping: when no explicit `tools` list was given, do
    // NOT auto-inherit parent-hydrated MCP tools onto Turn 0. The child keeps
    // non-MCP inherited tools plus `load_mcp_server` / `discover-tools` to load
    // MCP servers on demand.
    const subAllowed = toolsMod.computeEffectiveTools(grantedTools);
    void scopedMcpDefs;
    void parentMcpToolDefs;

    // subRequiredTools must exclude ALWAYS_INCLUDE_TOOLS (e.g. recall), tools
    // expanded from an MCP server prefix (`<server>` / `<server>/*`), and tools
    // mentioned conditionally/as fallback/negated in task prose.
    const alwaysIncluded = new Set<string>(toolsMod.ALWAYS_INCLUDE_TOOLS);
    const subRequiredToolNames =
      !hasExplicitTools
        ? []
        : (subAllowed?.filter(
            (tn) =>
              !alwaysIncluded.has(tn) &&
              !prefixExpanded.has(tn) &&
              !isToolConditionalOrNegatedInTask(t.task, tn),
          ) ?? []);

    // No `tools` on the spawn call ⇒ the child inherits the parent's non-MCP
    // tool surface (allowed, never required). An explicit list narrows instead.
    const inheritedAllowed =
      !hasExplicitTools && parentToolSurface !== undefined
        ? inheritedChildAllowedTools({
            scoped: subAllowed,
            mcpNames: [],
            inherited: [
              ...inheritedBuiltinNames(parentToolSurface),
              ...parentOwnToolDefs.map((m) => m.name),
            ],
          })
        : subAllowed;
    // Policy narrows the inherited non-MCP surface (an explicit `tools` list
    // was already checked above). A policy that leaves nothing runs the child
    // with tools off: an empty allowlist would mean "unrestricted".
    const nonMcpProxyNames = proxyToRegister
      .filter((m) => m.source !== "mcp" && !m.name.includes("/"))
      .map((m) => m.name);
    const policyAllowed =
      gate !== undefined && !hasExplicitTools
        ? policyChildAllowed(
            inheritedAllowed,
            [...nonMcpProxyNames, ...childSpawnToolNames],
            gate,
          )
        : undefined;
    const childHasNoTools = policyAllowed !== undefined && policyAllowed.length === 0;
    const childAllowed = policyAllowed !== undefined && !childHasNoTools ? policyAllowed : inheritedAllowed;
    const subRequiredTools =
      subRequiredToolNames.length > 0 && !childHasNoTools
        ? { tools: subRequiredToolNames, adaptive: false, maxRetries: 2 }
        : undefined;
    return { surface: { toolResolution, requestNote, childAllowed, childHasNoTools, subRequiredTools } };
  });
