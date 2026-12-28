import { Schema } from "effect";
import { sha256Hex } from "../utils/sha256.js";

/**
 * TrustTarget parse-time validation, symlink-safe workspace path normalization,
 * and deterministic MCP annotation hashing (Item 341, Wave A).
 *
 * Browser-safe: avoids static `node:*` imports so `@reactive-agents/core` can
 * be bundled by Cortex UI while using real `node:fs` / `node:path` via
 * `process.getBuiltinModule` on Bun and Node 22.5+.
 *
 * @module
 */

// ─── Target Validation & Parsing ───

/** Discriminated representation of a validated TrustTarget. */
export type ParsedTrustTarget =
  | {
      readonly kind: "mcp";
      readonly server: string;
      readonly tool: string;
      readonly wildcard: boolean;
      readonly canonical: string;
    }
  | {
      readonly kind: "shell";
      readonly tokens: readonly string[];
      readonly prefix: string;
      readonly canonical: string;
    }
  | {
      readonly kind: "shell-exact";
      readonly command: string;
      readonly canonical: string;
    }
  | {
      readonly kind: "path";
      readonly tool: string;
      readonly glob: string;
      readonly canonical: string;
    }
  | {
      readonly kind: "tool";
      readonly name: string;
      readonly canonical: string;
    };

/** Outcome of {@link validateTrustTarget}. */
export type TrustTargetValidationResult =
  | { readonly ok: true; readonly parsed: ParsedTrustTarget }
  | { readonly ok: false; readonly reason: string };

/**
 * Shell, launcher, and privilege-escalation binaries rejected as `shell:`
 * target prefixes even when followed by subcommands or arguments.
 */
const FORBIDDEN_SHELL_LAUNCHERS: ReadonlySet<string> = new Set([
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

/**
 * General-purpose interpreters rejected as bare single-token prefixes and
 * rejected when followed by a flag token (e.g. `-e`, `-c`, `-x`).
 */
const INTERPRETER_PROGRAMS: ReadonlySet<string> = new Set([
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "ruby",
  "perl",
  "php",
]);

/** Inline code-evaluation flags rejected anywhere inside a `shell:` prefix. */
const FORBIDDEN_INLINE_EVAL_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "-c",
  "--eval",
  "-p",
  "--print",
]);

