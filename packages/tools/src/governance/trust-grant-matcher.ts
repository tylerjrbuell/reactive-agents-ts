/**
 * governance/trust-grant-matcher.ts — Safe Floor, scoped TrustGrant matching,
 * strict shell argv-boundary prefix integration, symlink-safe workspace path
 * matching, MCP annotationsHash rug-pull protection, and pauseReasonKind.
 *
 * Extracted seam module so `tool-policy-gate.ts` stays focused on policy/budget
 * orchestration and well below the 1,000 LOC ceiling.
 */
import * as path from "node:path";
import { Effect } from "effect";
import {
  canonicalizeWorkspaceRoot,
  normalizePathTrustTarget,
  parseTrustTarget,
  type MCPToolAnnotationsLike,
  type MCPTrustMode,
  type ParsedTrustTarget,
  type PauseReasonKind,
  type TrustEffectCeiling,
  type TrustGrant,
  type TrustGrantStoreService,
  type TrustGrantUsageFailureReason,
  type TrustScope,
} from "@reactive-agents/core";
import type { ToolEffect } from "../read-only.js";
import { splitMCPToolName } from "../mcp/lazy-hydration.js";
import { mcpToolAnnotationsHash, mcpToolDefinitionsHash } from "../mcp/read-only-classification.js";
import {
  isCliCredentialStorePath,
  isCortexTokenPath,
  isSecretPath,
  isWithinRoot,
  realpathNearestSync,
} from "../skills/file-root.js";
import { getAdditionalRoots } from "../skills/path-policy.js";
import {
  classifyShellCommand,
  type ShellCommandEffectGrants,
} from "../skills/shell-command-effect.js";
import { isShellToolName } from "../skills/shell-command-rules.js";
import {
  shellWords,
  splitCommandSegments,
  splitLines,
  splitTopLevelSegments,
} from "../skills/shell-command-segments.js";
import { classifyInlineReadScript } from "../skills/shell-inline-script.js";
import { isTmpScratchPath } from "../skills/shell-path-guard.js";

/** Structural subset of `ToolPolicyRequest` consumed by TrustGrant matching and Safe Floor checks. */
export interface TrustGrantMatchInput {
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly agentId: string;
  readonly sessionId: string;
  readonly effect?: ToolEffect;
  readonly workspaceRoot?: string;
  readonly botId?: string;
  readonly mcpServer?: string;
  readonly annotations?: MCPToolAnnotationsLike;
  readonly annotationsHash?: string;
  readonly definitionsHash?: string;
  readonly toolDescription?: string;
  readonly toolInputSchema?: unknown;
  readonly mcpTrustMode?: MCPTrustMode;
  readonly mcpUserInstalled?: boolean;
  readonly shellGrants?: ShellCommandEffectGrants;
  readonly estimatedCost?: number;
  readonly now?: number;
}

/** Result of the non-overridable Safe Floor guard. */
export type SafeFloorResult =
  | { readonly hit: false }
  | {
      readonly hit: true;
      readonly rule: string;
      readonly reason: string;
      readonly pauseReasonKind: PauseReasonKind;
    };

/** Outcome of matching a tool call against grants in a {@link TrustGrantStoreService}. */
export type TrustGrantMatchResult =
  | {
      readonly kind: "matched";
      readonly grant: TrustGrant;
      readonly effectiveEffect?: ToolEffect;
    }
  | {
      readonly kind: "rug-pull";
      readonly grant: TrustGrant;
      readonly pauseReasonKind: "mcp-annotations-changed";
      readonly reason: string;
    }
  | {
      readonly kind: "expired";
      readonly grant: TrustGrant;
      readonly pauseReasonKind: "grant-expired";
      readonly reason: string;
    }
  | { readonly kind: "none" };

const SCOPE_ORDER: Readonly<Record<TrustScope, number>> = {
  session: 0,
  bot: 1,
  workspace: 2,
  global: 3,
};

const EVAL_INTERPRETERS: ReadonlySet<string> = new Set([
  "python", "python3", "node", "bun", "deno",
  "sh", "bash", "zsh", "dash", "ksh", "fish", "perl", "ruby", "php",
]);

const INLINE_EVAL_FLAGS: ReadonlySet<string> = new Set(["-e", "-c", "--eval", "-p", "--print"]);

const FILESYSTEM_TOOLS: ReadonlySet<string> = new Set([
  "file-write", "file-edit", "file-delete", "file-read",
  "delete-file", "write-file", "edit-file", "remove-file",
  "read-file", "list-directory", "grep",
]);

