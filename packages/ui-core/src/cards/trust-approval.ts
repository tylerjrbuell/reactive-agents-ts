/**
 * Headless view-model rules for scoped TrustGrant approval cards (Item 341 Wave B):
 * effect-class visual hierarchy (`calm` | `warn` | `danger`), plain-English
 * `pauseReasonKind` callouts, context-smart split-button grant suggestions across
 * MCP / shell / filesystem / custom tools, destructive/rug-pull guards, and
 * grouped batch summary helpers. Zero DOM, zero framework dependencies.
 */

import { analyzeShellCommandOffline } from "./shell-approval-offline.js";

/** Wire mirror of `@reactive-agents/core` `PauseReasonKind`. */
export type PauseReasonKindWire =
  | "mcp-untrusted-readonly-hint"
  | "mcp-unannotated"
  | "mcp-annotations-changed"
  | "shell-unknown-runner"
  | "grant-expired"
  | "write"
  | "destructive";

/** Wire mirror of `@reactive-agents/core` `TrustScope`. */
export type TrustScopeWire = "session" | "bot" | "workspace" | "global";

/** Wire mirror of `@reactive-agents/core` `TrustEffectCeiling`. */
export type TrustEffectCeilingWire = "read" | "write";

/** Wire mirror of `@reactive-agents/core` `MCPTrustMode`. */
export type MCPTrustModeWire = "ask" | "trust-hints" | "read-only-server" | "trust-all";

/** Wire mirror of `@reactive-agents/core` `TrustGrantApprovalPayload`. */
export interface TrustGrantApprovalPayloadWire {
  readonly scope: TrustScopeWire;
  readonly scopeOwnerId?: string;
  readonly workspaceRoot?: string;
  readonly target: string;
  readonly effectCeiling?: TrustEffectCeilingWire;
  readonly annotationsHash?: string;
  readonly mcpTrustMode?: MCPTrustModeWire;
  readonly expiresAt?: number;
  readonly ttlMs?: number;
  readonly maxCalls?: number;
  readonly maxCost?: number;
  readonly reason?: string;
}

/** One paused call inside a batched approval prompt. */
export interface PendingApprovalItemWire {
  readonly gateId: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly effect?: string;
  readonly reason?: string;
  readonly pauseReasonKind?: PauseReasonKindWire;
  readonly expiredGrantId?: string;
  readonly callsUsed?: number;
  readonly maxCalls?: number;
  /** Optional server-computed TrustGrant suggestions (takes precedence over offline UI heuristics). */
  readonly suggestedGrants?: readonly ApprovalGrantOption[];
}

/** Batch of approval-gated calls paused within a single iteration. */
export interface PendingApprovalBatchWire {
  readonly batchId: string;
  readonly iteration: number;
  readonly items: readonly PendingApprovalItemWire[];
}

/** Visual rail/badge tone for an approval card. */
export type ApprovalCardTone = "calm" | "warn" | "danger";

/** One remember/grant option shown inside the `Approve once ▾` split menu. */
export interface ApprovalGrantOption {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly target: string;
  /** Multiple canonical targets granted together (e.g. compound shell chain with 2+ distinct runners). */
  readonly targets?: readonly string[];
  readonly defaultScope: TrustScopeWire;
  readonly effectCeiling?: TrustEffectCeilingWire;
  readonly mcpTrustMode?: MCPTrustModeWire;
  /** True when this option is a session-only exact-command fallback (`shell-exact:<cmd>`). */
  readonly exactCommandFallback?: boolean;
}

/** TTL preset shown in the approval split menu and Trust Rules editor. */
export interface TrustTtlPreset {
  readonly id: "30m" | "24h" | "always";
  readonly label: string;
  readonly ttlMs: number | undefined;
}

/** Standard TTL presets for scoped TrustGrants. */
export const TRUST_TTL_PRESETS: readonly TrustTtlPreset[] = [
  { id: "30m", label: "30m", ttlMs: 30 * 60_000 },
  { id: "24h", label: "24h", ttlMs: 24 * 60 * 60_000 },
  { id: "always", label: "Always", ttlMs: undefined },
];

