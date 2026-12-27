/**
 * Pure scope resolution for `ApprovalSplitActions.svelte` (QA Round 8 P1-1).
 *
 * Honors each grant option's `defaultScope` (e.g. `"global"` for `mcp-trust-hints`,
 * `"workspace"` for `mcp-server-readonly` / `shell-prefix`, `"session"` for `mcp-tool`)
 * unless the user explicitly clicked a scope override in the split menu.
 */
import type { ApprovalGrantOption, TrustScopeWire } from "@reactive-agents/ui-core";

/**
 * Resolve the effective `TrustScopeWire` for a clicked approval grant option.
 *
 * Precedence:
 * 1. Explicit user `scopeOverride` (when still available for this context).
 * 2. The option's own `opt.defaultScope` (when available for this context).
 * 3. `"session"` fallback (or the first available scope).
 */
export function resolveApprovalGrantScope(
  opt: Pick<ApprovalGrantOption, "defaultScope">,
  scopeOverride: TrustScopeWire | null,
  availableScopes: readonly TrustScopeWire[],
): TrustScopeWire {
  if (scopeOverride !== null && availableScopes.includes(scopeOverride)) {
    return scopeOverride;
  }
  if (availableScopes.includes(opt.defaultScope)) {
    return opt.defaultScope;
  }
  return availableScopes.includes("session") ? "session" : (availableScopes[0] ?? "session");
}
