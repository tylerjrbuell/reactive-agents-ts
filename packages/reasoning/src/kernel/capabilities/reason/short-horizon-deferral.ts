/**
 * Short-horizon Turn-0 tool deferral.
 *
 * Defers bookkeeping / process / delegation / user-interaction tools on
 * short-horizon tasks unless explicitly configured, required, already used /
 * discovered, or requested by task intent. Deferred tools stay in `universe`
 * and `permittedDomain` so `discover-tools` can load them on demand.
 */
import { matchesAllowedTool } from "@reactive-agents/tools";
import type { ToolSchema } from "../attend/tool-formatting.js";
import { toolsNamedInTask } from "./named-tools.js";
import { DELEGATION_COMPANION, isDelegationTool } from "../../state/kernel-constants.js";

/** Non-meta built-ins deferred on short-horizon auto Turn 0 unless requested. */
export const SHORT_HORIZON_DEFERRED_BUILTINS: ReadonlySet<string> = new Set([
  "manage-processes",
  "spawn-agent",
  "spawn-agents",
  "manage-agents",
  "request_user_input",
]);

/** Domain-tool count above which short-horizon auto mode defers delegation tools. */
export const SHORT_HORIZON_DELEGATION_DEFER_THRESHOLD = 10;

/** Turn-0 tool-count budget when promoting delegation tools on explicit delegation prompts. */
export const TURN0_DELEGATION_TOOL_BUDGET = 11;

const PROCESS_INTENT_RE =
  /\b(?:background\s+process(?:es)?|manage[-\s]processes|long[-\s]running\s+(?:process|server|command)|daemon)\b/i;

const DELEGATION_INTENT_RE =
  /\b(?:sub-?agents?|delegate|delegation|spawn[-\s]agents?|manage[-\s]agents?|parallel\s+(?:agents?|workers?))\b/i;

const DELEGATION_VERB_TARGET_RE =
  /\b(?:dispatch|spawn|delegate|launch|spin\s+up|fan\s+out|assign)\b(?:\s+\w+){0,3}\s+\b(?:workers?|sub-?agents?|agents?)\b/i;

const DELEGATION_COUNT_TARGET_RE =
  /\b(?:\d+|two|three|four|five|multiple|several)\s+(?:parallel\s+|background\s+)?(?:workers?|sub-?agents?)\b/i;

/**
 * True when the task explicitly asks to delegate/dispatch work to workers or
 * sub-agents (e.g. "Dispatch 2 workers...", "spawn a worker", "3 sub-agents").
 * Conservative: bare mentions like "web workers" or "reactive agents" return false.
 */
export function hasExplicitDelegationIntent(taskText: string | undefined): boolean {
  if (typeof taskText !== "string" || taskText.length === 0) return false;
  return (
    DELEGATION_INTENT_RE.test(taskText) ||
    DELEGATION_VERB_TARGET_RE.test(taskText) ||
    DELEGATION_COUNT_TARGET_RE.test(taskText)
  );
}

const USER_INPUT_INTENT_RE =
  /\b(?:ask\s+(?:me|the\s+user)|clarify\s+with\s+(?:me|the\s+user)|request_user_input|interview\s+me|confirm\s+with\s+(?:me|the\s+user))\b/i;

export interface ShortHorizonDeferralInput {
  readonly autoMode: boolean;
  readonly domainCount: number;
  readonly taskHorizon: "short" | "long" | undefined;
  readonly taskText: string | undefined;
  readonly effectiveSchemas: readonly ToolSchema[];
  readonly requiredTools: readonly string[];
  readonly goalRequiredSet: ReadonlySet<string>;
  readonly allowedTools: readonly string[];
  readonly focusedSet: ReadonlySet<string>;
  readonly floorTools: readonly string[];
  readonly discoveredSet: ReadonlySet<string>;
  readonly usedSet: ReadonlySet<string>;
  readonly checklistActive: boolean;
  readonly planPosture: boolean;
  readonly documentsActive: boolean;
  readonly hasActivatableSkills: boolean | undefined;
  readonly hasLazyMcpServers?: boolean | undefined;
}

function isExplicitlyPinned(name: string, input: ShortHorizonDeferralInput): boolean {
  return (
    input.requiredTools.includes(name) ||
    input.goalRequiredSet.has(name) ||
    input.allowedTools.includes(name) ||
    input.focusedSet.has(name) ||
    input.floorTools.includes(name) ||
    input.discoveredSet.has(name) ||
    input.usedSet.has(name) ||
    toolsNamedInTask(input.taskText, [{ name, description: "", parameters: [] }]).length > 0
  );
}