/** Shell control operators and command-substitution markers rejected in `shell:` prefixes. */
const SHELL_OPERATOR_PATTERN = /[;&|`><\n\r]|\$\(/;

/** Unanchored wildcard targets unconditionally rejected. */
const UNANCHORED_TARGETS: ReadonlySet<string> = new Set([
  "*",
  "**",
  "mcp:*",
  "mcp:*:*",
  "shell:*",
  "shell-exact:*",
  "path:*:**",
  "path:*",
  "tool:*",
]);

/** Secret path segments and filename patterns rejected in `path:` grants. */
const SENSITIVE_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
]);

const SENSITIVE_FILE_SEGMENTS: ReadonlySet<string> = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
]);

const hasControlOrNull = (s: string): boolean => /[\0\n\r]/.test(s);

const isUnanchoredGlob = (normalized: string): boolean => {
  if (normalized.length === 0 || normalized === ".") return true;
  const segments = normalized.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0) return true;
  return segments.every((seg) => seg === "*" || seg === "**");
};

const findSensitivePathReason = (normalized: string): string | undefined => {
  const segments = normalized.split("/").filter((seg) => seg.length > 0);
  for (const rawSeg of segments) {
    const seg = rawSeg.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return `Path target cannot grant access to sensitive directory "${rawSeg}"`;
    }
    if (SENSITIVE_FILE_SEGMENTS.has(seg)) {
      return `Path target cannot grant access to sensitive file "${rawSeg}"`;
    }
    if (seg.startsWith(".env.")) {
      return `Path target cannot grant access to environment file pattern "${rawSeg}"`;
    }
    if (seg.startsWith("id_rsa.") || seg.startsWith("id_ed25519.")) {
      return `Path target cannot grant access to SSH key "${rawSeg}"`;
    }
    if (seg.endsWith(".pem") || seg.endsWith(".key")) {
      return `Path target cannot grant access to key/certificate pattern "${rawSeg}"`;
    }
  }
  return undefined;
};

const normalizeSlashGlob = (raw: string): string => {
  let g = raw.replace(/\\/g, "/").replace(/\/+/g, "/");
  while (g.startsWith("./")) {
    g = g.slice(2);
  }
  while (g.length > 1 && g.endsWith("/")) {
    g = g.slice(0, -1);
  }
  return g;
};

const validateMcpTarget = (rest: string): TrustTargetValidationResult => {
  const colonIdx = rest.indexOf(":");
  if (colonIdx === -1) {
    return { ok: false, reason: 'MCP target must have the form "mcp:<server>:<tool>"' };
  }
  const server = rest.slice(0, colonIdx);
  const tool = rest.slice(colonIdx + 1);
  if (server.length === 0 || /[\s*/\\:]/.test(server)) {
    return {
      ok: false,
      reason: `Invalid MCP server name "${server}" (must be non-empty without whitespace, "/", or "*")`,
    };
  }
  if (tool.length === 0 || /\s/.test(tool)) {
    return {
      ok: false,
      reason: `Invalid MCP tool name "${tool}" (must be non-empty without whitespace)`,
    };
  }
  if (tool === "*") {
    return {
      ok: true,
      parsed: {
        kind: "mcp",
        server,
        tool: "*",
        wildcard: true,
        canonical: `mcp:${server}:*`,
      },
    };
  }
  if (tool.includes("*")) {
    return {
      ok: false,
      reason: `MCP tool "${tool}" cannot contain partial wildcards; use "*" or an exact tool name`,
    };
  }
  return {
    ok: true,
    parsed: {
      kind: "mcp",
      server,
      tool,
      wildcard: false,
      canonical: `mcp:${server}:${tool}`,
    },
  };
};

const validateShellTarget = (rest: string): TrustTargetValidationResult => {
  if (SHELL_OPERATOR_PATTERN.test(rest)) {
    return {
      ok: false,
      reason: "Shell target cannot contain control operators, pipes, redirections, or command substitution",
    };
  }
  const trimmed = rest.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Shell target must specify a command prefix ("shell:<cmd-prefix>")' };
  }
  if (trimmed.includes("*")) {
    return {
      ok: false,
      reason: "Shell targets are literal argv token prefixes and cannot contain wildcards (*)",
    };
  }
  const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return { ok: false, reason: "Shell target must contain at least one command token" };
  }

  const rawProgram = tokens[0]!;
  const baseName = (rawProgram.replace(/\\/g, "/").split("/").pop() ?? "")
    .toLowerCase()
    .replace(/\.exe$/, "");

  if (baseName.length === 0) {
    return { ok: false, reason: `Invalid shell program token "${rawProgram}"` };
  }
  if (FORBIDDEN_SHELL_LAUNCHERS.has(baseName)) {
    return {
      ok: false,
      reason: `Shell launcher or privilege-escalation program "${baseName}" cannot be granted`,
    };
  }

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (
      FORBIDDEN_INLINE_EVAL_FLAGS.has(lower) ||
      lower.startsWith("--eval=") ||
      lower.startsWith("--print=")
    ) {
      return {
        ok: false,
        reason: `Inline evaluation flag "${tok}" is forbidden in shell trust targets`,
      };
    }
  }

  if (INTERPRETER_PROGRAMS.has(baseName)) {
    if (tokens.length < 2) {
      return {
        ok: false,
        reason: `Bare interpreter "${baseName}" cannot be granted; specify a subcommand or script`,
      };
    }
    if (tokens[1]!.startsWith("-")) {
      return {
        ok: false,
        reason: `Interpreter "${baseName}" cannot take flag "${tokens[1]}" as its second token; specify a subcommand or script`,
      };
    }
  }

  const prefix = tokens.join(" ");
  return {
    ok: true,
    parsed: {
      kind: "shell",
      tokens,
      prefix,
      canonical: `shell:${prefix}`,
    },
  };
};

/**
 * Validate a session-only exact-command shell target (`shell-exact:<command>`).
 *
 * Allows non-lethal complex shell syntax (loops, `$(...)`, subshells, env
 * assignments) while rejecting empty/blank commands, bare unanchored wildcards,
 * bare single-token shell launchers or interpreters (e.g. `shell-exact:bash`),
 * and inline code-evaluation flags (`-e`, `-c`, `--eval`, `-p`, `--print`).
 * Preserves the exact trimmed command verbatim in `canonical`.
 */
const validateShellExactTarget = (rest: string): TrustTargetValidationResult => {
  const command = rest.trim();
  if (command.length === 0) {
    return {
      ok: false,
      reason: 'Exact shell target must specify a command ("shell-exact:<command>")',
    };
  }
  if (command === "*" || command === "**") {
    return {
      ok: false,
      reason: `Unanchored wildcard target "shell-exact:${command}" is forbidden`,
    };
  }

  const tokens = command.split(/[\s;&|()]+/).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return {
      ok: false,
      reason: "Exact shell target must contain at least one command token",
    };
  }

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (
      FORBIDDEN_INLINE_EVAL_FLAGS.has(lower) ||
      lower.startsWith("--eval=") ||
      lower.startsWith("--print=")
    ) {
      return {
        ok: false,
        reason: `Inline evaluation flag "${tok}" is forbidden in shell trust targets`,
      };
    }
  }

  if (tokens.length === 1) {
    const rawProgram = tokens[0]!;
    const baseName = (rawProgram.replace(/\\/g, "/").split("/").pop() ?? "")
      .toLowerCase()
      .replace(/\.exe$/, "");
    if (FORBIDDEN_SHELL_LAUNCHERS.has(baseName)) {
      return {
        ok: false,
        reason: `Shell launcher or privilege-escalation program "${baseName}" cannot be granted`,
      };
    }
    if (INTERPRETER_PROGRAMS.has(baseName)) {
      return {
        ok: false,
        reason: `Bare interpreter "${baseName}" cannot be granted; specify a full command`,
      };
    }
  }

  return {
    ok: true,
    parsed: {
      kind: "shell-exact",
      command,
      canonical: `shell-exact:${command}`,
    },
  };
};

const validatePathTarget = (rest: string): TrustTargetValidationResult => {
  const colonIdx = rest.indexOf(":");
  if (colonIdx === -1) {
    return { ok: false, reason: 'Path target must have the form "path:<tool>:<glob>"' };
  }
  const tool = rest.slice(0, colonIdx);
  const rawGlob = rest.slice(colonIdx + 1);
  if (tool.length === 0 || /[\s*/\\:]/.test(tool)) {
    return { ok: false, reason: `Invalid path target tool name "${tool}"` };
  }
  if (rawGlob.trim().length === 0) {
    return { ok: false, reason: "Path target glob cannot be empty" };
  }

  const slashed = rawGlob.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed)) {
    return {
      ok: false,
      reason:
        "Path target glob must be workspace-relative (normalize absolute paths via normalizePathTrustTarget)",
    };
  }

  const normalized = normalizeSlashGlob(slashed);
  if (normalized.split("/").some((s) => s === "..")) {
    return { ok: false, reason: 'Path target glob cannot contain ".." traversal segments' };
  }
  if (isUnanchoredGlob(normalized)) {
    return { ok: false, reason: `Path target glob "${rawGlob}" is unanchored` };
  }
  const sensitiveReason = findSensitivePathReason(normalized);
  if (sensitiveReason !== undefined) {
    return { ok: false, reason: sensitiveReason };
  }

  return {
    ok: true,
    parsed: {
      kind: "path",
      tool,
      glob: normalized,
      canonical: `path:${tool}:${normalized}`,
    },
  };
};

const validateToolTarget = (name: string): TrustTargetValidationResult => {
  if (name.length === 0 || /[\s*/\\:]/.test(name)) {
    return {
      ok: false,
      reason: `Invalid tool target name "${name}" (must be non-empty without whitespace, "*", or "/")`,
    };
  }
  return {
    ok: true,
    parsed: {
      kind: "tool",
      name,
      canonical: `tool:${name}`,
    },
  };
};

/**
 * Strictly validate a raw TrustTarget string (`mcp:<server>:<tool>`,
 * `shell:<cmd-prefix>`, `shell-exact:<command>`, `path:<tool>:<glob>`, or `tool:<name>`).
 *
 * Rejects unanchored wildcards, shell/launcher/privilege-escalation binaries,
 * bare interpreter prefixes, inline eval flags, shell control operators (on `shell:`),
 * `..` path traversal, raw absolute paths, `.git/**`, and secret file patterns.
 */
export function validateTrustTarget(raw: string): TrustTargetValidationResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Trust target must be a string" };
  }
  if (hasControlOrNull(raw)) {
    return { ok: false, reason: "Trust target cannot contain control or NUL characters" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Trust target cannot be empty" };
  }
  if (UNANCHORED_TARGETS.has(trimmed)) {
    return { ok: false, reason: `Unanchored wildcard target "${trimmed}" is forbidden` };
  }

  if (trimmed.startsWith("mcp:")) return validateMcpTarget(trimmed.slice("mcp:".length));
  if (trimmed.startsWith("shell-exact:")) {
    return validateShellExactTarget(trimmed.slice("shell-exact:".length));
  }
  if (trimmed.startsWith("shell:")) {
    return validateShellTarget(raw.slice(raw.indexOf("shell:") + "shell:".length));
  }
  if (trimmed.startsWith("path:")) return validatePathTarget(trimmed.slice("path:".length));
  if (trimmed.startsWith("tool:")) return validateToolTarget(trimmed.slice("tool:".length));

  return {
    ok: false,
    reason: 'Trust target must start with "mcp:", "shell:", "shell-exact:", "path:", or "tool:"',
  };
}

