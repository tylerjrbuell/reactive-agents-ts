/**
 * Tool access and charter for delegated children, wired into the spawn path.
 *
 * The pure rules live in `@reactive-agents/tools` (`filterToolsByAccess`,
 * `buildSubAgentCharter`); this module decides how the runtime applies them:
 *
 *  - Access is `"inherit"` (default: the child keeps what it was offered) or
 *    `"read-only"` (only tools positively declared read-only). The developer
 *    default is `.withDynamicSubAgents({ tools: { access } })`; a spawn call's
 *    `access` can only tighten it, never loosen.
 *  - The filter is a {@link ToolGate} on tool names, so it narrows every tool
 *    source one way: built-ins, proxied parent MCP and custom tools, per-spawn
 *    `tools`. Kernel meta-tools and delegation tools always pass; a tool with
 *    no known definition is excluded (fails closed).
 *  - The child's system prompt opens with the charter (it is a delegate, what
 *    it holds, where its answer goes), then the parent-context block.
 */
import { META_TOOLS } from "@reactive-agents/core";
import {
  buildParentContextPrefix,
  buildSubAgentCharter,
  builtinTools,
  composeSubAgentDirectivePrompt,
  filterToolsByAccess,
  type ParentContext,
  type SubAgentCharterInput,
  type SubAgentToolAccess,
} from "@reactive-agents/tools";
import { DELEGATION_TOOL_NAMES } from "../../subagent-telemetry.js";
import { checkRequestedTools, type ToolGate } from "./sub-agent-delegation-policy.js";

export type { SubAgentToolAccess };

/** The `access` key a sub-agent config carries (`tools.access`, `agent.access`). */
export interface SubAgentAccessField {
  /** `"read-only"`: the child keeps only tools declared read-only. Default `"inherit"`. */
  readonly access?: SubAgentToolAccess;
}

type AccessDef = {
  readonly name: string;
  readonly mutatesExternalState?: boolean;
  readonly requiresApproval?: boolean;
};

/** A model- or file-supplied value as an access level; anything else is ignored. */
export const parseAccess = (raw: unknown): SubAgentToolAccess | undefined =>
  raw === "read-only" || raw === "inherit" ? raw : undefined;

/** The stricter of the developer default and a spawn call's request: read-only wins, never loosened. */
export const tightenAccess = (
  policy: SubAgentToolAccess | undefined,
  requested: SubAgentToolAccess | undefined,
): SubAgentToolAccess => (policy === "read-only" || requested === "read-only" ? "read-only" : "inherit");

const builtinDefs: ReadonlyArray<AccessDef> = builtinTools.map((t) => t.definition);

/**
 * The gate for an access level; `undefined` for `"inherit"` (restricts nothing,
 * so the default path is untouched). `defs` are the parent's listed tools; the
 * built-in definitions back them up, a listed definition wins by name.
 */
export const accessGate = (
  access: SubAgentToolAccess,
  defs: ReadonlyArray<AccessDef> = [],
): ToolGate | undefined => {
  if (access !== "read-only") return undefined;
  const byName = new Map<string, AccessDef>([...builtinDefs, ...defs].map((d) => [d.name, d]));
  const declared = [...byName.values()].map((d) => ({ ...d, requiresApproval: d.requiresApproval ?? false }));
  const keep = new Set(filterToolsByAccess(declared, access).map((d) => d.name));
  return (name) => META_TOOLS.has(name) || DELEGATION_TOOL_NAMES.has(name) || keep.has(name);
};

/** Both gates at once; `undefined` when neither restricts. */
export const allOf = (a: ToolGate | undefined, b: ToolGate | undefined): ToolGate | undefined =>
  a === undefined ? b : b === undefined ? a : (name) => a(name) && b(name);

/** The outcome of narrowing a spawn call's requested `tools`. */
export interface NarrowedTools {
  readonly granted: readonly string[];
  /** Text for the parent's model naming what was dropped and why. */
  readonly note?: string;
}