/**
 * Compute the set of tool names excluded from the initial schema allocation
 * (deferred on short-horizon tasks or omitted when no skills are activatable).
 */
export function computeShortHorizonExcludedTools(
  input: ShortHorizonDeferralInput,
): ReadonlySet<string> {
  const excluded = new Set<string>();
  const isShort = input.taskHorizon === "short";
  const shortAuto = isShort && input.autoMode && input.domainCount > 0;
  const task = input.taskText ?? "";

  if (isShort && !input.checklistActive && !isExplicitlyPinned("todo", input)) {
    excluded.add("todo");
  }
  if (shortAuto && !input.planPosture && !isExplicitlyPinned("brief", input)) {
    excluded.add("brief");
  }
  if (shortAuto && !input.documentsActive && !isExplicitlyPinned("find", input)) {
    excluded.add("find");
  }
  if (
    input.hasActivatableSkills === false &&
    !input.requiredTools.includes("activate-skill") &&
    !input.goalRequiredSet.has("activate-skill") &&
    !input.usedSet.has("activate-skill") &&
    !input.discoveredSet.has("activate-skill")
  ) {
    excluded.add("activate-skill");
  }
  if (
    input.hasLazyMcpServers === false &&
    !input.requiredTools.includes("load_mcp_server") &&
    !input.goalRequiredSet.has("load_mcp_server") &&
    !input.usedSet.has("load_mcp_server") &&
    !input.discoveredSet.has("load_mcp_server")
  ) {
    excluded.add("load_mcp_server");
  }

  if (shortAuto) {
    if (!PROCESS_INTENT_RE.test(task) && !isExplicitlyPinned("manage-processes", input)) {
      excluded.add("manage-processes");
    }
    if (
      !input.planPosture &&
      !USER_INPUT_INTENT_RE.test(task) &&
      !isExplicitlyPinned("request_user_input", input)
    ) {
      excluded.add("request_user_input");
    }

    if (input.domainCount > SHORT_HORIZON_DELEGATION_DEFER_THRESHOLD) {
      const delegationIntent = hasExplicitDelegationIntent(task);
      const isAllowedByPolicy = (name: string): boolean =>
        input.allowedTools.length === 0 ||
        matchesAllowedTool(name, input.allowedTools) ||
        input.requiredTools.includes(name);
      if (!delegationIntent) {
        for (const name of ["spawn-agent", "spawn-agents"] as const) {
          if (!isExplicitlyPinned(name, input)) {
            excluded.add(name);
          }
        }
        const anyEagerDelegation = input.effectiveSchemas.some(
          (ts) => isDelegationTool(ts.name) && !excluded.has(ts.name),
        );
        if (!anyEagerDelegation && !isExplicitlyPinned(DELEGATION_COMPANION, input)) {
          excluded.add(DELEGATION_COMPANION);
        }
      } else {
        const delegationSet = new Set(["spawn-agents", "spawn-agent", DELEGATION_COMPANION]);
        const baseKeptCount = input.effectiveSchemas.filter(
          (ts) => !excluded.has(ts.name) && !delegationSet.has(ts.name) && !ts.name.includes("/"),
        ).length;
        const present = new Set(input.effectiveSchemas.map((ts) => ts.name));
        let promoted = 0;
        const keepOrDefer = (name: string, forceWhenAllowed: boolean): void => {
          if (!present.has(name)) return;
          if (isExplicitlyPinned(name, input)) {
            promoted++;
            return;
          }
          if (!isAllowedByPolicy(name)) {
            excluded.add(name);
            return;
          }
          if (forceWhenAllowed || baseKeptCount + promoted + 1 <= TURN0_DELEGATION_TOOL_BUDGET) {
            promoted++;
          } else {
            excluded.add(name);
          }
        };
        const hasSpawnAgents = present.has("spawn-agents") && isAllowedByPolicy("spawn-agents");
        keepOrDefer("spawn-agents", true);
        keepOrDefer(DELEGATION_COMPANION, false);
        keepOrDefer("spawn-agent", !hasSpawnAgents);
      }
    }
  }

  return excluded;
}

/** Reason string for a tool excluded by {@link computeShortHorizonExcludedTools}. */
export function excludedToolHiddenReason(name: string): string {
  if (name === "activate-skill") return "hidden: no activatable skills available";
  if (name === "load_mcp_server") return "hidden: no lazy MCP servers configured";
  return "hidden: deferred on short-horizon task (discoverable via discover-tools)";
}
