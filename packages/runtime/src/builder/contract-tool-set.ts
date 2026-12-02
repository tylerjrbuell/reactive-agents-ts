/**
 * Compute the statically-knowable set of tool names a built agent will expose
 * to the LLM, for build-time TaskContract validation (realization-plan P2 /
 * Drift S7). Pure function over the builder's tool-related fields.
 *
 * MIRRORS the runtime's real base-schema assembly at
 * `engine/phases/agent-loop/setup/tool-schemas.ts` (`prepareReasoningToolSchemas`,
 * the builtins-opt-in + allowedTools filter steps). Specifically: built-ins are
 * registered but excluded from the base schema UNLESS opted in via `builtins`,
 * OR named in `allowedTools` / `requiredTools` (those always pass — see
 * tool-schemas.ts:99-102). Custom tools and the terminal `shell-execute` tool
 * are always in the base schema. Then `allowedTools`, when set, restricts the
 * surviving set to that allowlist (tool-schemas.ts:148-152). `focusedTools` is
 * prompt-soft-guidance only and does not change the exposed set.
 *
 * Statically-knowable sources:
 *   - custom tools: `toolsOptions.tools[].definition.name`
 *   - opted-in builtins: `toolsOptions.builtins` (`true` → all canonical
 *     `BUILTIN_TOOL_NAMES`; `string[]` → that subset) ∪ any builtin named in
 *     `allowedTools` / `requiredTools`
 *   - `shell-execute` when `toolsOptions.terminal` is set, or when a shell
 *     preset / removed CLI name selects a scoped shell (`builtinSelectionFor`)
 *
 * KNOWN HOLE / conservative approximation: MCP-server tools are NOT included —
 * their names are discovered when buildEffect connects, after build-time
 * validation runs. Callers pass `hasMcpServers` to `validateTaskContract` so a
 * missing `required` tool is downgraded to a warning when MCP is configured
 * (cannot verify statically). The set may also UNDER-count meta/conductor
 * tools (`recall`, `find`, `final-answer`, `spawn-agent`), which task contracts
 * do not declare. The builtins×allowedTools interaction is mirrored exactly to
 * avoid spurious "required tool missing" failures on valid non-MCP agents.
 */

import { BUILTIN_TOOL_NAMES, resolveBuiltinNames, shellExecuteTool } from "@reactive-agents/tools";
import type { TaskContract } from "@reactive-agents/core";
import type { ToolsOptions } from "./types.js";
import {
  builtinsAsList,
  builtinSelectionFor,
  builtinsFixHint,
  ownToolNames,
} from "./builtins-option.js";
import { resolveToolNameList } from "../tool-name-resolution.js";

/**
 * The contract with each `required` / `available` tool name resolved like
 * `requiredTools` (`gh-cli` -> `shell-execute`; one entry per resolved tool),
 * so the build-time exposure check reads names the way the run does. The
 * agent's own tool names (`own`) stay literal; `forbidden` entries are
 * unchanged.
 */
export function resolveContractToolNames(
  contract: TaskContract,
  own: ReadonlySet<string>,
): TaskContract {
  return {
    ...contract,
    tools: contract.tools.flatMap((t): Array<TaskContract["tools"][number]> =>
      t.kind === "forbidden"
        ? [t]
        : (resolveToolNameList([t.name], own) ?? []).map((name) => ({ ...t, name })),
    ),
  };
}