/**
 * Narrow requested tool names by the developer policy gate, then by the access
 * gate. Each step names what it dropped, so the parent's model learns why.
 */
export const narrowRequestedTools = (
  requested: readonly string[],
  policy: ToolGate | undefined,
  access: ToolGate | undefined,
): NarrowedTools => {
  const byPolicy = checkRequestedTools(requested, policy);
  const kept = access === undefined ? byPolicy.granted : byPolicy.granted.filter(access);
  const dropped = byPolicy.granted.filter((n) => !kept.includes(n));
  const accessNote =
    dropped.length === 0
      ? undefined
      : `Read-only sub-agent: not given ${dropped.join(", ")} (not declared read-only).` +
        (kept.length === 0 ? " None of the requested tools can be used; the sub-agent was not started." : "");
  return { granted: kept, note: [byPolicy.note, accessNote].filter((n) => n !== undefined).join(" ") || undefined };
};

/**
 * A fixed allowlist (`.withAgentTool` child) under an access level. A read-only
 * level that empties the list turns tools off: an empty allowlist would mean
 * "unrestricted". `dropped` names what the level removed.
 *
 * No fixed allowlist (`allowed` undefined) means the child holds its whole tool
 * universe, so a read-only level gates `universe` (the child's real tools)
 * instead of leaving it unrestricted. Without a `universe` it passes through.
 */
export const narrowAllowedByAccess = (
  allowed: readonly string[] | undefined,
  access: SubAgentToolAccess,
  universe?: Iterable<string>,
): { readonly allowed: readonly string[] | undefined; readonly toolsOff: boolean; readonly dropped: readonly string[] } => {
  const gate = accessGate(access);
  if (gate === undefined) return { allowed, toolsOff: false, dropped: [] };
  if (allowed === undefined) {
    if (universe === undefined) return { allowed, toolsOff: false, dropped: [] };
    const all = [...universe];
    const kept = all.filter(gate);
    return { allowed: kept, toolsOff: kept.length === 0, dropped: all.filter((n) => !kept.includes(n)) };
  }
  const kept = allowed.filter(gate);
  return { allowed: kept, toolsOff: kept.length === 0, dropped: allowed.filter((n) => !kept.includes(n)) };
};

/** The parent task is cut to this length, as in `buildParentContextPrefix`. */
const PARENT_TASK_CHARS = 200;

/** Inputs to {@link composeCharterPrompt}. */
export interface CharterPromptInput extends Omit<SubAgentCharterInput, "parentTask"> {
  /** The sub-agent config's own system prompt, appended last. */
  readonly configSystemPrompt?: string;
  readonly parentCtx?: ParentContext;
  /**
   * `true` (`.withDynamicSubAgents({ charter: true })`): the charter. Absent
   * or `false`: the pre-charter prompt, byte-identical (`SUB_AGENT_DIRECTIVE`,
   * parent-context block, config prompt). Opt-in: the ablation rejected the
   * charter as default-on (haiku -45pp, wiki/Experiments/2026-12-08-subagent-charter-ablation.md).
   */
  readonly charter?: boolean;
}

/**
 * The child's system prompt: charter, parent-context block, then the config's
 * own prompt. Replaces the bare directive; the `FINAL ANSWER:` protocol stays
 * inside the charter. The parent task is the parent context's task
 * description cut to the same 200 chars as the parent-context block; a
 * missing one reads as not stated.
 */
export const composeCharterPrompt = (input: CharterPromptInput): string =>
  input.charter !== true
    ? composeSubAgentDirectivePrompt(input.configSystemPrompt, input.parentCtx)
    : [
        buildSubAgentCharter({
          ...input,
          parentTask: input.parentCtx?.taskDescription?.slice(0, PARENT_TASK_CHARS) || "(not stated)",
        }),
        buildParentContextPrefix(input.parentCtx),
        input.configSystemPrompt ?? "",
      ]
        .filter((p) => p.length > 0)
        .join("\n\n");
