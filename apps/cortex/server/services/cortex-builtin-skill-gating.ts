/**
 * Single source of truth for gating the built-in `cortex` skill against a run's
 * posture-filtered permitted tool set (Offer-Truthfulness Invariant).
 *
 * The built-in `cortex` skill is only offered in `<available_skills>` when the
 * `cortex` host tool is attached (`extraTools`), permitted by `allowedTools`
 * and `toolPolicy`, and the run is NOT in `read-only` posture (so write and
 * destructive op instructions are never advertised under `read-only`).
 */
import type { PolicyOptions } from "@reactive-agents/runtime";
import { toolEffect, type ToolDefinition, type ToolEffect } from "@reactive-agents/tools";
import { CORTEX_SKILL_NAME, CORTEX_TOOL_NAME } from "../ops/types.js";
import type { ToolPosture } from "./tool-posture.js";

/** Map of every bundled Cortex skill to the host tool names it documents. */
export const BUILTIN_CORTEX_SKILL_TOOLS: Readonly<Record<string, readonly string[]>> = {
  [CORTEX_SKILL_NAME]: [CORTEX_TOOL_NAME],
};

/** Evaluate whether a tool is permitted (not denied) by a `ToolPolicyGate` policy. */
export function isToolPermittedByPolicy(
  toolName: string,
  policy?: PolicyOptions,
  effect?: ToolEffect,
): boolean {
  const toolsPolicy = policy?.tools;
  if (!toolsPolicy) return true;
  const rules = toolsPolicy.rules;
  if (rules) {
    const exact = rules[toolName];
    if (exact) return exact.action !== "deny";
    for (const [pattern, rule] of Object.entries(rules)) {
      if (pattern === "*") return rule.action !== "deny";
      if (pattern.endsWith("*") && toolName.startsWith(pattern.slice(0, -1))) {
        return rule.action !== "deny";
      }
    }
  }
  if (effect !== undefined) {
    const effectRule = toolsPolicy.effects?.[effect];
    if (effectRule) return effectRule.action !== "deny";
  }
  return toolsPolicy.defaultAction !== "deny";
}

type ExtraToolSummary = {
  readonly definition: Pick<ToolDefinition, "name"> &
    Partial<Pick<ToolDefinition, "mutatesExternalState" | "requiresApproval" | "destructive">>;
};

/**
 * Compute the sorted list of built-in `cortex-*` skill names permitted for a
 * build, given its attached `extraTools`, `allowedTools`, `toolPolicy`, and
 * explicit skill pins.
 */
export function permittedBuiltinCortexSkillNames(opts: {
  readonly extraTools?: readonly ExtraToolSummary[] | undefined;
  readonly allowedTools?: readonly string[] | undefined;
  readonly toolPolicy?: PolicyOptions | undefined;
  readonly toolPosture?: ToolPosture | undefined;
  readonly explicitPins?: readonly string[] | undefined;
}): readonly string[] {
  const attachedDefs = new Map<string, ExtraToolSummary["definition"]>();
  for (const t of opts.extraTools ?? []) attachedDefs.set(t.definition.name, t.definition);
  const allowedSet =
    opts.allowedTools && opts.allowedTools.length > 0 ? new Set(opts.allowedTools) : undefined;
  const pinSet = new Set((opts.explicitPins ?? []).map((p) => p.toLowerCase()));

  const permittedTools = new Set<string>();
  for (const [name, def] of attachedDefs) {
    if (allowedSet !== undefined && !allowedSet.has(name)) continue;
    const eff =
      def.mutatesExternalState !== undefined || def.destructive !== undefined || def.requiresApproval !== undefined
        ? toolEffect({
            mutatesExternalState: def.mutatesExternalState,
            requiresApproval: def.requiresApproval ?? false,
            destructive: def.destructive,
          })
        : undefined;
    if (!isToolPermittedByPolicy(name, opts.toolPolicy, eff)) continue;
    permittedTools.add(name);
  }

  const out: string[] = [];
  for (const [skillName, tools] of Object.entries(BUILTIN_CORTEX_SKILL_TOOLS)) {
    if (
      skillName === CORTEX_SKILL_NAME &&
      (opts.toolPosture === "read-only" ||
        (opts.toolPolicy !== undefined && !isToolPermittedByPolicy(CORTEX_TOOL_NAME, opts.toolPolicy, "write")))
    ) {
      continue;
    }
    const toolPermitted = tools.some((t) => permittedTools.has(t));
    const explicitlyPinnedAndAllowed =
      pinSet.has(skillName) &&
      tools.some((t) =>
        isToolPermittedByPolicy(t, opts.toolPolicy, t === CORTEX_TOOL_NAME ? "write" : undefined),
      );
    if (toolPermitted || explicitlyPinnedAndAllowed) {
      out.push(skillName);
    }
  }

  return out.sort((a, b) => a.localeCompare(b));
}
