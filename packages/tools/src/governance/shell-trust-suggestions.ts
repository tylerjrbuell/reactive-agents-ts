/**
 * governance/shell-trust-suggestions.ts — Single-source compound shell
 * decomposition and scoped TrustGrant suggestion engine.
 *
 * Reuses `splitTopLevelSegments`, `classifyShellCommand`, `hasInlineEvalFlag`,
 * and `checkSafeFloor` so UI approval prompts and runtime policy evaluation
 * never drift on compound shell commands (`&&`, `||`, `;`, `|`, newlines).
 *
 * Pure and deterministic: zero I/O, zero model calls.
 */
import {
  canonicalizeWorkspaceRoot,
  validateTrustTarget,
  type MCPToolAnnotationsLike,
  type MCPTrustMode,
  type PauseReasonKind,
  type TrustEffectCeiling,
  type TrustScope,
} from "@reactive-agents/core";
import type { ToolEffect } from "../read-only.js";
import { splitMCPToolName } from "../mcp/lazy-hydration.js";
import {
  classifyShellCommand,
  splitLines,
  splitTopLevelSegments,
  type ShellCommandEffectGrants,
} from "../skills/shell-command-effect.js";
import { isShellToolName } from "../skills/shell-command-rules.js";
import { isRedirectAmpersand, shellWords } from "../skills/shell-command-segments.js";
import {
  checkSafeFloor,
  hasInlineEvalFlag,
  parseShellExactTarget,
  type ParsedShellExactTarget,
} from "./trust-grant-matcher.js";

export { parseShellExactTarget, type ParsedShellExactTarget };

/** Per-segment classification for a shell command line. */
export interface ShellSegmentClassification {
  readonly segment: string;
  readonly pipedFromPrev: boolean;
  readonly effect: ToolEffect;
  readonly matchedRule: string;
  readonly reason: string;
  readonly causedPause: boolean;
}

/** One suggested TrustGrant option returned by {@link suggestTrustGrantsForRequest}. */
export interface SuggestedTrustGrantOption {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly target: string;
  readonly targets?: readonly string[];
  readonly defaultScope: TrustScope;
  readonly effectCeiling?: TrustEffectCeiling;
  readonly mcpTrustMode?: MCPTrustMode;
  readonly exactCommandFallback?: boolean;
}

/** Input accepted by {@link suggestTrustGrantsForRequest}. */
export interface SuggestTrustGrantsRequest {
  readonly toolName: string;
  readonly args?: unknown;
  readonly effect?: ToolEffect;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly reason?: string;
  readonly hasWorkspace?: boolean;
  readonly workspaceRoot?: string;
  readonly shellGrants?: ShellCommandEffectGrants;
  readonly annotations?: MCPToolAnnotationsLike;
}

/** Bare shell launchers/privilege wrappers that must never be suggested as grants. */
const FORBIDDEN_LAUNCHERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "env",
  "xargs",
  "sudo",
  "su",
  "doas",
  "eval",
  "exec",
  "command",
  "nohup",
]);

/** Bare general-purpose interpreters that must never be granted as a single token. */
const BARE_INTERPRETERS: ReadonlySet<string> = new Set([
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "perl",
  "ruby",
  "php",
]);

/** Script runners whose `run` / `run-script` / `exec` / `dlx` subcommand requires a 3rd script token. */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["bun", "npm", "pnpm", "yarn"]);
const THREE_TOKEN_SCRIPT_SUBCMDS: ReadonlySet<string> = new Set(["run", "run-script", "exec", "dlx", "x"]);

/** CLI tools that always require `<cli> <noun> <verb>` (3 tokens), never bare `<cli>` or `<cli> <noun>`. */
const THREE_TOKEN_CLIS: ReadonlySet<string> = new Set(["gh", "rax"]);

/** CLI tools that require a non-flag subcommand/package token (2 tokens), never bare 1 token. */
const TWO_TOKEN_RUNNERS: ReadonlySet<string> = new Set([
  "bunx",
  "npx",
  "cargo",
  "git",
  "uv",
  "go",
  "make",
  "docker",
  "kubectl",
]);

/** Shell control-flow keywords marking non-prefixable complex syntax. */
const CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "{",
  "}",
  "!",
]);

const INLINE_EVAL_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "-c",
  "--eval",
  "-p",
  "--print",
]);

