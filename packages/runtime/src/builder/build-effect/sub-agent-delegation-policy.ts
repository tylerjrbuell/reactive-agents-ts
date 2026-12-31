/**
 * Developer policy for dynamic sub-agents: which model a child may run on and
 * which tools it may use. One home for the config shape
 * (`.withDynamicSubAgents({ model, allowedModels, tools })`, same keys in an
 * agent file's `dynamicSubAgents`) and the pure decisions the spawn path takes
 * from it. Opt-in: with no policy set every function here is a no-op, so the
 * default spawn behaviour is unchanged.
 *
 * Model: `model` is the default a child runs on (else the parent's);
 * `allowedModels` is the list the parent's LLM may pick from per spawn (the
 * check is `resolveSpawnModel` in `@reactive-agents/tools`).
 *
 * Tools: `deny` always wins; `allow` narrows what the parent permits (an empty
 * `allow` allows no tools); the parent LLM's per-spawn `tools` may only narrow
 * further, never widen. Kernel meta-tools (final-answer, recall, ...) are not
 * governed: a child always keeps the tools it needs to finish.
 */
import { META_TOOLS } from "@reactive-agents/core";
import {
  reportRequestedTools,
  resolveBuiltinSelection,
  type SubAgentResult,
  type SubAgentToolAccess,
} from "@reactive-agents/tools";
import { DELEGATION_TOOL_NAMES } from "../../subagent-telemetry.js";

/** Which tools a sub-agent may use. Deny always wins over allow. */
export interface SubAgentToolPolicy {
  /** Only these tools (toolset aliases like `web` expand as in `builtins`). Empty = none. */
  readonly allow?: readonly string[];
  /** Never these tools, even when `allow` or the parent's tool surface names them. */
  readonly deny?: readonly string[];
  /**
   * `"read-only"`: a child keeps only tools declared read-only, from every
   * source (sub-agent-access.ts). A spawn call's `access` can only tighten this.
   * Default `"inherit"`.
   */
  readonly access?: SubAgentToolAccess;
}

/** `.withDynamicSubAgents(options)`. */
export interface DynamicSubAgentOptions {
  /** Max iterations for spawned agents (default 4). */
  maxIterations?: number;
  /** Max recursion depth for nested spawning; setting it lets children delegate. */
  maxRecursionDepth?: number;
  /** Model a sub-agent runs on when the spawn call names none (default: the parent's). */
  model?: string;
  /** Models the parent's LLM may choose per spawn. Unset: the LLM cannot choose. */
  allowedModels?: readonly string[];
  /** Tool access for sub-agents. */
  tools?: SubAgentToolPolicy;
  /**
   * Open each child's system prompt with the delegate charter (default `false`,
   * opt-in: the ablation rejected it as default-on). Absent or `false` keeps the
   * bare sub-agent directive, byte-identical to before the charter existed.
   * Applies to `spawn-agent(s)` and `.withAgentTool()` children.
   */
  charter?: boolean;
  /**
   * Tool timeout in ms for a blocking `spawn-agent` / `spawn-agents` call, for
   * the parent and for nested children. Unset (or non-positive / non-finite):
   * the tools defaults apply (600s `spawn-agent`, 900s `spawn-agents`).
   */
  timeoutMs?: number;
  /**
   * Max concurrent background sub-agents per run. Unset: defaults to 2 on local
   * tier / ollama and 6 on non-local tiers.
   */
  maxConcurrentBackground?: number;
}

/** True when a name is permitted by the policy. */
export type ToolGate = (name: string) => boolean;

const expand = (names: readonly string[]): ReadonlySet<string> =>
  new Set([...names, ...resolveBuiltinSelection([...names]).names]);

/** The permit check for a policy; `undefined` when the policy restricts nothing. */
export const toolPolicyGate = (policy: SubAgentToolPolicy | undefined): ToolGate | undefined => {
  if (policy === undefined) return undefined;
  const hasAllow = policy.allow !== undefined;
  const hasDeny = (policy.deny?.length ?? 0) > 0;
  if (!hasAllow && !hasDeny) return undefined;
  const allow = hasAllow ? expand(policy.allow ?? []) : undefined;
  const deny = expand(policy.deny ?? []);
  return (name) => META_TOOLS.has(name) || (!deny.has(name) && (allow === undefined || allow.has(name)));
};

/**
 * Drop delegation tools (`spawn-agent`, `spawn-agents`) from a requested list
 * when the child has not been given them. A child told to call a tool that is
 * not registered fails with "Tool not found" (issue #302); the note tells the
 * parent's model why the name was dropped.
 */
export const dropUnregisteredDelegation = (
  requested: readonly string[],
  registered: readonly string[],
): { readonly tools: readonly string[]; readonly note?: string } => {
  const have = new Set(registered);
  const dropped = requested.filter((n) => DELEGATION_TOOL_NAMES.has(n) && !have.has(n));
  if (dropped.length === 0) return { tools: requested };
  return {
    tools: requested.filter((n) => !dropped.includes(n)),
    note:
      `Delegation tool${dropped.length === 1 ? "" : "s"} not available to this sub-agent: ${[...new Set(dropped)].join(", ")}. ` +
      `It cannot spawn further sub-agents.`,
  };
};

/** The outcome of checking a spawn call's requested `tools` against the policy. */
export interface RequestedToolsCheck {
  readonly granted: readonly string[];
  /** Text for the parent's model naming what the policy dropped. */
  readonly note?: string;
  /** Tools were requested and the policy permits none of them. */
  readonly allUnavailable: boolean;
}

/** Check requested tool names against the policy (narrow only, never widen). */
export const checkRequestedTools = (
  requested: readonly string[],
  gate: ToolGate | undefined,
): RequestedToolsCheck => {
  if (gate === undefined) return { granted: requested, allUnavailable: false };
  const report = reportRequestedTools(requested, requested.filter(gate));
  return { granted: report.granted, note: report.note, allUnavailable: report.allUnavailable };
};

/**
 * The child's allowlist under a policy when the spawn call named no `tools`.
 * `baseline` is what it would have had without a policy (`undefined` = no list:
 * the proxied parent tools plus its own spawn tools are all it has). Returns
 * the permitted names; empty means the child gets no tools at all.
 */
export const policyChildAllowed = (
  baseline: readonly string[] | undefined,
  registrable: readonly string[],
  gate: ToolGate,
): readonly string[] => (baseline ?? registrable).filter(gate);

/** Append a note for the parent's model to a sub-agent result's summary. */
export const withNote = (result: SubAgentResult, note: string | undefined): SubAgentResult =>
  note === undefined ? result : { ...result, summary: `${result.summary}\n[${note}]` };

/** The result for a spawn that was refused before any child started. */
export const refusedSpawnResult = (subAgentName: string, summary: string): SubAgentResult => ({
  subAgentName,
  success: false,
  summary,
  tokensUsed: 0,
  stepsCompleted: 0,
  completionStatus: "failed",
});