/**
 * Parse a valid TrustTarget into its structured {@link ParsedTrustTarget} form,
 * or return `undefined` when invalid. Pure; never throws.
 */
export function parseTrustTarget(raw: string): ParsedTrustTarget | undefined {
  const res = validateTrustTarget(raw);
  return res.ok ? res.parsed : undefined;
}

/** Effect Schema for a validated TrustTarget string. Enforces {@link validateTrustTarget} at decode time. */
export const TrustTargetSchema = Schema.String.pipe(
  Schema.filter(
    (s) => {
      const res = validateTrustTarget(s);
      return res.ok ? true : res.reason;
    },
    {
      identifier: "TrustTarget",
      description:
        "Validated scoped trust target (mcp:<server>:<tool>, shell:<cmd-prefix>, shell-exact:<command>, path:<tool>:<glob>, or tool:<name>)",
    },
  ),
);
/** Validated TrustTarget string. */
export type TrustTarget = typeof TrustTargetSchema.Type;

// ─── Symlink-Safe Workspace Path Normalization ───

type NodeFsLike = {
  readonly realpathSync: (p: string) => string;
};

type NodePathLike = {
  readonly resolve: (...paths: string[]) => string;
  readonly relative: (from: string, to: string) => string;
  readonly dirname: (p: string) => string;
  readonly isAbsolute: (p: string) => boolean;
  readonly sep: string;
};