/** Safe read-only informational flags that print version/help and exit without running code. */
const SAFE_INFO_FLAGS: ReadonlySet<string> = new Set([
  "--version",
  "-v",
  "-V",
  "--help",
  "-h",
  "--revision",
]);

/** Interpreters where lowercase `-v` enables verbose interactive mode rather than printing version. */
const LOWERCASE_V_UNSAFE_PROGRAMS: ReadonlySet<string> = new Set([
  "python",
  "python3",
]);

const isSafeInfoFlagForProgram = (base0: string, tok: string | undefined): boolean =>
  tok !== undefined &&
  SAFE_INFO_FLAGS.has(tok) &&
  !(tok === "-v" && LOWERCASE_V_UNSAFE_PROGRAMS.has(base0));

const MUTATING_MCP_VERB_RE =
  /(?:^|[_-])(delete|remove|drop|destroy|purge|truncate|send|post|publish|write|create|update|edit|put|patch|modify|exec|run|kill|stop|revoke|reset|clear|wipe|move|rename|install|deploy)(?:$|[_-])/i;

const isEnvAssignment = (word: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);

const isSafeSubtoken = (tok: string | undefined): tok is string =>
  tok !== undefined &&
  tok.length > 0 &&
  !tok.startsWith("-") &&
  !tok.includes("/") &&
  !tok.includes("\\") &&
  !tok.includes(".") &&
  !/[\s;&|`><$*()]/.test(tok) &&
  !FORBIDDEN_LAUNCHERS.has(tok.toLowerCase());

const isSafePkgToken = (tok: string | undefined): tok is string =>
  tok !== undefined &&
  tok.length > 0 &&
  !tok.startsWith("-") &&
  !tok.startsWith(".") &&
  !tok.startsWith("/") &&
  !tok.includes("\\") &&
  !/[\s;&|`><$*()]/.test(tok) &&
  !FORBIDDEN_LAUNCHERS.has(tok.toLowerCase());

const hasUnquotedHeredoc = (command: string): boolean => {
  const firstLine = command.split(/\r?\n/, 1)[0] ?? "";
  let q: "'" | '"' | null = null;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i]!;
    if (q !== null) {
      if (ch === q) q = null;
      else if (q === '"' && ch === "\\") i++;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if (ch === "<" && firstLine[i + 1] === "<" && firstLine[i + 2] !== "<") {
      return true;
    }
  }
  return false;
};

/**
 * Decompose `command` into top-level segments using `splitTopLevelSegments` and
 * classify each segment with `classifyShellCommand` (single source of truth).
 *
 * Marks `causedPause: true` on segments whose effect matches the pausing reason
 * (e.g. `"unknown"` segments when overall is `"unknown"`, `"write"` segments
 * when overall is `"write"`, `"destructive"` segments when overall is
 * `"destructive"`), leaving already-safe `"read"` segments like `git status`
 * with `causedPause: false`.
 */
export function classifyShellCommandSegments(
  command: string,
  grants: ShellCommandEffectGrants = {},
): readonly ShellSegmentClassification[] {
  const trimmedCommand = command.trim();
  if (trimmedCommand.length === 0) return [];

  const normalized = command.replace(/\r\n/g, "\n");
  const overall = classifyShellCommand(normalized, grants);

  if (normalized.includes("\n") && hasUnquotedHeredoc(normalized)) {
    return [
      {
        segment: trimmedCommand,
        pipedFromPrev: false,
        effect: overall.effect,
        matchedRule: overall.matchedRule ?? "heredoc",
        reason: overall.reason,
        causedPause: overall.effect !== "read",
      },
    ];
  }

  const rawSegments: Array<{ readonly text: string; readonly pipedFromPrev: boolean }> = [];
  for (const line of splitLines(normalized)) {
    const t = line.trim();
    if (t.length === 0) continue;
    for (const seg of splitTopLevelSegments(t)) {
      if (seg.text.length > 0) rawSegments.push(seg);
    }
  }
  if (rawSegments.length === 0) return [];

  const out: ShellSegmentClassification[] = rawSegments.map(({ text, pipedFromPrev }) => {
    // Prefix piped segments with a no-op read command so pipe-to-shell rules fire identically.
    const res = pipedFromPrev
      ? classifyShellCommand(`: | ${text}`, grants)
      : classifyShellCommand(text, grants);
    const causedPause = overall.effect !== "read" && res.effect === overall.effect;
    return {
      segment: text,
      pipedFromPrev,
      effect: res.effect,
      matchedRule: res.matchedRule ?? "none",
      reason: res.reason,
      causedPause,
    };
  });

  // Preserve parity when cross-segment state (e.g. `cd /outside && touch x`)
  // escalates the overall command beyond every individual segment.
  if (overall.effect !== "read" && !out.some((s) => s.causedPause)) {
    const matchedIdx =
      overall.matchedSegment !== undefined
        ? out.findIndex((s) => s.segment === overall.matchedSegment)
        : -1;
    const targetIdx = matchedIdx >= 0 ? matchedIdx : out.length - 1;
    const prev = out[targetIdx]!;
    out[targetIdx] = {
      ...prev,
      effect: overall.effect,
      matchedRule: overall.matchedRule ?? prev.matchedRule,
      reason: overall.reason,
      causedPause: true,
    };
  }

  return out;
}

