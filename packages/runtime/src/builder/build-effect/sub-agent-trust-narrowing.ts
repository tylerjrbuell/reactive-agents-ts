/**
 * sub-agent-trust-narrowing.ts — monotonic child <= parent TrustGrant and
 * approval-posture narrowing helpers for delegated sub-agents (Wave A).
 *
 * Pure helpers kept beside `sub-agent-executor.ts` and `local-agent-tools.ts`
 * so both dynamic `spawn-agent` / `spawn-agents` and `.withAgentTool()` enforce
 * the exact same narrowing invariants:
 *   1. Posture only narrows (`narrowApprovalPosture`); `access: "read-only"`
 *      forces `"read-only"` and strips parent allow-rules that could widen it.
 *   2. TrustGrantStore is wrapped in `makeNarrowedTrustGrantStore`: children
 *      only observe grants permitted by their posture, access mode, tool policy,
 *      and workspaceRoot, and can never mint, widen, revoke, or clear parent
 *      grants (`TrustGrantError({ code: "narrowed-readonly" })`).
 *   3. Under `auto` / `answer-for-me` posture with tools enabled, dynamic
 *      sub-agents (`spawn-agent` / `spawn-agents`) auto-enable unless opted out
 *      via `postureOptions.allowDelegation === false` or excluded by an explicit
 *      `allowedTools` allowlist; never auto-enabled under `read-only`.
 */
import {
  canonicalizeWorkspaceRoot,
  makeNarrowedTrustGrantStore,
  parseTrustTarget,
  type TrustGrant,
  type TrustGrantStoreService,
} from "@reactive-agents/core";
import {
  narrowApprovalPosture,
  type ApprovalPosture,
  type SubAgentToolAccess,
  type ToolEffect,
  type ToolPolicyRule,
} from "@reactive-agents/tools";
import type {
  PolicyOptions,
  RuntimeToolPolicyOptions,
} from "../../runtime-policy-layer.js";

/** Options controlling child tool-policy narrowing. */
export interface NarrowChildToolPolicyOptions {
  /** Effective sub-agent access level (`"inherit"` or `"read-only"`). */
  readonly access?: SubAgentToolAccess;
  /** Optional requested child posture; clamped monotonically via `narrowApprovalPosture`. */
  readonly requestedPosture?: ApprovalPosture;
  /** Narrowed read-only TrustGrantStore view bound onto the child policy. */
  readonly trustGrantStore?: TrustGrantStoreService;
}

/**
 * Derive a child's {@link RuntimeToolPolicyOptions} from its parent's policy,
 * enforcing monotonic posture narrowing (`child <= parent`) and read-only
 * tightening when `access === "read-only"`.
 *
 * Returns `undefined` when neither parent policy nor child restrictions exist.
 */
export function narrowChildToolPolicy(
  parentPolicy: RuntimeToolPolicyOptions | undefined,
  opts: NarrowChildToolPolicyOptions = {},
): RuntimeToolPolicyOptions | undefined {
  if (
    parentPolicy === undefined &&
    opts.access !== "read-only" &&
    opts.requestedPosture === undefined &&
    opts.trustGrantStore === undefined
  ) {
    return undefined;
  }

  const parentPosture = parentPolicy?.posture;
  const childPosture: ApprovalPosture | undefined =
    opts.access === "read-only"
      ? "read-only"
      : parentPosture !== undefined
        ? narrowApprovalPosture(parentPosture, opts.requestedPosture ?? parentPosture)
        : opts.requestedPosture;

  const {
    rules: parentRules,
    effects: parentEffects,
    ...restParent
  } = parentPolicy ?? {};

  let narrowedRules: Readonly<Record<string, ToolPolicyRule>> | undefined = parentRules;
  let narrowedEffects: Partial<Readonly<Record<ToolEffect, ToolPolicyRule>>> | undefined =
    parentEffects;

  if (childPosture === "read-only") {
    if (parentRules !== undefined) {
      const filtered: Record<string, ToolPolicyRule> = {};
      for (const [pattern, rule] of Object.entries(parentRules)) {
        if (rule.action === "deny" || rule.action === "require-approval") {
          filtered[pattern] = rule;
        }
      }
      narrowedRules = Object.keys(filtered).length > 0 ? filtered : undefined;
    }
    if (parentEffects !== undefined) {
      const filteredEffects: Partial<Record<ToolEffect, ToolPolicyRule>> = {};
      for (const [effect, rule] of Object.entries(parentEffects) as Array<
        [ToolEffect, ToolPolicyRule | undefined]
      >) {
        if (rule === undefined) continue;
        if (effect === "read" || rule.action === "deny") {
          filteredEffects[effect] = rule;
        }
      }
      narrowedEffects =
        Object.keys(filteredEffects).length > 0 ? filteredEffects : undefined;
    }
  }

  return {
    ...restParent,
    ...(narrowedRules !== undefined ? { rules: narrowedRules } : {}),
    ...(narrowedEffects !== undefined ? { effects: narrowedEffects } : {}),
    ...(childPosture !== undefined ? { posture: childPosture } : {}),
    ...(opts.trustGrantStore !== undefined
      ? { trustGrantStore: opts.trustGrantStore }
      : {}),
  };
}