export function computeExposedToolNames(
  toolsOptions: ToolsOptions | undefined,
  requiredTools?: readonly string[],
): string[] {
  const names = new Set<string>();

  // Custom tools — always in the base schema.
  for (const t of toolsOptions?.tools ?? []) {
    if (t.definition?.name) names.add(t.definition.name);
  }

  // Built-ins opt-in (mirrors tool-schemas.ts:91-108). allowedTools and
  // requiredTools entries always opt a built-in in, even without `builtins`.
  // Both lists resolve like the runtime config does (`resolveToolNameList`):
  // `allowedTools: ["gh-cli"]` means `shell-execute`.
  const own = ownToolNames(toolsOptions);
  const allowed = resolveToolNameList(toolsOptions?.allowedTools, own);
  const builtins = builtinsAsList(toolsOptions?.builtins);
  const optedInBuiltins = new Set<string>();
  if (builtins === true) {
    for (const n of BUILTIN_TOOL_NAMES) optedInBuiltins.add(n);
  } else if (Array.isArray(builtins)) {
    for (const n of resolveBuiltinNames(builtins)) optedInBuiltins.add(n);
  }
  for (const n of allowed ?? []) optedInBuiltins.add(n);
  for (const n of resolveToolNameList(requiredTools, own) ?? []) optedInBuiltins.add(n);
  for (const n of optedInBuiltins) {
    if (BUILTIN_TOOL_NAMES.has(n)) names.add(n);
  }

  // shell-execute: the terminal tool, or the scoped shell a preset
  // (`builtins: ["git"]`) or removed CLI name (`gh-cli`) registers.
  const hasShellPreset = builtinSelectionFor(toolsOptions, requiredTools).shellPrograms.length > 0;
  if (toolsOptions?.terminal || hasShellPreset) names.add(shellExecuteTool.name);

  // allowedTools, when set, restricts the surviving set to the allowlist
  // (mirrors tool-schemas.ts:148-152). Names in allowedTools that survived the
  // builtins step (or are custom/terminal) stay; everything else is removed.
  if (allowed && allowed.length > 0) {
    const allowSet = new Set(allowed);
    for (const n of [...names]) {
      if (!allowSet.has(n)) names.delete(n);
    }
  }

  return [...names];
}

/** What the build knows about an agent's tools that do work (not meta tools). */
export interface CapabilitySurfaceInput {
  readonly toolsOptions: ToolsOptions | undefined;
  readonly requiredTools: readonly string[] | undefined;
  readonly hasMcpServers: boolean;
  readonly hasAgentTools: boolean;
  readonly hasDocuments: boolean;
}

/**
 * Whether the agent has at least one tool that does work (custom, MCP, sub-agent,
 * terminal, permitted built-in, or documents via `find`). The one definition
 * shared by the no-capability-tools build notice and `chat()`'s default
 * tool-loop routing. MCP servers count without inspection (names are known only
 * after connect). Pure.
 */
export function hasCapabilityTools(input: CapabilitySurfaceInput): boolean {
  if (input.hasMcpServers || input.hasAgentTools || input.hasDocuments) return true;
  return computeExposedToolNames(input.toolsOptions, input.requiredTools).length > 0;
}

/**
 * The one build notice for a tools-enabled agent whose resolved surface has
 * zero tools that do work: no custom, MCP, sub-agent, terminal or permitted
 * built-in tool (skills-and-extension-model spec §12.8 Q1). Documents count,
 * since they bring `find`. `undefined` when the agent has at least one. Pure.
 *
 * MCP servers count as tools without inspection: their names are known only
 * after connect, so the notice errs toward silence there. Built on
 * {@link computeExposedToolNames}, so the classifier's relevance widening
 * (runtime-only, `tool-schemas.ts`) is deliberately not counted.
 */
export function noCapabilityToolsNotice(input: CapabilitySurfaceInput): string | undefined {
  if (hasCapabilityTools(input)) return undefined;
  return (
    `withTools: this agent has no capability tools, so the model can only answer from ` +
    `its own knowledge. Built-ins are off unless opted in. Add one: ${builtinsFixHint()}. ` +
    `File tools stay inside workspace: "<dir>" when you set one.`
  );
}

/** The runtime's requiredTools config shape (mirrors `_requiredToolsConfig`). */
export interface RequiredToolsConfig {
  tools?: readonly string[];
  adaptive?: boolean;
  maxRetries?: number;
}