type SegmentPrefixResult =
  | { readonly kind: "prefix"; readonly prefix: string }
  | { readonly kind: "exact" }
  | { readonly kind: "complex" }
  | { readonly kind: "ungrantable" };

/**
 * Detect non-prefixable complex shell syntax (command/process substitution,
 * subshells, heredocs, backgrounding) and blank simple I/O redirections so
 * argv words can be extracted cleanly.
 */
function stripSimpleRedirectsOrComplex(segment: string): { readonly complex: boolean; readonly stripped: string } {
  const chars = segment.split("");
  let q: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "`") return { complex: true, stripped: "" };
    if (ch === "$" && segment[i + 1] === "(") return { complex: true, stripped: "" };
    if (q === '"') {
      if (ch === '"') q = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if ((ch === "<" || ch === ">") && segment[i + 1] === "(") return { complex: true, stripped: "" };
    if (ch === "(" || ch === ")") return { complex: true, stripped: "" };
    if (ch === "<" && segment[i + 1] === "<") return { complex: true, stripped: "" };
    if (ch === "&" && !isRedirectAmpersand(segment, i)) return { complex: true, stripped: "" };
    if (ch !== ">" && ch !== "<") continue;

    let start = i;
    if (ch === ">" && segment[i - 1] === "&") start = i - 1;
    else {
      let d = i;
      while (d > 0 && /\d/.test(segment[d - 1]!)) d--;
      if (d < i && (d === 0 || /[\s;&|(]/.test(segment[d - 1]!))) start = d;
    }
    let end = i + 1;
    const next = segment[end];
    if (ch === ">" && (next === ">" || next === "|")) end++;
    else if (next === "&") {
      const dup = /^(\d+|-)/.exec(segment.slice(end + 1));
      if (dup !== null) {
        const stop = end + 1 + dup[0].length;
        for (let k = start; k < stop; k++) chars[k] = " ";
        i = stop - 1;
        continue;
      }
      end++;
    } else if (ch === "<" && next === ">") end++;

    let w = end;
    while (segment[w] === " " || segment[w] === "\t") w++;
    let we = w;
    let tq: "'" | '"' | null = null;
    while (we < segment.length) {
      const c = segment[we]!;
      if (tq !== null) {
        if (c === tq) tq = null;
        else if (tq === '"' && c === "\\") we++;
      } else if (c === "\\") we++;
      else if (c === "'" || c === '"') tq = c;
      else if (/[\s<>&|;()]/.test(c)) break;
      we++;
    }
    for (let k = start; k < Math.min(we, chars.length); k++) chars[k] = " ";
    i = we - 1;
  }
  return { complex: false, stripped: chars.join("") };
}

function segmentInvokesForbiddenLauncher(segment: string): boolean {
  const words = shellWords(segment);
  let i = 0;
  while (i < words.length && (CONTROL_KEYWORDS.has(words[i]!) || isEnvAssignment(words[i]!))) i++;
  const first = words[i];
  if (first === undefined) return false;
  const base = (first.replace(/\\/g, "/").split("/").pop() ?? "").toLowerCase().replace(/\.exe$/, "");
  return FORBIDDEN_LAUNCHERS.has(base);
}