/** Options controlling child TrustGrantStore monotonic narrowing. */
export interface NarrowChildTrustGrantStoreOptions {
  /** Child's resolved approval posture. */
  readonly childPosture?: ApprovalPosture;
  /** Child's resolved sub-agent access mode. */
  readonly access?: SubAgentToolAccess;
  /** Child's tool-permission predicate (reflecting allow/deny/read-only gates). */
  readonly permits?: (toolName: string) => boolean;
  /** Active workspace root confining workspace-bound grants. */
  readonly workspaceRoot?: string;
}

/**
 * Wrap `parentStore` in a monotonic, read-only {@link makeNarrowedTrustGrantStore}
 * view for a delegated child agent (`child <= parent`).
 *
 * - Read-only children only see read-safe grants (`effectCeiling === "read"` or
 *   `mcpTrustMode === "trust-hints" | "read-only-server"`).
 * - Tool allow/deny policy (`permits`) filters `tool:`, `path:`, `shell:`,
 *   `shell-exact:`, and non-wildcard `mcp:` targets.
 * - Workspace confinement filters out grants bound to a different `workspaceRoot`.
 * - Write operations (`upsert`, `revoke`, `clear`) fail with
 *   `TrustGrantError({ code: "narrowed-readonly" })`.
 */
export function narrowChildTrustGrantStore(
  parentStore: TrustGrantStoreService,
  opts: NarrowChildTrustGrantStoreOptions = {},
): TrustGrantStoreService {
  const isReadOnly =
    opts.childPosture === "read-only" || opts.access === "read-only";
  const canonicalWs =
    opts.workspaceRoot !== undefined && opts.workspaceRoot.trim().length > 0
      ? canonicalizeWorkspaceRoot(opts.workspaceRoot)
      : undefined;

  return makeNarrowedTrustGrantStore(parentStore, (grant: TrustGrant): boolean => {
    if (
      canonicalWs !== undefined &&
      canonicalWs.length > 0 &&
      grant.workspaceRoot !== undefined
    ) {
      if (canonicalizeWorkspaceRoot(grant.workspaceRoot) !== canonicalWs) {
        return false;
      }
    }

    const parsed = parseTrustTarget(grant.target);
    if (parsed === undefined) return false;

    if (isReadOnly) {
      const readOnlyGrant =
        grant.effectCeiling === "read" ||
        grant.mcpTrustMode === "trust-hints" ||
        grant.mcpTrustMode === "read-only-server";
      if (!readOnlyGrant) return false;
    }

    if (opts.permits !== undefined) {
      switch (parsed.kind) {
        case "tool":
          if (!opts.permits(parsed.name)) return false;
          break;
        case "path":
          if (!opts.permits(parsed.tool)) return false;
          break;
        case "shell":
        case "shell-exact":
          if (!opts.permits("shell-execute")) return false;
          break;
        case "mcp":
          if (!parsed.wildcard && !opts.permits(`${parsed.server}/${parsed.tool}`)) {
            return false;
          }
          break;
      }
    }

    return true;
  });
}

/**
 * Determine whether dynamic sub-agents (`spawn-agent` / `spawn-agents`) should
 * be auto-enabled by default for an agent's posture (Item 344).
 *
 * Enabled under `"auto"` and `"answer-for-me"` postures when tools are enabled,
 * unless explicitly opted out via `postureOptions.allowDelegation === false` or
 * excluded by an explicit `allowedTools` list that omits both spawn tools.
 * Never auto-enabled under `"read-only"`, `"require-approval"`, or `"edits-only"`.
 */
export function shouldAutoEnableDynamicSubAgents(opts: {
  readonly enableTools: boolean;
  readonly policy?: PolicyOptions;
  readonly allowedTools?: readonly string[];
}): boolean {
  if (!opts.enableTools) return false;
  const toolPolicy = opts.policy?.tools;
  const posture = toolPolicy?.posture;
  if (posture !== "auto" && posture !== "answer-for-me") return false;
  if (toolPolicy?.postureOptions?.allowDelegation === false) return false;
  if (opts.allowedTools === undefined) return true;
  return (
    opts.allowedTools.includes("spawn-agent") ||
    opts.allowedTools.includes("spawn-agents")
  );
}