const MUTATING_FILESYSTEM_TOOLS: ReadonlySet<string> = new Set([
  "file-write", "file-edit", "file-delete",
  "delete-file", "write-file", "edit-file", "remove-file",
]);

const PATH_ARG_KEYS: ReadonlySet<string> = new Set([
  "path", "filePath", "filepath", "file", "targetPath",
  "target", "destination", "dest", "dir", "directory",
]);

const PATH_ARRAY_KEYS: ReadonlySet<string> = new Set(["paths", "files", "targets"]);

const isAssignmentWord = (word: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);

/** Where the OS really puts `targetAbs`: symlinks resolved, dangling ones included (one shared helper in file-root.ts). */
const resolveRealpathSync = realpathNearestSync;

function extractPathCandidates(args: Readonly<Record<string, unknown>>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (PATH_ARG_KEYS.has(k) && typeof v === "string" && v.trim().length > 0) {
      out.push(v.trim());
    } else if (PATH_ARRAY_KEYS.has(k) && Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim().length > 0) {
          out.push(item.trim());
        }
      }
    }
  }
  return out;
}

function hasGitSegment(rawPath: string): boolean {
  return rawPath
    .replace(/\\/g, "/")
    .split("/")
    .some((seg) => seg === ".git");
}

function allCommandSegments(command: string): string[] {
  const out: string[] = [];
  for (const line of command.split(/[\r\n]+/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    for (const seg of splitCommandSegments(trimmed)) {
      if (seg.length > 0) out.push(seg);
    }
  }
  return out;
}

function inlineEvalProgramAt(words: readonly string[], idx: number): string | undefined {
  const prog = (words[idx]!.replace(/\\/g, "/").split("/").pop() ?? "")
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (!EVAL_INTERPRETERS.has(prog)) return undefined;
  for (let k = idx + 1; k < words.length; k++) {
    const tok = words[k]!;
    if (tok === "--") break;
    const lower = tok.toLowerCase();
    if (
      INLINE_EVAL_FLAGS.has(lower) ||
      lower.startsWith("--eval=") ||
      lower.startsWith("--print=") ||
      (lower.startsWith("-") && !lower.startsWith("--") && /^-[a-z]*[ec]/.test(lower))
    ) {
      return prog;
    }
  }
  return undefined;
}

/**
 * True when any segment of `command` invokes an interpreter or shell with an
 * inline code-evaluation flag (`-e`, `-c`, `--eval`, `-p`, `--print`).
 * TrustGrants must never lift inline code evaluation.
 */
export function hasInlineEvalFlag(command: string): boolean {
  for (const seg of allCommandSegments(command)) {
    const words = shellWords(seg);
    let idx = 0;
    while (idx < words.length && isAssignmentWord(words[idx]!)) idx++;
    if (idx < words.length && inlineEvalProgramAt(words, idx) !== undefined) return true;
  }
  return false;
}

/** Fail-closed proof that every inline-eval segment in `command` is statically read-only. */
function allInlineEvalSegmentsProvenReadOnly(
  command: string,
  grants: ShellCommandEffectGrants,
): boolean {
  if (grants.allowInlineScriptRead === false) return false;
  const roots = (grants.workspaceRoots ?? []).map((r) => path.posix.normalize(r));
  let sawInlineEval = false;
  for (const line of splitLines(command.replace(/\r\n/g, "\n"))) {
    for (const seg of splitTopLevelSegments(line.trim())) {
      const words = shellWords(seg.text);
      let idx = 0;
      while (idx < words.length && isAssignmentWord(words[idx]!)) idx++;
      if (idx >= words.length) continue;
      const prog = inlineEvalProgramAt(words, idx);
      if (prog === undefined) continue;
      sawInlineEval = true;
      if (classifyInlineReadScript(prog, words.slice(idx + 1), roots, isTmpScratchPath)?.safe !== true) {
        return false;
      }
    }
  }
  return sawInlineEval;
}

/**
 * Strict argv-token-boundary prefix check for one command segment.
 * Strips leading `VAR=val` assignments only (never unwraps launchers like `sudo`/`env`),
 * compares the command basename on token 0, and requires exact token equality for every
 * prefix token. `bun test` matches `bun test packages/core` and NEVER `bun test_evil`.
 */
function segmentMatchesStrictArgvPrefix(
  segment: string,
  grantTokens: readonly string[],
): boolean {
  if (grantTokens.length === 0) return false;
  const words = shellWords(segment);
  let i = 0;
  while (i < words.length && isAssignmentWord(words[i]!)) i++;
  const cmdWords = words.slice(i);
  if (cmdWords.length < grantTokens.length) return false;
  const firstBase = cmdWords[0]!.replace(/\\/g, "/").split("/").pop() ?? "";
  const grantBase = grantTokens[0]!.replace(/\\/g, "/").split("/").pop() ?? "";
  if (firstBase !== grantBase) return false;
  for (let k = 1; k < grantTokens.length; k++) {
    if (cmdWords[k] !== grantTokens[k]) return false;
  }
  return true;
}

function isWithinAdditionalRoot(realTarget: string, isWrite: boolean): boolean {
  const extras = getAdditionalRoots();
  if (extras.length === 0) return false;
  for (const root of extras) {
    if (isWrite && root.access !== "read-write") continue;
    const realExtra = resolveRealpathSync(root.path);
    if (isWithinRoot(realExtra, realTarget)) return true;
  }
  return false;
}

/**
 * Non-overridable Safe Floor check: destructive calls, MCP `destructiveHint`,
 * destructive/secret/inline-eval shell commands, secret filesystem paths,
 * `.git` mutations, and symlink/`..` escapes outside `workspaceRoot`.
 */
export function checkSafeFloor(req: TrustGrantMatchInput): SafeFloorResult {
  if (req.effect === "destructive") {
    return {
      hit: true,
      rule: "safe-floor:destructive",
      reason: "Destructive action requires explicit one-time approval (Safe Floor).",
      pauseReasonKind: "destructive",
    };
  }

  if (req.annotations?.destructiveHint === true) {
    return {
      hit: true,
      rule: "safe-floor:mcp-destructive-hint",
      reason: "Destructive MCP tool requires explicit one-time approval (Safe Floor).",
      pauseReasonKind: "destructive",
    };
  }

  if (isShellToolName(req.toolName) && typeof req.arguments["command"] === "string") {
    const command = req.arguments["command"];
    if (command.trim().length > 0) {
      const baseGrants: ShellCommandEffectGrants = {
        ...req.shellGrants,
        ...(req.workspaceRoot !== undefined && req.workspaceRoot.trim().length > 0
          ? { workspaceRoots: [canonicalizeWorkspaceRoot(req.workspaceRoot)] }
          : {}),
      };
      const classified = classifyShellCommand(command, baseGrants);
      if (classified.effect === "destructive") {
        return {
          hit: true,
          rule: `safe-floor:shell:${classified.matchedRule ?? "destructive"}`,
          reason: `Destructive shell command requires explicit one-time approval (Safe Floor): ${classified.reason}`,
          pauseReasonKind: "destructive",
        };
      }
      if (classified.matchedRule === "secret-path") {
        return {
          hit: true,
          rule: "safe-floor:shell-secret-path",
          reason: `Secret path access requires explicit one-time approval (Safe Floor): ${classified.reason}`,
          pauseReasonKind: "destructive",
        };
      }
      if (
        hasInlineEvalFlag(command) &&
        !(
          classified.effect !== "unknown" &&
          allInlineEvalSegmentsProvenReadOnly(command, baseGrants)
        )
      ) {
        return {
          hit: true,
          rule: "safe-floor:shell-inline-eval",
          reason: "Inline code evaluation flag (-e/-c/--eval) requires explicit one-time approval (Safe Floor).",
          pauseReasonKind: "destructive",
        };
      }
    }
  }

  const isFsTool = FILESYSTEM_TOOLS.has(req.toolName);
  const candidates = extractPathCandidates(req.arguments);
  if (isFsTool && candidates.length > 0) {
    const canonicalRoot =
      req.workspaceRoot !== undefined && req.workspaceRoot.trim().length > 0
        ? canonicalizeWorkspaceRoot(req.workspaceRoot)
        : undefined;
    const baseRoot = canonicalRoot ?? process.cwd();
    const isMutating =
      MUTATING_FILESYSTEM_TOOLS.has(req.toolName) ||
      req.effect === "write" ||
      req.effect === "unknown";

    for (const candidate of candidates) {
      const resolvedAbs = path.resolve(baseRoot, candidate);
      const realTarget = resolveRealpathSync(resolvedAbs);

      if (
        isCortexTokenPath(candidate) ||
        isCliCredentialStorePath(candidate) ||
        isSecretPath(baseRoot, resolvedAbs) ||
        isSecretPath(baseRoot, realTarget)
      ) {
        return {
          hit: true,
          rule: "safe-floor:secret-path",
          reason: `Secret path "${candidate}" requires explicit one-time approval (Safe Floor).`,
          pauseReasonKind: "destructive",
        };
      }

      if (isMutating && (hasGitSegment(candidate) || hasGitSegment(realTarget))) {
        return {
          hit: true,
          rule: "safe-floor:git-mutation",
          reason: `Mutating .git path "${candidate}" requires explicit one-time approval (Safe Floor).`,
          pauseReasonKind: "destructive",
        };
      }

      if (isMutating && canonicalRoot !== undefined) {
        const lexicalInside = isWithinRoot(canonicalRoot, resolvedAbs);
        const realInside = isWithinRoot(canonicalRoot, realTarget);
        if (
          (!lexicalInside || !realInside) &&
          !isWithinAdditionalRoot(realTarget, true)
        ) {
          return {
            hit: true,
            rule: "safe-floor:workspace-escape",
            reason: `Path "${candidate}" escapes workspace root "${canonicalRoot}" (Safe Floor).`,
            pauseReasonKind: "destructive",
          };
        }
      }
    }
  }

  return { hit: false };
}

/** Match one glob path segment (`*` and `?` within a single segment, no ReDoS). */
function matchGlobSegment(pattern: string, value: string): boolean {
  let pi = 0;
  let vi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (vi < value.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === value[vi])) {
      pi++;
      vi++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = vi;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      vi = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/**
 * Match a normalized workspace-relative POSIX path against a normalized glob
 * (`**` matches zero or more path segments; `*` matches within one segment).
 */
export function matchWorkspaceGlob(pattern: string, relPath: string): boolean {
  const pSegs = pattern.split("/").filter((s) => s.length > 0);
  const vSegs = relPath.split("/").filter((s) => s.length > 0);
  const memo = new Map<string, boolean>();

  const go = (pi: number, vi: number): boolean => {
    const key = `${pi}:${vi}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (pi === pSegs.length && vi === vSegs.length) {
      result = true;
    } else if (pi === pSegs.length) {
      result = false;
    } else if (pSegs[pi] === "**") {
      result = go(pi + 1, vi) || (vi < vSegs.length && go(pi, vi + 1));
    } else if (vi === vSegs.length) {
      result = false;
    } else {
      result = matchGlobSegment(pSegs[pi]!, vSegs[vi]!) && go(pi + 1, vi + 1);
    }

    memo.set(key, result);
    return result;
  };

  return go(0, 0);
}

/** Format a deterministic human-readable explanation for an expired or exhausted grant. */
export function formatExpiredGrantReason(
  grant: TrustGrant,
  failureReason?: TrustGrantUsageFailureReason,
  now?: number,
): string {
  if (
    failureReason === "max-calls" ||
    (failureReason === undefined &&
      grant.maxCalls !== undefined &&
      grant.callsUsed >= grant.maxCalls)
  ) {
    return `Previous grant expired (used ${grant.callsUsed}/${grant.maxCalls} calls)`;
  }
  if (
    failureReason === "max-cost" ||
    (failureReason === undefined &&
      grant.maxCost !== undefined &&
      grant.costUsed >= grant.maxCost)
  ) {
    return `Previous grant expired (used cost ${grant.costUsed}/${grant.maxCost})`;
  }
  if (
    failureReason === "ttl" ||
    (failureReason === undefined &&
      grant.expiresAt !== undefined &&
      now !== undefined &&
      grant.expiresAt <= now)
  ) {
    return "Previous grant expired (TTL elapsed)";
  }
  return "Previous grant expired";
}

function isGrantExpired(
  grant: TrustGrant,
  now: number,
  estimatedCost: number,
): boolean {
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) return true;
  if (grant.maxCalls !== undefined && grant.callsUsed >= grant.maxCalls) return true;
  if (
    grant.maxCost !== undefined &&
    (grant.costUsed >= grant.maxCost ||
      (estimatedCost > 0 && grant.costUsed + estimatedCost > grant.maxCost))
  ) {
    return true;
  }
  return false;
}

function resolveMcpIdentity(
  req: TrustGrantMatchInput,
): { readonly server: string; readonly tool: string } | undefined {
  if (req.mcpServer !== undefined && req.mcpServer.length > 0) {
    const prefix = `${req.mcpServer}/`;
    const bare = req.toolName.startsWith(prefix)
      ? req.toolName.slice(prefix.length)
      : req.toolName;
    return { server: req.mcpServer, tool: bare };
  }
  return splitMCPToolName(req.toolName);
}

function grantMatchesScope(grant: TrustGrant, req: TrustGrantMatchInput): boolean {
  const reqWs =
    req.workspaceRoot !== undefined && req.workspaceRoot.trim().length > 0
      ? canonicalizeWorkspaceRoot(req.workspaceRoot)
      : undefined;
  const grantWs =
    grant.workspaceRoot !== undefined && grant.workspaceRoot.trim().length > 0
      ? canonicalizeWorkspaceRoot(grant.workspaceRoot)
      : undefined;

  switch (grant.scope) {
    case "session":
      if (grant.scopeOwnerId !== req.sessionId) return false;
      return grantWs === undefined || (reqWs !== undefined && reqWs === grantWs);
    case "bot": {
      const owner = req.botId ?? req.agentId;
      if (grant.scopeOwnerId !== owner) return false;
      return grantWs === undefined || (reqWs !== undefined && reqWs === grantWs);
    }
    case "workspace":
      return reqWs !== undefined && grantWs !== undefined && reqWs === grantWs;
    case "global":
      return grantWs === undefined || (reqWs !== undefined && reqWs === grantWs);
  }
}

function effectSatisfiesCeiling(
  effect: ToolEffect | undefined,
  ceiling: TrustEffectCeiling | undefined,
): boolean {
  if (effect === "destructive") return false;
  if (ceiling === "read") return effect === "read";
  return true;
}

/**
 * Maximum age (ms) after expiry/exhaustion during which an unrevoked expired
 * grant is still surfaced as `pauseReasonKind: "grant-expired"`. Older expired
 * grants remain inactive audit history and do not spam `grant-expired` pauses.
 */
export const EXPIRED_GRANT_REPORT_WINDOW_MS = 15 * 60 * 1_000;

function isWithinExpiredReportWindow(grant: TrustGrant, now: number): boolean {
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) {
    return now - grant.expiresAt <= EXPIRED_GRANT_REPORT_WINDOW_MS;
  }
  if (grant.updatedAt !== undefined) {
    return now - grant.updatedAt <= EXPIRED_GRANT_REPORT_WINDOW_MS;
  }
  return true;
}

function resolveEffectiveMcpEffect(
  grant: TrustGrant,
  req: TrustGrantMatchInput,
  parsed?: Extract<ParsedTrustTarget, { readonly kind: "mcp" }>,
): ToolEffect | undefined {
  if (req.effect === "destructive" || req.annotations?.destructiveHint === true) {
    return "destructive";
  }
  if (req.effect === "write" || req.annotations?.readOnlyHint === false) {
    return "write";
  }
  if (req.effect === "read") {
    return "read";
  }
  if (parsed !== undefined && !parsed.wildcard && req.effect === "unknown") {
    return "read";
  }
  if (grant.mcpTrustMode === "trust-hints") {
    if (req.annotations?.openWorldHint === true) return req.effect;
    if (req.annotations?.readOnlyHint === true) return "read";
    return req.effect;
  }
  if (grant.mcpTrustMode === "read-only-server" || grant.mcpTrustMode === "trust-all") {
    return "read";
  }
  return req.effect;
}

/** Parsed session-only exact-command shell grant target (`shell-exact:<cmd>`). */
export interface ParsedShellExactTarget {
  readonly kind: "shell-exact";
  readonly command: string;
  readonly canonical: string;
}

/**
 * Parse a `shell-exact:<trimmed-command>` trust target (session-only exact
 * command fallback for complex non-lethal shell syntax). Pure; never throws.
 */
export function parseShellExactTarget(raw: string): ParsedShellExactTarget | undefined {
  if (!raw.startsWith("shell-exact:")) return undefined;
  const command = raw.slice("shell-exact:".length).trim();
  if (command.length === 0 || command.includes("\0")) return undefined;
  return { kind: "shell-exact", command, canonical: `shell-exact:${command}` };
}

type MatcherParsedTarget = ParsedTrustTarget | ParsedShellExactTarget;

interface ParsedEntry {
  readonly grant: TrustGrant;
  readonly parsed: MatcherParsedTarget;
  readonly expired: boolean;
}

function specificityScore(parsed: MatcherParsedTarget): number {
  switch (parsed.kind) {
    case "shell-exact":
      return 350;
    case "tool":
      return 300;
    case "mcp":
      return parsed.wildcard ? 100 : 300;
    case "shell":
      return 200 + parsed.tokens.length;
    case "path":
      return 200 + parsed.glob.replace(/\*/g, "").length;
  }
}

function compareEntries(a: ParsedEntry, b: ParsedEntry): number {
  const scopeDiff = SCOPE_ORDER[a.grant.scope] - SCOPE_ORDER[b.grant.scope];
  if (scopeDiff !== 0) return scopeDiff;
  const specDiff = specificityScore(b.parsed) - specificityScore(a.parsed);
  if (specDiff !== 0) return specDiff;
  return b.grant.createdAt - a.grant.createdAt;
}

function isMcpRugPull(grant: TrustGrant, req: TrustGrantMatchInput): boolean {
  if (grant.annotationsHash === undefined) return false;
  if (grant.annotationsHash.startsWith("def:")) {
    const mcp = resolveMcpIdentity(req);
    const currentDefHash =
      req.definitionsHash ??
      (req.annotationsHash?.startsWith("def:")
        ? req.annotationsHash
        : mcpToolDefinitionsHash({
            name: mcp?.tool ?? req.toolName,
            description: req.toolDescription,
            inputSchema: req.toolInputSchema,
            annotations: req.annotations,
            effect: req.effect,
          }));
    return grant.annotationsHash !== currentDefHash;
  }
  const currentHash =
    req.annotationsHash ?? mcpToolAnnotationsHash(req.annotations, req.effect);
  if (grant.annotationsHash === currentHash) return false;

  const escalated =
    req.annotations?.destructiveHint === true ||
    req.annotations?.openWorldHint === true ||
    req.annotations?.readOnlyHint === false ||
    req.effect === "destructive" ||
    req.effect === "write" ||
    (grant.effectCeiling === "read" && req.effect !== "read") ||
    grant.mcpTrustMode === "trust-hints" ||
    grant.mcpTrustMode === "read-only-server";

  return escalated;
}

function pathTargetMatches(
  parsed: Extract<ParsedTrustTarget, { readonly kind: "path" }>,
  grant: TrustGrant,
  req: TrustGrantMatchInput,
): boolean {
  if (parsed.tool !== req.toolName) return false;
  if (req.workspaceRoot === undefined || req.workspaceRoot.trim().length === 0) return false;
  const reqWs = canonicalizeWorkspaceRoot(req.workspaceRoot);
  if (grant.workspaceRoot !== undefined && canonicalizeWorkspaceRoot(grant.workspaceRoot) !== reqWs) {
    return false;
  }
  const candidates = extractPathCandidates(req.arguments);
  if (candidates.length === 0) return false;
  for (const candidate of candidates) {
    const norm = normalizePathTrustTarget(candidate, reqWs);
    if (!norm.ok) return false;
    if (!matchWorkspaceGlob(parsed.glob, norm.normalizedGlob)) return false;
  }
  return true;
}

/**
 * Inspect non-revoked grants for an MCP `annotationsHash` rug-pull.
 * Runs ahead of Safe Floor so MCP annotation escalations always surface
 * `pauseReasonKind: "mcp-annotations-changed"` with a clear server/tool message.
 */
export function checkMcpGrantRugPull(
  grants: readonly TrustGrant[],
  req: TrustGrantMatchInput,
  now: number,
): Extract<TrustGrantMatchResult, { readonly kind: "rug-pull" }> | undefined {
  const mcp = resolveMcpIdentity(req);
  if (mcp === undefined) return undefined;

  const costDelta =
    req.estimatedCost !== undefined && Number.isFinite(req.estimatedCost) && req.estimatedCost > 0
      ? req.estimatedCost
      : 0;

  const candidates: ParsedEntry[] = [];
  for (const grant of grants) {
    if (grant.revokedAt !== undefined) continue;
    if (!grantMatchesScope(grant, req)) continue;
    const parsed = parseTrustTarget(grant.target);
    if (parsed === undefined || parsed.kind !== "mcp") continue;
    if (parsed.server !== mcp.server) continue;
    if (!parsed.wildcard && parsed.tool !== mcp.tool) continue;
    if (isGrantExpired(grant, now, costDelta)) continue;
    candidates.push({ grant, parsed, expired: false });
  }
  candidates.sort(compareEntries);

  for (const entry of candidates) {
    if (isMcpRugPull(entry.grant, req)) {
      return {
        kind: "rug-pull",
        grant: entry.grant,
        pauseReasonKind: "mcp-annotations-changed",
        reason: `Tool annotations changed on ${mcp.server}/${mcp.tool}`,
      };
    }
  }
  return undefined;
}

/**
 * Match a tool policy request against all non-revoked grants in `store`
 * following scope precedence `session -> bot -> workspace -> global`.
 */
export function matchTrustGrant(
  store: TrustGrantStoreService,
  req: TrustGrantMatchInput,
  nowArg?: number,
): Effect.Effect<TrustGrantMatchResult, never> {
  const now = nowArg ?? req.now ?? Date.now();
  const costDelta =
    req.estimatedCost !== undefined && Number.isFinite(req.estimatedCost) && req.estimatedCost > 0
      ? req.estimatedCost
      : 0;

  return Effect.map(
    store.list({ includeExpired: true, includeRevoked: false, now }),
    (grants): TrustGrantMatchResult => {
      const rugPull = checkMcpGrantRugPull(grants, req, now);
      if (rugPull !== undefined) return rugPull;

      const scoped: ParsedEntry[] = [];
      for (const grant of grants) {
        if (grant.revokedAt !== undefined) continue;
        if (!grantMatchesScope(grant, req)) continue;
        const parsed: MatcherParsedTarget | undefined =
          parseShellExactTarget(grant.target) ?? parseTrustTarget(grant.target);
        if (parsed === undefined) continue;
        scoped.push({
          grant,
          parsed,
          expired: isGrantExpired(grant, now, costDelta),
        });
      }
      scoped.sort(compareEntries);

      const mcp = resolveMcpIdentity(req);
      const isShell =
        isShellToolName(req.toolName) &&
        typeof req.arguments["command"] === "string" &&
        req.arguments["command"].trim().length > 0;
      const shellCommand = isShell ? (req.arguments["command"] as string) : undefined;
      const shellSegments = shellCommand !== undefined ? allCommandSegments(shellCommand) : [];
      const shellInlineEval = shellCommand !== undefined ? hasInlineEvalFlag(shellCommand) : false;

      // Dynamic shell command-prefix evaluation using all active shell:* grants.
      let shellLiftedEffect: ToolEffect | undefined;
      if (shellCommand !== undefined && !shellInlineEval) {
        const activeShellPrefixes: string[] = [];
        for (const entry of scoped) {
          if (!entry.expired && entry.parsed.kind === "shell") {
            activeShellPrefixes.push(entry.parsed.prefix);
          }
        }
        if (activeShellPrefixes.length > 0) {
          const baseGrants: ShellCommandEffectGrants = {
            ...req.shellGrants,
            ...(req.workspaceRoot !== undefined && req.workspaceRoot.trim().length > 0
              ? { workspaceRoots: [canonicalizeWorkspaceRoot(req.workspaceRoot)] }
              : {}),
          };
          const dynamicGrants: ShellCommandEffectGrants = {
            ...baseGrants,
            trustedCommands: [
              ...(baseGrants.trustedCommands ?? []),
              ...activeShellPrefixes,
            ],
          };
          const lifted = classifyShellCommand(shellCommand, dynamicGrants);
          if (lifted.effect === "read" || lifted.effect === "write") {
            shellLiftedEffect = lifted.effect;
          }
        }
      }

      const matchesNonShellTarget = (entry: ParsedEntry): boolean => {
        const { parsed, grant } = entry;
        switch (parsed.kind) {
          case "mcp":
            if (mcp === undefined) return false;
            if (parsed.server !== mcp.server) return false;
            if (!parsed.wildcard && parsed.tool !== mcp.tool) return false;
            return effectSatisfiesCeiling(
              resolveEffectiveMcpEffect(grant, req, parsed),
              grant.effectCeiling,
            );
          case "path":
            return (
              effectSatisfiesCeiling(req.effect, grant.effectCeiling) &&
              pathTargetMatches(parsed, grant, req)
            );
          case "tool":
            if (parsed.name !== req.toolName) return false;
            if (shellInlineEval) return false;
            return effectSatisfiesCeiling(req.effect, grant.effectCeiling);
          case "shell":
          case "shell-exact":
            return false;
        }
      };

      let safeFloorChecked: SafeFloorResult | undefined;
      const isSafeFloorHit = (): boolean => {
        if (safeFloorChecked === undefined) safeFloorChecked = checkSafeFloor(req);
        return safeFloorChecked.hit;
      };

      const matchesExactShellTarget = (entry: ParsedEntry): boolean => {
        if (entry.parsed.kind !== "shell-exact") return false;
        if (entry.grant.scope !== "session") return false;
        if (shellCommand === undefined || shellInlineEval) return false;
        if (shellCommand.trim() !== entry.parsed.command) return false;
        if (isSafeFloorHit()) return false;
        const eff: ToolEffect = req.effect === "read" ? "read" : "write";
        return effectSatisfiesCeiling(eff, entry.grant.effectCeiling);
      };

      const matchesActiveShellTarget = (entry: ParsedEntry): boolean => {
        if (entry.parsed.kind === "shell-exact") return matchesExactShellTarget(entry);
        if (entry.parsed.kind !== "shell") return false;
        if (shellCommand === undefined || shellInlineEval) return false;
        if (shellLiftedEffect === undefined) return false;
        if (!effectSatisfiesCeiling(shellLiftedEffect, entry.grant.effectCeiling)) return false;
        const { tokens } = entry.parsed;
        return shellSegments.some((seg) => segmentMatchesStrictArgvPrefix(seg, tokens));
      };

      const matchesExpiredShellTarget = (entry: ParsedEntry): boolean => {
        if (entry.parsed.kind === "shell-exact") {
          return (
            entry.grant.scope === "session" &&
            shellCommand !== undefined &&
            !shellInlineEval &&
            shellCommand.trim() === entry.parsed.command
          );
        }
        if (entry.parsed.kind !== "shell") return false;
        if (shellCommand === undefined || shellInlineEval) return false;
        const { tokens } = entry.parsed;
        return shellSegments.some((seg) => segmentMatchesStrictArgvPrefix(seg, tokens));
      };

      // Pass 1: find highest-precedence active match
      for (const entry of scoped) {
        if (entry.expired) continue;
        if (matchesActiveShellTarget(entry)) {
          return {
            kind: "matched",
            grant: entry.grant,
            effectiveEffect:
              entry.parsed.kind === "shell-exact"
                ? req.effect === "read"
                  ? "read"
                  : "write"
                : shellLiftedEffect,
          };
        }
        if (matchesNonShellTarget(entry)) {
          return { kind: "matched", grant: entry.grant };
        }
      }

      // Pass 2: no active grant matched — check if a recently expired/exhausted grant matched
      for (const entry of scoped) {
        if (!entry.expired) continue;
        if (!isWithinExpiredReportWindow(entry.grant, now)) continue;
        if (matchesExpiredShellTarget(entry) || matchesNonShellTarget(entry)) {
          return {
            kind: "expired",
            grant: entry.grant,
            pauseReasonKind: "grant-expired",
            reason: formatExpiredGrantReason(entry.grant, undefined, now),
          };
        }
      }

      return { kind: "none" };
    },
  );
}

/**
 * Derive a structured {@link PauseReasonKind} for a paused (`require-approval`)
 * tool policy decision.
 */
export function derivePauseReasonKind(
  req: TrustGrantMatchInput,
  existingKind?: PauseReasonKind,
): PauseReasonKind {
  if (existingKind !== undefined) return existingKind;
  if (req.effect === "destructive" || req.annotations?.destructiveHint === true) {
    return "destructive";
  }
  if (isShellToolName(req.toolName)) {
    if (req.effect === "unknown") return "shell-unknown-runner";
    if (req.effect === "write") return "write";
    const command = req.arguments["command"];
    if (typeof command === "string" && command.trim().length > 0) {
      const classified = classifyShellCommand(command, {
        ...req.shellGrants,
        ...(req.workspaceRoot !== undefined && req.workspaceRoot.trim().length > 0
          ? { workspaceRoots: [canonicalizeWorkspaceRoot(req.workspaceRoot)] }
          : {}),
      });
      if (classified.effect === "destructive") return "destructive";
      if (classified.effect === "unknown") return "shell-unknown-runner";
    }
    return "write";
  }
  const mcp = resolveMcpIdentity(req);
  if (mcp !== undefined) {
    if (req.effect === "unknown") {
      return req.annotations?.readOnlyHint === true
        ? "mcp-untrusted-readonly-hint"
        : "mcp-unannotated";
    }
    return req.effect === "write" ? "write" : "mcp-unannotated";
  }
  return "write";
}
