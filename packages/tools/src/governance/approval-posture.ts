/**
 * governance/approval-posture.ts — canonical approval posture presets.
 *
 * A posture is a deterministic preset over {@link ToolPolicyConfig}
 * (`effects` + exact `rules` + `defaultAction`). It adds no new decision path:
 * `ToolPolicyGate` stays the single decision authority, with precedence
 * exact name rule > glob rule > effect rule > default. Postures are ordered
 * from most restrictive to most permissive so delegation can only narrow.
 */
import type { ToolPolicyConfig, ToolPolicyRule } from "./tool-policy-gate.js";
import {
  SPAWN_AGENTS_TOOL_NAME,
  SPAWN_AGENT_TOOL_NAME,
} from "../adapters/agent-tool-adapter.js";
import { MANAGE_AGENTS_TOOL_NAME } from "../adapters/manage-agents-tool.js";

/** Approval posture, ordered most restrictive to most permissive. */
export type ApprovalPosture =
  | "read-only"
  | "require-approval"
  | "edits-only"
  | "auto"
  | "answer-for-me";

/** All postures, most restrictive first. Index order is the narrowing order. */
export const APPROVAL_POSTURES: readonly ApprovalPosture[] = [
  "read-only",
  "require-approval",
  "edits-only",
  "auto",
  "answer-for-me",
];

/** Options refining a posture preset. */
export interface PosturePolicyOptions {
  /**
   * `auto` / `answer-for-me` only: when `false`, `write` effects require
   * approval instead of being allowed. Defaults to allowing workspace writes.
   */
  readonly allowWorkspaceWrites?: boolean;
  /**
   * `auto` / `answer-for-me` only: when `false`, delegation tools
   * (`spawn-agent`, `spawn-agents`, `manage-agents`) require approval instead
   * of being allowed by default. Defaults to `true` under `auto` and
   * `answer-for-me`; never allowed under `read-only`.
   */
  readonly allowDelegation?: boolean;
  /**
   * `edits-only` only: extra tool names (exact names, never globs) treated as
   * edit tools and allowed without approval.
   */
  readonly editToolNames?: readonly string[];
}

const ALLOW: ToolPolicyRule = { action: "allow" };
const DENY: ToolPolicyRule = { action: "deny" };
const ASK: ToolPolicyRule = { action: "require-approval" };

/**
 * Return the more restrictive of two postures, so a child (delegated) agent
 * can never exceed its parent.
 *
 * @param parent - Posture of the delegating agent
 * @param child - Requested posture of the delegate
 * @returns the less permissive of the two
 */
export function narrowApprovalPosture(
  parent: ApprovalPosture,
  child: ApprovalPosture,
): ApprovalPosture {
  return APPROVAL_POSTURES.indexOf(child) <= APPROVAL_POSTURES.indexOf(parent)
    ? child
    : parent;
}

/**
 * Expand a posture into a deterministic {@link ToolPolicyConfig}.
 * `answer-for-me` uses the same matrix as `auto`; it never bypasses the gate.
 *
 * `defaultAction` is `"allow" | "deny"` only. Every posture sets an exhaustive
 * `effects` table (read, write, destructive, unknown), so `defaultAction` is
 * reached only by requests without an effect; those fail closed with `"deny"`.
 *
 * @param posture - Posture to expand
 * @param options - Optional refinements
 * @returns policy config usable with `makeToolPolicyGate`
 */
export function resolvePosturePolicyConfig(
  posture: ApprovalPosture,
  options: PosturePolicyOptions = {},
): ToolPolicyConfig {
  switch (posture) {
    case "read-only":
      return {
        effects: { read: ALLOW, write: DENY, destructive: DENY, unknown: DENY },
        defaultAction: "deny",
      };
    case "require-approval":
      return {
        effects: { read: ALLOW, write: ASK, destructive: ASK, unknown: ASK },
        defaultAction: "deny",
      };
    case "edits-only": {
      const rules: Record<string, ToolPolicyRule> = {};
      for (const name of ["file-edit", "file-write", ...(options.editToolNames ?? [])]) {
        if (name.includes("*")) continue; // exact names only: a glob key would match by pattern
        rules[name] = ALLOW;
      }
      return {
        rules,
        effects: { read: ALLOW, write: ASK, destructive: ASK, unknown: ASK },
        defaultAction: "deny",
      };
    }
    case "auto":
    case "answer-for-me": {
      const rules: Record<string, ToolPolicyRule> | undefined =
        options.allowDelegation === false
          ? undefined
          : {
              [SPAWN_AGENT_TOOL_NAME]: ALLOW,
              [SPAWN_AGENTS_TOOL_NAME]: ALLOW,
              [MANAGE_AGENTS_TOOL_NAME]: ALLOW,
            };
      return {
        ...(rules !== undefined ? { rules } : {}),
        effects: {
          read: ALLOW,
          write: options.allowWorkspaceWrites === false ? ASK : ALLOW,
          destructive: ASK,
          unknown: ASK,
        },
        defaultAction: "deny",
      };
    }
  }
}