/** Scope choices offered in the approval split menu and Trust Rules editor. */
export const TRUST_SCOPE_OPTIONS: readonly { readonly value: TrustScopeWire; readonly label: string }[] = [
  { value: "session", label: "This session" },
  { value: "bot", label: "This bot" },
  { value: "workspace", label: "This workspace" },
  { value: "global", label: "Global" },
];

const MUTATING_MCP_VERB_RE =
  /(?:^|[_-])(delete|remove|drop|destroy|purge|truncate|send|post|publish|write|create|update|edit|put|patch|modify|exec|run|kill|stop|revoke|reset|clear|wipe|move|rename|install|deploy)(?:$|[_-])/i;

/** Minimal approval metadata consumed by the tone, copy, and suggestion rules. */
export interface ApprovalContextInput {
  readonly toolName: string;
  readonly args?: unknown;
  readonly effect?: string;
  readonly pauseReasonKind?: PauseReasonKindWire;
  readonly reason?: string;
  readonly callsUsed?: number;
  readonly maxCalls?: number;
  /** Optional server-computed TrustGrant suggestions (takes precedence over offline UI heuristics). */
  readonly suggestedGrants?: readonly ApprovalGrantOption[];
}

/** Split an MCP `<server>/<tool>` name into server and tool parts. */
export function splitMcpApprovalTool(
  toolName: string,
): { readonly server: string; readonly tool: string } | undefined {
  const idx = toolName.indexOf("/");
  if (idx <= 0 || idx >= toolName.length - 1) return undefined;
  return { server: toolName.slice(0, idx), tool: toolName.slice(idx + 1) };
}

/** True when the paused call is destructive or an MCP annotation rug-pull (broad grants must be hidden). */
export function isDestructiveOrRugPull(req: ApprovalContextInput): boolean {
  return (
    req.effect === "destructive" ||
    req.pauseReasonKind === "destructive" ||
    req.pauseReasonKind === "mcp-annotations-changed"
  );
}

/** Visual hierarchy tone: `calm` (read/unannotated/expired), `warn` (write/unknown shell), `danger` (destructive/rug-pull). */
export function approvalToneOf(req: ApprovalContextInput): ApprovalCardTone {
  if (isDestructiveOrRugPull(req)) return "danger";
  if (
    req.effect === "write" ||
    req.pauseReasonKind === "write" ||
    req.pauseReasonKind === "shell-unknown-runner"
  ) {
    return "warn";
  }
  return "calm";
}

/** Human-readable effect badge label for the approval card header. */
export function approvalEffectLabelOf(req: ApprovalContextInput): string {
  if (req.pauseReasonKind === "mcp-annotations-changed") return "Annotations changed";
  if (req.effect === "destructive" || req.pauseReasonKind === "destructive") return "Destructive";
  if (req.effect === "write" || req.pauseReasonKind === "write") return "Write";
  if (req.pauseReasonKind === "shell-unknown-runner") return "Shell command";
  if (req.pauseReasonKind === "grant-expired") return "Grant expired";
  if (req.pauseReasonKind === "mcp-untrusted-readonly-hint") return "Read-only hint";
  if (req.effect === "read") return "Read";
  return "Unannotated";
}

/** Plain-English explanation of why the call paused, keyed by structured `pauseReasonKind`. */
export function pauseReasonCalloutOf(req: ApprovalContextInput): string {
  const mcp = splitMcpApprovalTool(req.toolName);
  switch (req.pauseReasonKind) {
    case "mcp-untrusted-readonly-hint":
      return mcp
        ? `${mcp.server} marks this tool read-only, but hints are not trusted yet.`
        : "This MCP server marks this tool read-only, but hints are not trusted yet.";
    case "mcp-unannotated":
      return mcp
        ? `Unannotated MCP tool on ${mcp.server} — side effects are not declared.`
        : "Unannotated MCP tool — side effects are not declared.";
    case "mcp-annotations-changed":
      return `Tool annotations changed on ${req.toolName} — previous grant was ignored.`;
    case "shell-unknown-runner":
      return "Unrecognized shell command — review the command before running.";
    case "grant-expired": {
      if (req.callsUsed !== undefined && req.maxCalls !== undefined) {
        return `Previous grant expired (used ${req.callsUsed}/${req.maxCalls} calls). Renew or approve once.`;
      }
      return "Previous grant expired. Renew or approve once.";
    }
    case "destructive":
      return "Destructive action — always requires explicit approval.";
    case "write":
      return "Modifies workspace files or external state.";
    default: {
      if (req.reason && req.reason.trim().length > 0) return req.reason.trim();
      if (mcp) return `MCP tool on ${mcp.server} requires approval under the current posture.`;
      return "The run is paused here until you decide.";
    }
  }
}