type ProcessWithBuiltin = {
  readonly getBuiltinModule?: (id: string) => unknown;
};

const getBuiltin = <T>(id: string): T | undefined => {
  const proc = (globalThis as { readonly process?: ProcessWithBuiltin }).process;
  if (typeof proc?.getBuiltinModule !== "function") return undefined;
  try {
    return proc.getBuiltinModule(id) as T | undefined;
  } catch {
    return undefined;
  }
};

const resolveDeepestRealpath = (
  targetAbs: string,
  fsMod: NodeFsLike,
  pathMod: NodePathLike,
): string => {
  let cursor = targetAbs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fsMod.realpathSync(cursor);
      return tail.length === 0 ? real : pathMod.resolve(real, ...tail.reverse());
    } catch {
      const parent = pathMod.dirname(cursor);
      if (parent === cursor) return targetAbs;
      const base = cursor.slice(parent.endsWith(pathMod.sep) ? parent.length : parent.length + 1);
      tail.push(base);
      cursor = parent;
    }
  }
};

const lexicalNormalizeAbs = (raw: string): string => {
  const slashed = raw.replace(/\\/g, "/");
  const isAbs = slashed.startsWith("/");
  const out: string[] = [];
  for (const seg of slashed.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop();
      } else if (!isAbs) {
        out.push("..");
      }
    } else {
      out.push(seg);
    }
  }
  return (isAbs ? "/" : "") + out.join("/");
};

