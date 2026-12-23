/**
 * Single source of truth for gating built-in `cortex-*` skills against a run's
 * posture-filtered permitted tool set (Offer-Truthfulness Invariant).
 *
 * A built-in `cortex-*` skill is only offered in `<available_skills>` when at
 * least one of its host tools is both attached to the build (`extraTools`) AND
 * permitted by the run's `allowedTools` and `toolPolicy`. The legacy
 * `cortex-settings-readonly` alias is never auto-offered unless explicitly pinned.
 */
import type { PolicyOptions } from "@reactive-agents/runtime";
import { AUTONOMICS_TOOL_NAMES } from "./autonomics-chat-tools.js";
import { DESK_SKILL_TOOL_NAMES } from "./cortex-desk-skills.js";
import { CORTEX_ORCHESTRATION_SKILL_NAME } from "./cortex-orchestration-skill.js";
import type { ToolPosture } from "./tool-posture.js";

/** Legacy alias directory name excluded from runtime catalogs unless explicitly pinned. */
export const LEGACY_SETTINGS_READONLY_SKILL = "cortex-settings-readonly";

/** Map of every bundled `cortex-*` skill to the host tool names it documents. */
export const BUILTIN_CORTEX_SKILL_TOOLS: Readonly<Record<string, readonly string[]>> = {
  [CORTEX_ORCHESTRATION_SKILL_NAME]: AUTONOMICS_TOOL_NAMES,
  "cortex-runs": DESK_SKILL_TOOL_NAMES["cortex-runs"],
  "cortex-inbox": DESK_SKILL_TOOL_NAMES["cortex-inbox"],
  "cortex-mcp": DESK_SKILL_TOOL_NAMES["cortex-mcp"],
  "cortex-settings": DESK_SKILL_TOOL_NAMES["cortex-settings"],
  "cortex-lab": DESK_SKILL_TOOL_NAMES["cortex-lab"],
};

/** Evaluate whether a tool is permitted (not denied) by a `ToolPolicyGate` policy. */
export function isToolPermittedByPolicy(
  toolName: string,
  policy?: PolicyOptions,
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
  return toolsPolicy.defaultAction !== "deny";
}

/**
 * Compute the sorted list of built-in `cortex-*` skill names permitted for a
 * build, given its attached `extraTools`, `allowedTools`, `toolPolicy`, and
 * explicit skill pins.
 */
export function permittedBuiltinCortexSkillNames(opts: {
  readonly extraTools?: readonly { readonly definition: { readonly name: string } }[] | undefined;
  readonly allowedTools?: readonly string[] | undefined;
  readonly toolPolicy?: PolicyOptions | undefined;
  readonly toolPosture?: ToolPosture | undefined;
  readonly explicitPins?: readonly string[] | undefined;
}): readonly string[] {
  const attached = new Set((opts.extraTools ?? []).map((t) => t.definition.name));
  const allowedSet =
    opts.allowedTools && opts.allowedTools.length > 0 ? new Set(opts.allowedTools) : undefined;
  const pinSet = new Set((opts.explicitPins ?? []).map((p) => p.toLowerCase()));

  const permittedTools = new Set<string>();
  for (const name of attached) {
    if (allowedSet !== undefined && !allowedSet.has(name)) continue;
    if (!isToolPermittedByPolicy(name, opts.toolPolicy)) continue;
    permittedTools.add(name);
  }

  const out: string[] = [];
  for (const [skillName, tools] of Object.entries(BUILTIN_CORTEX_SKILL_TOOLS)) {
    if (
      skillName === CORTEX_ORCHESTRATION_SKILL_NAME &&
      (opts.toolPosture === "read-only" ||
        (opts.toolPolicy !== undefined && !isToolPermittedByPolicy("create_autonomic", opts.toolPolicy)))
    ) {
      continue;
    }
    const toolPermitted = tools.some((t) => permittedTools.has(t));
    const explicitlyPinnedAndAllowed =
      pinSet.has(skillName) && tools.some((t) => isToolPermittedByPolicy(t, opts.toolPolicy));
    if (toolPermitted || explicitlyPinnedAndAllowed) {
      out.push(skillName);
    }
  }

  // Legacy alias is only surfaced if explicitly pinned AND `cortex-settings` tools are permitted.
  if (
    out.includes("cortex-settings") &&
    attached.size > 0 &&
    pinSet.has(LEGACY_SETTINGS_READONLY_SKILL)
  ) {
    out.push(LEGACY_SETTINGS_READONLY_SKILL);
  }

  return out.sort((a, b) => a.localeCompare(b));
}