/**
 * Extract a single safe runner-aware shell token-prefix (`bun test`, `bun run repo`, `cargo check`)
 * for a simple or single-runner compound command, or `undefined` if unsafe, multi-runner, complex,
 * or bare interpreter/launcher.
 */
export function extractSafeShellGrantPrefix(args: unknown): string | undefined {
  const analysis = analyzeShellCommandOffline(args);
  if (!analysis || analysis.safeFloorHit || analysis.hasComplex || analysis.hasUngrantable) {
    return undefined;
  }
  return analysis.prefixes.length === 1 ? analysis.prefixes[0] : undefined;
}

/** Extract a relative directory glob (e.g. `src/**`) from filesystem tool args when safe. */
export function extractFsGrantGlob(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const raw =
    (args as Record<string, unknown>).path ??
    (args as Record<string, unknown>).filePath ??
    (args as Record<string, unknown>).file;
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("..")) return undefined;
  const stripped = cleaned.startsWith("/") ? cleaned.slice(1) : cleaned;
  const slashIdx = stripped.lastIndexOf("/");
  if (slashIdx <= 0) return undefined;
  const dir = stripped.slice(0, slashIdx);
  return dir.length > 0 ? `${dir}/**` : undefined;
}

/**
 * Build context-smart split-button grant options for an approval request.
 * Strictly returns `[]` for `destructive` or `mcp-annotations-changed` calls.
 * When the server attaches `req.suggestedGrants`, returns it verbatim (after Safe Floor checks).
 */