/**
 * Canonicalize a workspace root directory using `realpathSync` (falling back
 * to deepest existing ancestor resolution when the directory does not yet
 * exist, and lexical normalization in non-Node/browser environments).
 */
export function canonicalizeWorkspaceRoot(workspaceRoot: string): string {
  if (typeof workspaceRoot !== "string") return "";
  const trimmed = workspaceRoot.trim();
  if (trimmed.length === 0 || hasControlOrNull(trimmed)) return "";

  const fsMod = getBuiltin<NodeFsLike>("node:fs");
  const pathMod = getBuiltin<NodePathLike>("node:path");
  if (fsMod && pathMod) {
    const abs = pathMod.resolve(trimmed);
    return resolveDeepestRealpath(abs, fsMod, pathMod);
  }
  return lexicalNormalizeAbs(trimmed);
}

/** Result of {@link normalizePathTrustTarget}. */
export type NormalizePathTrustTargetResult =
  | {
      readonly ok: true;
      readonly workspaceRoot: string;
      readonly normalizedGlob: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

const WILDCARD_CHAR_PATTERN = /[*?[{]/;

const splitGlobPrefixAndTail = (
  slashed: string,
): { readonly prefix: string; readonly wildcardTail: string } => {
  const isAbs = slashed.startsWith("/");
  const driveMatch = /^[A-Za-z]:\//.exec(slashed);
  const rootPrefix = driveMatch ? driveMatch[0] : isAbs ? "/" : "";
  const remainder = slashed.slice(rootPrefix.length);
  const segments = remainder.split("/").filter((s) => s.length > 0);
  const firstWild = segments.findIndex((s) => WILDCARD_CHAR_PATTERN.test(s));
  if (firstWild === -1) return { prefix: slashed, wildcardTail: "" };
  const literalSegs = segments.slice(0, firstWild);
  const tailSegs = segments.slice(firstWild);
  const prefix =
    literalSegs.length === 0
      ? rootPrefix.length > 0
        ? rootPrefix
        : "."
      : rootPrefix + literalSegs.join("/");
  return { prefix, wildcardTail: tailSegs.join("/") };
};

/**
 * Normalize and validate a path or glob for a `path:<tool>:<glob>` grant
 * relative to `workspaceRoot`.
 *
 * Canonicalizes `workspaceRoot` via `realpathSync`, resolves the deepest
 * existing ancestor of the non-wildcard prefix via `realpathSync` so symlinks
 * pointing outside `workspaceRoot` (or into `.git` / secret paths) are caught
 * and rejected, strips `./`, rejects `..` traversal and unanchored wildcards,
 * and returns a normalized workspace-relative glob alongside the canonical root.
 */
export function normalizePathTrustTarget(
  rawPathOrGlob: string,
  workspaceRoot: string,
): NormalizePathTrustTargetResult {
  if (typeof rawPathOrGlob !== "string" || rawPathOrGlob.trim().length === 0) {
    return { ok: false, reason: "Path glob cannot be empty" };
  }
  if (hasControlOrNull(rawPathOrGlob)) {
    return { ok: false, reason: "Path glob cannot contain control or NUL characters" };
  }
  const canonicalRoot = canonicalizeWorkspaceRoot(workspaceRoot);
  if (canonicalRoot.length === 0) {
    return { ok: false, reason: "workspaceRoot must be a non-empty valid path" };
  }

  const slashed = rawPathOrGlob.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (slashed.split("/").some((seg) => seg === "..")) {
    return { ok: false, reason: 'Path glob cannot contain ".." traversal segments' };
  }

  const { prefix, wildcardTail } = splitGlobPrefixAndTail(slashed);

  const fsMod = getBuiltin<NodeFsLike>("node:fs");
  const pathMod = getBuiltin<NodePathLike>("node:path");

  let relPrefix: string;
  if (fsMod && pathMod) {
    const candidateAbs = pathMod.resolve(canonicalRoot, prefix);
    const resolvedPrefix = resolveDeepestRealpath(candidateAbs, fsMod, pathMod);
    const rel = pathMod.relative(canonicalRoot, resolvedPrefix);
    if (
      rel === ".." ||
      rel.startsWith(`..${pathMod.sep}`) ||
      rel.startsWith("../") ||
      pathMod.isAbsolute(rel)
    ) {
      return {
        ok: false,
        reason: `Resolved path "${rawPathOrGlob}" escapes workspace root "${canonicalRoot}"`,
      };
    }
    relPrefix = rel.replace(/\\/g, "/");
  } else {
    const isAbs = prefix.startsWith("/");
    if (isAbs) {
      const normRoot = canonicalRoot.endsWith("/") ? canonicalRoot.slice(0, -1) : canonicalRoot;
      const normPref = lexicalNormalizeAbs(prefix);
      if (normPref !== normRoot && !normPref.startsWith(`${normRoot}/`)) {
        return {
          ok: false,
          reason: `Resolved path "${rawPathOrGlob}" escapes workspace root "${canonicalRoot}"`,
        };
      }
      relPrefix = normPref === normRoot ? "" : normPref.slice(normRoot.length + 1);
    } else {
      relPrefix = normalizeSlashGlob(prefix);
      if (relPrefix === ".") relPrefix = "";
    }
  }

  const combined =
    relPrefix.length > 0 && wildcardTail.length > 0
      ? `${relPrefix}/${wildcardTail}`
      : relPrefix.length > 0
        ? relPrefix
        : wildcardTail;
  const normalizedGlob = normalizeSlashGlob(combined);

  if (normalizedGlob.length === 0 || normalizedGlob === ".") {
    return { ok: false, reason: "Path target cannot resolve to the workspace root itself" };
  }
  if (isUnanchoredGlob(normalizedGlob)) {
    return { ok: false, reason: `Normalized path glob "${normalizedGlob}" is unanchored` };
  }
  const sensitiveReason = findSensitivePathReason(normalizedGlob);
  if (sensitiveReason !== undefined) {
    return { ok: false, reason: sensitiveReason };
  }

  return {
    ok: true,
    workspaceRoot: canonicalRoot,
    normalizedGlob,
  };
}

// ─── MCP Annotations Hash ───

/** Minimal structural shape of MCP tool annotations hashed by {@link computeMCPAnnotationsHash}. */
export const MCPToolAnnotationsLikeSchema = Schema.Struct({
  /** True when the MCP server declares the tool does not modify state. */
  readOnlyHint: Schema.optional(Schema.Boolean),
  /** True when the tool may perform destructive updates. */
  destructiveHint: Schema.optional(Schema.Boolean),
  /** True when the tool may interact with external/open-world entities. */
  openWorldHint: Schema.optional(Schema.Boolean),
  /** True when repeated calls with identical args have no additional effect. */
  idempotentHint: Schema.optional(Schema.Boolean),
});
/** Minimal structural shape of MCP tool annotations. */
export type MCPToolAnnotationsLike = typeof MCPToolAnnotationsLikeSchema.Type;

/**
 * Compute a deterministic 64-char lowercase SHA-256 hex digest over an MCP
 * tool's annotation hints and optional classified effect.
 *
 * Uses core's browser-safe FIPS 180-4 {@link sha256Hex} (byte-identical to
 * `node:crypto` `createHash("sha256")`) over canonical key-ordered JSON where
 * absent fields serialize as `null`.
 */
export function computeMCPAnnotationsHash(
  annotations?: MCPToolAnnotationsLike,
  effect?: string,
): string {
  const canonical = JSON.stringify({
    readOnlyHint: annotations?.readOnlyHint ?? null,
    destructiveHint: annotations?.destructiveHint ?? null,
    openWorldHint: annotations?.openWorldHint ?? null,
    idempotentHint: annotations?.idempotentHint ?? null,
    effect: effect ?? null,
  });
  return sha256Hex(canonical);
}