/**
 * Execute-time complement to the build-time TaskContract validation
 * (realization-plan P2b). Derives the contract's `kind === "required"` tool
 * names and UNIONS them into the runtime's existing `requiredTools` config so
 * they reach `KernelInput.requiredTools` and the kernel's required-tools
 * success gate enforces them at run time.
 *
 * The runtime path: `config.requiredTools.tools`
 *   → classifier.ts:73-74 `effectiveRequiredTools`
 *   → pre-loop-dispatch.ts:149 / reasoning-harness-hooks.ts:99 `requiredTools`
 *   → ReasoningExecuteRequest → KernelInput.requiredTools.
 *
 * This is the single seam at which `runtime-construction.ts` assembles the
 * `requiredTools` config; calling this here keeps the union in one place rather
 * than duplicating it at every downstream KernelInput construction site.
 *
 * With no contract, the caller's own `priorConfig` (if any) is authoritative
 * and nothing is invented: this seam used to default to `{ adaptive: true }`
 * whenever reasoning + tools were both enabled, which silently re-enabled the
 * tool-relevance classifier for every `.withReasoning()+.withTools()` caller
 * that never called `.withRequiredTools()` — defeating classifier.ts:82-116's
 * 2026-07-28 opt-in fix (cross-tier ablation: 0pp accuracy lift at
 * +25%..+167% token cost) for the overwhelmingly common builder pattern. A
 * contract with required tools always produces an explicit `tools` list
 * (which, per classifier.ts:95-103, also suppresses adaptive inference — the
 * caller has declared their requirements, matching the existing static-list
 * semantic).
 *
 * NOTE — forbidden tools are handled by the sibling {@link contractForbiddenTools}
 * helper + the schema-exclusion filter in `tool-schemas.ts`, NOT here. They are
 * deliberately not routed through `KernelInput.blockedTools` (not fed
 * runtime → kernel; would mean visible-but-blocked, contradicting the
 * contract's "not visible" definition).
 */
export function mergeContractRequiredTools(
  priorConfig: RequiredToolsConfig | undefined,
  contract: TaskContract | undefined,
): RequiredToolsConfig | undefined {
  const contractRequired = (contract?.tools ?? [])
    .filter((t) => t.kind === "required")
    .map((t) => t.name);

  // No contract-required tools → the caller's own config, unmodified. Do NOT
  // invent an adaptive default here (see doc comment above).
  if (contractRequired.length === 0) {
    return priorConfig;
  }

  // Union contract-required names into the existing static list, deduped,
  // preserving any other config fields (adaptive / maxRetries).
  const merged = new Set<string>(priorConfig?.tools ?? []);
  for (const name of contractRequired) merged.add(name);
  return { ...priorConfig, tools: [...merged] };
}

/**
 * Sibling to {@link mergeContractRequiredTools} for the forbidden-half
 * (realization-plan P2b part 2). Derives the contract's `kind === "forbidden"`
 * tool names.
 *
 * `task-contract.ts:33-34` (core) DEFINES forbidden tools as those that "MUST
 * NOT be visible to the LLM". The runtime enforces this literal semantic by
 * EXCLUDING these names from the execute-time exposed tool schema in
 * `engine/phases/agent-loop/setup/tool-schemas.ts` (`prepareReasoningToolSchemas`),
 * which runs AFTER MCP/discover-tools discovery — closing the
 * static-approximation hole P2's build-time check could not see (the exclusion
 * applies to discovered/MCP tools too, since the schema-prep input is the
 * post-discovery registry snapshot).
 *
 * `runtime-construction.ts` stores the result on `config.forbiddenTools`; the
 * schema-prep exclusion filter is its sole live consumer (§4.4 — no dead
 * field). Returns `[]` when there is no contract or no forbidden tools so the
 * caller can pass the result straight through without further guarding.
 *
 * Deliberately NOT routed through `KernelInput.blockedTools`: that field is not
 * fed runtime → kernel and would mean visible-but-blocked, contradicting the
 * contract's "not visible" definition. Schema-exclusion is runtime-only AND
 * matches the spec.
 */
export function contractForbiddenTools(
  contract: TaskContract | undefined,
): string[] {
  return (contract?.tools ?? [])
    .filter((t) => t.kind === "forbidden")
    .map((t) => t.name);
}