function extractSegmentGrantPrefix(segment: string): SegmentPrefixResult {
  const scan = stripSimpleRedirectsOrComplex(segment);
  if (scan.complex) return { kind: "complex" };

  const words = shellWords(scan.stripped);
  if (words.length === 0) return { kind: "ungrantable" };

  const rawFirst = words[0]!;
  if (CONTROL_KEYWORDS.has(rawFirst) || isEnvAssignment(rawFirst)) {
    return { kind: "complex" };
  }

  for (const w of words) {
    const lower = w.toLowerCase();
    if (INLINE_EVAL_FLAGS.has(lower) || lower.startsWith("--eval=") || lower.startsWith("--print=")) {
      return { kind: "ungrantable" };
    }
  }

  const prog0 = rawFirst.replace(/\\/g, "/").split("/").pop() ?? "";
  const base0 = prog0.toLowerCase().replace(/\.exe$/, "");
  if (base0.length === 0 || /[\s;&|`><$*()]/.test(prog0)) return { kind: "ungrantable" };
  if (FORBIDDEN_LAUNCHERS.has(base0)) return { kind: "ungrantable" };

  const isRestrictedRunner =
    THREE_TOKEN_CLIS.has(base0) ||
    SCRIPT_RUNNERS.has(base0) ||
    base0 === "bunx" ||
    base0 === "npx" ||
    TWO_TOKEN_RUNNERS.has(base0) ||
    BARE_INTERPRETERS.has(base0);

  if (isRestrictedRunner && words.length === 2 && isSafeInfoFlagForProgram(base0, words[1])) {
    return { kind: "exact" };
  }

  let candidate: string | undefined;

  if (THREE_TOKEN_CLIS.has(base0)) {
    if (isSafeSubtoken(words[1]) && isSafeSubtoken(words[2])) {
      candidate = `${prog0} ${words[1]} ${words[2]}`;
    } else {
      return { kind: "ungrantable" };
    }
  } else if (SCRIPT_RUNNERS.has(base0)) {
    const sub = words[1];
    if (!isSafeSubtoken(sub)) return { kind: "ungrantable" };
    if (THREE_TOKEN_SCRIPT_SUBCMDS.has(sub)) {
      const third = words[2];
      if (sub === "x" || sub === "exec" || sub === "dlx") {
        if (!isSafePkgToken(third)) return { kind: "ungrantable" };
        candidate = `${prog0} ${sub} ${third}`;
      } else {
        if (!isSafeSubtoken(third)) return { kind: "ungrantable" };
        candidate = `${prog0} ${sub} ${third}`;
      }
    } else {
      candidate = `${prog0} ${sub}`;
    }
  } else if (base0 === "bunx" || base0 === "npx") {
    if (!isSafePkgToken(words[1])) return { kind: "ungrantable" };
    candidate = `${prog0} ${words[1]}`;
  } else if (TWO_TOKEN_RUNNERS.has(base0)) {
    if (!isSafeSubtoken(words[1])) return { kind: "ungrantable" };
    candidate = `${prog0} ${words[1]}`;
  } else if (BARE_INTERPRETERS.has(base0)) {
    if (!isSafeSubtoken(words[1])) return { kind: "ungrantable" };
    candidate = `${prog0} ${words[1]}`;
  } else {
    candidate = isSafeSubtoken(words[1]) ? `${prog0} ${words[1]}` : prog0;
  }

  const validated = validateTrustTarget(`shell:${candidate}`);
  if (!validated.ok || validated.parsed.kind !== "shell") {
    return { kind: "ungrantable" };
  }
  return { kind: "prefix", prefix: validated.parsed.prefix };
}

function asArgsRecord(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

function extractFsGrantGlob(args: Record<string, unknown>): string | undefined {
  const raw = args.path ?? args.filePath ?? args.file;
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (cleaned.length === 0 || cleaned.includes("..")) return undefined;
  const stripped = cleaned.startsWith("/") ? cleaned.slice(1) : cleaned;
  const slashIdx = stripped.lastIndexOf("/");
  if (slashIdx <= 0) return undefined;
  const dir = stripped.slice(0, slashIdx);
  return dir.length > 0 ? `${dir}/**` : undefined;
}

/**
 * Suggest scoped TrustGrant options for a paused tool call.
 *
 * Enforces the non-overridable Safe Floor first (`[]` for destructive actions,
 * MCP annotation rug-pulls, secret paths, and inline eval flags). For compound
 * shell commands, decomposes top-level segments, ignores already-safe `"read"`
 * segments, extracts runner-aware argv prefixes, emits multi-grant bundles when
 * 2+ distinct runners pause, and offers a session-only exact-command fallback
 * for non-lethal complex syntax (loops, subshells, env assignments).
 */
export function suggestTrustGrantsForRequest(
  req: SuggestTrustGrantsRequest,
): readonly SuggestedTrustGrantOption[] {
  if (
    req.effect === "destructive" ||
    req.pauseReasonKind === "destructive" ||
    req.pauseReasonKind === "mcp-annotations-changed"
  ) {
    return [];
  }

  const argsObj = asArgsRecord(req.args);
  const canonicalToolName = req.toolName === "shell_execute" ? "shell-execute" : req.toolName;
  const isShell = isShellToolName(canonicalToolName);

  const effectiveShellGrants: ShellCommandEffectGrants = {
    ...req.shellGrants,
    ...(req.workspaceRoot !== undefined && req.workspaceRoot.trim().length > 0
      ? { workspaceRoots: [canonicalizeWorkspaceRoot(req.workspaceRoot)] }
      : {}),
  };

  // Normalize `cmd` alias to `command` so Safe Floor inspects the exact shell command.
  const rawShellCmd = argsObj.command ?? argsObj.cmd;
  const normalizedArgs =
    isShell && typeof rawShellCmd === "string" && typeof argsObj.command !== "string"
      ? { ...argsObj, command: rawShellCmd }
      : argsObj;

  const safeFloor = checkSafeFloor({
    toolName: canonicalToolName,
    arguments: normalizedArgs,
    agentId: "",
    sessionId: "",
    effect: req.effect,
    workspaceRoot: req.workspaceRoot,
    shellGrants: effectiveShellGrants,
    annotations: req.annotations,
  });
  if (safeFloor.hit) return [];

  const hasWorkspace =
    req.hasWorkspace ?? (req.workspaceRoot !== undefined && req.workspaceRoot.trim().length > 0);

  if (isShell) {
    if (typeof rawShellCmd !== "string") return [];
    const trimmed = rawShellCmd.trim();
    if (trimmed.length === 0) return [];
    if (hasInlineEvalFlag(trimmed)) return [];

    const overall = classifyShellCommand(trimmed, effectiveShellGrants);
    if (overall.effect === "destructive" || overall.matchedRule === "secret-path") return [];

    const segments = classifyShellCommandSegments(trimmed, effectiveShellGrants);
    if (
      segments.some(
        (s) => s.effect === "destructive" || s.matchedRule === "secret-path",
      )
    ) {
      return [];
    }

    const pausing = segments.filter((s) => s.causedPause);
    const targetSegments = pausing.length > 0 ? pausing : segments;
    if (targetSegments.length === 0) return [];

    const effectCeiling: TrustEffectCeiling = overall.effect === "read" ? "read" : "write";

    const prefixes: string[] = [];
    const seen = new Set<string>();
    let hasComplex = false;
    let hasExact = false;
    let hasUngrantable = false;

    for (const seg of targetSegments) {
      if (segmentInvokesForbiddenLauncher(seg.segment)) return [];
      const extracted = extractSegmentGrantPrefix(seg.segment);
      if (extracted.kind === "prefix") {
        if (!seen.has(extracted.prefix)) {
          seen.add(extracted.prefix);
          prefixes.push(extracted.prefix);
        }
      } else if (extracted.kind === "complex") {
        hasComplex = true;
      } else if (extracted.kind === "exact") {
        hasExact = true;
      } else {
        hasUngrantable = true;
      }
    }

    if (hasComplex) {
      if (segments.some((s) => segmentInvokesForbiddenLauncher(s.segment))) return [];
      const exactTarget = `shell-exact:${trimmed}`;
      if (parseShellExactTarget(exactTarget) === undefined) return [];
      if (!validateTrustTarget(exactTarget).ok) return [];
      return [
        {
          id: "shell-exact-session",
          label: "Allow this exact command in this session",
          detail: "Matches this exact command only for the current session",
          target: exactTarget,
          targets: [exactTarget],
          defaultScope: "session",
          effectCeiling,
          exactCommandFallback: true,
        },
      ];
    }

    if (hasUngrantable) return [];

    if (hasExact) {
      if (segments.some((s) => segmentInvokesForbiddenLauncher(s.segment))) return [];
      const exactTarget = `shell-exact:${trimmed}`;
      if (parseShellExactTarget(exactTarget) === undefined) return [];
      if (!validateTrustTarget(exactTarget).ok) return [];
      return [
        {
          id: "shell-exact-session",
          label: `Allow "${trimmed}" in this session`,
          detail: "Matches this exact command only for the current session",
          target: exactTarget,
          targets: [exactTarget],
          defaultScope: "session",
          effectCeiling,
          exactCommandFallback: true,
        },
      ];
    }

    if (prefixes.length === 0) return [];

    const defaultScope: TrustScope = hasWorkspace ? "workspace" : "session";
    if (prefixes.length === 1) {
      const prefix = prefixes[0]!;
      return [
        {
          id: "shell-prefix",
          label: `Allow "${prefix}" commands`,
          detail: "Matches exact command prefix on argument boundaries",
          target: `shell:${prefix}`,
          targets: [`shell:${prefix}`],
          defaultScope,
          effectCeiling,
        },
      ];
    }

    const allTargets = prefixes.map((p) => `shell:${p}`);
    const bundleLabel = `Allow ${prefixes.map((p) => `"${p}"`).join(" + ")}`;
    return [
      {
        id: "shell-prefix-bundle",
        label: bundleLabel,
        detail: "Trusts all unrecognized commands in this chain",
        target: allTargets[0]!,
        targets: allTargets,
        defaultScope,
        effectCeiling,
      },
      ...prefixes.map((prefix, idx): SuggestedTrustGrantOption => ({
        id: `shell-prefix-${idx}`,
        label: `Allow "${prefix}" commands`,
        detail: "Matches exact command prefix on argument boundaries",
        target: `shell:${prefix}`,
        targets: [`shell:${prefix}`],
        defaultScope,
        effectCeiling,
      })),
    ];
  }

  const mcp = splitMCPToolName(req.toolName);
  if (mcp !== undefined) {
    const isUntrustedReadOnlyHint = req.pauseReasonKind === "mcp-untrusted-readonly-hint";
    const isNonMutatingUnannotated =
      req.pauseReasonKind === "mcp-unannotated" && !MUTATING_MCP_VERB_RE.test(mcp.tool);
    const perToolOpt: SuggestedTrustGrantOption = {
      id: "mcp-tool",
      label: `Allow ${req.toolName}`,
      detail: `Remember ${mcp.tool} on ${mcp.server}`,
      target: `mcp:${mcp.server}:${mcp.tool}`,
      defaultScope: "session",
      effectCeiling: req.effect === "read" || isUntrustedReadOnlyHint ? "read" : "write",
      ...(isUntrustedReadOnlyHint ? { mcpTrustMode: "trust-hints" as const } : {}),
    };
    const serverReadOnlyOpt: SuggestedTrustGrantOption = {
      id: "mcp-server-readonly",
      label: `Allow read-only tools on ${mcp.server}`,
      detail: `Skip prompts for read-only calls on ${mcp.server}`,
      target: `mcp:${mcp.server}:*`,
      defaultScope: "workspace",
      effectCeiling: "read",
      mcpTrustMode: "read-only-server",
    };
    const out: SuggestedTrustGrantOption[] = isNonMutatingUnannotated
      ? [serverReadOnlyOpt, perToolOpt]
      : [perToolOpt, serverReadOnlyOpt];
    if (isUntrustedReadOnlyHint) {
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

  if (req.toolName === "file-write" || req.toolName === "file-edit") {
    const glob = extractFsGrantGlob(argsObj);
    const out: SuggestedTrustGrantOption[] = [];
    if (glob !== undefined && hasWorkspace) {
      const pathTarget = `path:${req.toolName}:${glob}`;
      if (validateTrustTarget(pathTarget).ok) {
        out.push({
          id: "path-glob",
          label: `Allow ${req.toolName} in ${glob}`,
          detail: "Scoped strictly to this workspace root",
          target: pathTarget,
          defaultScope: "workspace",
          effectCeiling: "write",
        });
      }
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

  const genericTarget = `tool:${req.toolName}`;
  if (!validateTrustTarget(genericTarget).ok) return [];
  return [
    {
      id: "tool-exact",
      label: `Allow ${req.toolName}`,
      detail: "Remember approval for this tool",
      target: genericTarget,
      defaultScope: "session",
      effectCeiling: req.effect === "read" ? "read" : "write",
    },
  ];
}
