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
  opt: Pick<ApprovalGrantOption, "defaultScope" | "exactCommandFallback">,
  scopeOverride: TrustScopeWire | null,
  availableScopes: readonly TrustScopeWire[],
): TrustScopeWire {
  if (opt.exactCommandFallback === true) {
    return "session";
  }
  if (scopeOverride !== null && availableScopes.includes(scopeOverride)) {
    return scopeOverride;
  }
  if (availableScopes.includes(opt.defaultScope)) {
    return opt.defaultScope;
  }
  return availableScopes.includes("session") ? "session" : (availableScopes[0] ?? "session");
}

const SCOPE_PHRASE: Readonly<Record<TrustScopeWire, string>> = {
  session: "for this session",
  bot: "for this bot",
  workspace: "in this workspace",
  global: "globally",
};

const TTL_PHRASE: Readonly<Record<"30m" | "24h" | "always", string>> = {
  "30m": "(30m)",
  "24h": "(24h)",
  always: "(forever)",
};

/**
 * Format a grant option's subtitle so the user sees the exact effective scope
 * and TTL before clicking inside `ApprovalSplitActions`.
 */
export function formatGrantOptionDetail(
  opt: Pick<ApprovalGrantOption, "id" | "detail" | "target">,
  scope: TrustScopeWire,
  ttlId: "30m" | "24h" | "always",
): string {
  const scopePhrase = SCOPE_PHRASE[scope];
  const ttlPhrase = TTL_PHRASE[ttlId];
  if (opt.id === "mcp-tool" && opt.target.startsWith("mcp:")) {
    const parts = opt.target.split(":");
    const tool = parts.slice(2).join(":");
    if (tool) return `Allow ${tool} ${scopePhrase} ${ttlPhrase}`;
  }
  if (opt.id === "mcp-server-readonly" && opt.target.startsWith("mcp:")) {
    const server = opt.target.split(":")[1];
    if (server) return `Skip prompts for read-only calls on ${server} ${scopePhrase} ${ttlPhrase}`;
  }
  if (opt.id === "mcp-trust-hints" && opt.target.startsWith("mcp:")) {
    const server = opt.target.split(":")[1];
    if (server) return `Trust read-only hints on ${server} ${scopePhrase} ${ttlPhrase}`;
  }
  return `${opt.detail} ${scopePhrase} ${ttlPhrase}`;
}

const OUTSIDE_WORKSPACE_REASON_RE =
  /\b(?:escapes?\s+workspace(?:\s+root)?|outside\s+(?:the\s+)?(?:workspace|working\s+root|sandbox))\b/i;

const MUTATING_FS_TOOLS = new Set([
  "file-write",
  "file-edit",
  "file-delete",
  "file-move",
  "file-mkdir",
  "write_file",
  "edit_file",
]);

function normalizePosixPath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (cleaned === "/") return "/";
  return cleaned.replace(/\/+$/, "");
}

function extractApprovalPathCandidates(args: unknown): readonly string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const rec = args as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["path", "filePath", "file", "destination", "dest", "target"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) out.push(val.trim());
  }
  return out;
}

/**
 * True when an approval request represents a write outside the workspace root
 * (which omits the `This session` / grant split menu and can only be approved once).
 */
export function isOutsideWorkspaceWriteApproval(
  approval: {
    readonly toolName: string;
    readonly args?: unknown;
    readonly effect?: string;
    readonly pauseReasonKind?: string;
    readonly reason?: string;
  },
  workspaceRoot: string | undefined,
): boolean {
  if (typeof approval.reason === "string" && OUTSIDE_WORKSPACE_REASON_RE.test(approval.reason)) {
    return true;
  }
  const isFsWrite =
    MUTATING_FS_TOOLS.has(approval.toolName) ||
    (approval.toolName.startsWith("file-") &&
      (approval.effect === "write" || approval.pauseReasonKind === "write"));
  if (!isFsWrite) return false;
  const root = workspaceRoot ? normalizePosixPath(workspaceRoot) : "";
  if (!root) return false;
  for (const candidate of extractApprovalPathCandidates(approval.args)) {
    const normalized = normalizePosixPath(candidate);
    if (normalized.startsWith("..") || normalized.includes("/../") || normalized.endsWith("/..")) {
      return true;
    }
    if (normalized.startsWith("/") && normalized !== root && !normalized.startsWith(`${root}/`)) {
      return true;
    }
  }
  return false;
}