export function suggestGrantOptionsForApproval(
  req: ApprovalContextInput,
  ctx: { readonly hasWorkspace?: boolean } = {},
): readonly ApprovalGrantOption[] {
  if (isDestructiveOrRugPull(req)) return [];
  if (req.suggestedGrants !== undefined) return req.suggestedGrants;

  const mcp = splitMcpApprovalTool(req.toolName);
  if (mcp) {
    const isUntrustedReadOnlyHint = req.pauseReasonKind === "mcp-untrusted-readonly-hint";
    const isNonMutatingUnannotated =
      req.pauseReasonKind === "mcp-unannotated" && !MUTATING_MCP_VERB_RE.test(mcp.tool);
    const perToolOpt: ApprovalGrantOption = {
      id: "mcp-tool",
      label: `Allow ${req.toolName}`,
      detail: `Remember ${mcp.tool} on ${mcp.server}`,
      target: `mcp:${mcp.server}:${mcp.tool}`,
      defaultScope: "session",
      effectCeiling: req.effect === "read" || isUntrustedReadOnlyHint ? "read" : "write",
      ...(isUntrustedReadOnlyHint ? { mcpTrustMode: "trust-hints" as const } : {}),
    };
    const serverReadOnlyOpt: ApprovalGrantOption = {
      id: "mcp-server-readonly",
      label: `Allow read-only tools on ${mcp.server}`,
      detail: `Skip prompts for read-only calls on ${mcp.server}`,
      target: `mcp:${mcp.server}:*`,
      defaultScope: "workspace",
      effectCeiling: "read",
      mcpTrustMode: "read-only-server",
    };
    const out: ApprovalGrantOption[] = isNonMutatingUnannotated
      ? [serverReadOnlyOpt, perToolOpt]
      : [perToolOpt, serverReadOnlyOpt];
    if (req.pauseReasonKind === "mcp-untrusted-readonly-hint") {
      out.push({
        id: "mcp-trust-hints",
        label: `Trust read-only hints on ${mcp.server}`,
        detail: "Honor readOnlyHint annotations declared by this server",
        target: `mcp:${mcp.server}:*`,
        defaultScope: "global",
        effectCeiling: "read",
        mcpTrustMode: "trust-hints",
      });
    }
    return out;
  }

  if (req.toolName === "shell-execute" || req.toolName === "shell_execute") {
    const analysis = analyzeShellCommandOffline(req.args);
    if (!analysis || analysis.safeFloorHit) return [];
    if (analysis.hasComplex) {
      const exactTarget = `shell-exact:${analysis.trimmedCommand}`;
      return [
        {
          id: "shell-exact-session",
          label: "Allow this exact command in this session",
          detail: "Matches this exact command only for the current session",
          target: exactTarget,
          targets: [exactTarget],
          defaultScope: "session",
          effectCeiling: "write",
          exactCommandFallback: true,
        },
      ];
    }
    if (analysis.hasUngrantable || analysis.prefixes.length === 0) return [];
    const defaultScope: TrustScopeWire = ctx.hasWorkspace ? "workspace" : "session";
    if (analysis.prefixes.length === 1) {
      const prefix = analysis.prefixes[0]!;
      return [
        {
          id: "shell-prefix",
          label: `Allow "${prefix}" commands`,
          detail: "Matches exact command prefix on argument boundaries",
          target: `shell:${prefix}`,
          targets: [`shell:${prefix}`],
          defaultScope,
          effectCeiling: "write",
        },
      ];
    }
    const allTargets = analysis.prefixes.map((p) => `shell:${p}`);
    return [
      {
        id: "shell-prefix-bundle",
        label: `Allow ${analysis.prefixes.map((p) => `"${p}"`).join(" + ")}`,
        detail: "Trusts all unrecognized commands in this chain",
        target: allTargets[0]!,
        targets: allTargets,
        defaultScope,
        effectCeiling: "write",
      },
      ...analysis.prefixes.map((prefix, idx): ApprovalGrantOption => ({
        id: `shell-prefix-${idx}`,
        label: `Allow "${prefix}" commands`,
        detail: "Matches exact command prefix on argument boundaries",
        target: `shell:${prefix}`,
        targets: [`shell:${prefix}`],
        defaultScope,
        effectCeiling: "write",
      })),
    ];
  }

  if (req.toolName === "file-write" || req.toolName === "file-edit") {
    const glob = extractFsGrantGlob(req.args);
    const out: ApprovalGrantOption[] = [];
    if (glob && ctx.hasWorkspace) {
      out.push({
        id: "path-glob",
        label: `Allow ${req.toolName} in ${glob}`,
        detail: "Scoped strictly to this workspace root",
        target: `path:${req.toolName}:${glob}`,
        defaultScope: "workspace",
        effectCeiling: "write",
      });
    }
    out.push({
      id: "tool-session",
      label: `Allow ${req.toolName} in this session`,
      detail: "Skip repeat prompts for this tool in the current session",
      target: `tool:${req.toolName}`,
      defaultScope: "session",
      effectCeiling: "write",
    });
    return out;
  }

  return [
    {
      id: "tool-exact",
      label: `Allow ${req.toolName}`,
      detail: "Remember approval for this tool",
      target: `tool:${req.toolName}`,
      defaultScope: "session",
      effectCeiling: req.effect === "read" ? "read" : "write",
    },
  ];
}

/** Label for the primary approval button (handles single call vs grouped batch with partial selection). */
export function batchApproveButtonLabel(
  batch: PendingApprovalBatchWire | undefined,
  selectedCount: number,
): string {
  const total = batch?.items.length ?? 0;
  if (total <= 1) return "Approve once";
  if (selectedCount === total) return `Approve all (${total})`;
  if (selectedCount === 0) return `Deny all (${total})`;
  return `Approve ${selectedCount} of ${total}`;
}
