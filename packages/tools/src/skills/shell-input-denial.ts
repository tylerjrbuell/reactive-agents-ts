/**
 * shell-execute input policy: the deterministic checks that decide whether a
 * command is refused BEFORE anything runs.
 *
 * One owner for both callers. `shellExecuteHandler` runs {@link checkShellInput}
 * at execution time; the tool's `preflight` (see `ToolDefinition.preflight`)
 * runs the same function so the framework can return the identical refusal
 * without first asking a human to approve a call that is guaranteed to fail.
 *
 * Leaf module: imports only other leaf shell modules, never `shell-execution.ts`
 * (type-only import aside), so the definition module can use it at load time.
 */
import { DEFAULT_ALLOWED_COMMANDS, OPT_IN_COMMANDS, optInCommandsNotGranted } from "./shell-command-catalog.js";
import { isRedirectAmpersand, splitCommandSegments, withoutNullRedirects } from "./shell-command-segments.js";
import type { AllowedRoot } from "./path-policy.js";
import { checkShellPaths } from "./shell-path-guard.js";
import { heredocBodyExpansion, parseHeredoc } from "./shell-heredoc.js";

// The run's additional roots, for the handler (shell-execution.ts) to pass in.
export { getAdditionalRoots } from "./path-policy.js";
import { scriptEscapeDenial } from "./shell-program-guard.js";
import { readOnlyGitDenial } from "./shell-git-readonly.js";
import { classifyShellCommand } from "./shell-command-effect.js";

/** Maximum command length to prevent abuse via enormous strings. */
const MAX_COMMAND_LENGTH = 4096;

/**
 * Sanitize a command string: strip null bytes, ANSI escapes, newlines,
 * carriage returns, and enforce a maximum length. Returns empty string
 * for excessively long commands (which will then be rejected as empty).
 */
export function sanitizeCommand(raw: string): string {
  if (raw.length > MAX_COMMAND_LENGTH) return "";
  const cleaned = raw
    .replace(/\x00/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .trim();
  // A single trailing heredoc keeps its newlines (they are data); see ./shell-heredoc.ts.
  const unixLines = cleaned.replace(/\r\n/g, "\n");
  if (!unixLines.includes("\r") && parseHeredoc(unixLines) !== null) return unixLines;
  // Strip newlines and carriage returns — prevents CWE-78 newline injection
  return cleaned.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Find the first pipe/chain segment whose executable is not in the
 * allow-list. Returns the offender's basename, or `null` if every
 * segment is allowed. Empty input returns the sentinel `""` so callers
 * can distinguish "no command" from "all allowed".
 *
 * Used to build precise error messages — `find . | xargs wc` should
 * report `xargs` (the actual offender), not `find` (the first word).
 */
export function findDisallowedCommand(
  command: string,
  allowList: ReadonlyArray<string> = DEFAULT_ALLOWED_COMMANDS,
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return "";

  const segments = splitCommandSegments(trimmed);

  let hasCommand = false;
  for (const segment of segments) {
    const seg = segment.trim();
    if (!seg) continue;
    hasCommand = true;
    const firstWord = seg.split(/\s+/)[0]!;
    // Extract basename to prevent absolute-path bypass:
    // /usr/bin/wget → wget → not in defaults → blocked
    const name = firstWord.includes("/") ? firstWord.split("/").pop()! : firstWord;
    if (!allowList.includes(name)) return name;
  }

  return hasCommand ? null : "";
}

/**
 * Detect shell expansion / substitution that this tool does not support.
 *
 * shell-execute runs commands literally inside a sandbox; parameter expansion
 * (`$VAR`, `${VAR}`), command substitution (`$(…)`, backticks), and process
 * substitution (`<(…)`, `>(…)`) are all injection vectors with no legitimate
 * use here. This scan is **quote-aware**: single quotes suppress every form of
 * shell expansion, so `awk '{print $NF}'` and `echo 'costs $5'` are allowed,
 * while `cat $VAR`, `cat "$VAR"`, and `cat <(id)` are rejected structurally
 * (a policy on the expansion class, not an enumerated blocklist of commands).
 *
 * Returns an error message if unsafe, or `null` if safe.
 */
function detectShellExpansion(command: string): string | null {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = i + 1 < command.length ? command[i + 1]! : "";

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    // Single quotes suppress all shell expansion — skip their contents.
    if (inSingle) continue;

    // $VAR / ${VAR} / $(...) — variable and command substitution.
    // A `$` followed by a digit (e.g. `$5`) is not a shell variable, so allow it.
    if (ch === "$" && /[A-Za-z_{(]/.test(next)) {
      return "shell variable/command expansion ($…) is not supported by shell-execute";
    }
    // Backtick command substitution.
    if (ch === "`") {
      return "backtick command substitution is not supported by shell-execute";
    }
    // Process substitution <(…) / >(…) — only meaningful outside quotes.
    if ((ch === "<" || ch === ">") && next === "(" && !inDouble) {
      return "process substitution <(...)/>(...) is not supported by shell-execute";
    }
    // Backgrounding `&` — mid-string or trailing — escapes the timeout and the
    // splitter (`sleep 100 & evil`). `&&` chaining is fine, and so is an `&` inside a
    // redirect (`2>&1`, `>&2`, `&>f`, `|&`): see isRedirectAmpersand.
    if (ch === "&" && !inDouble) {
      if (next === "&") {
        i++; // consume the second '&' of a legitimate && chain
        continue;
      }
      if (!isRedirectAmpersand(command, i)) {
        return "background operator '&' is not supported by shell-execute (escapes the timeout)";
      }
    }
  }

  return null;
}

// Path confinement (allowed roots, `~`, read-only roots): ./shell-path-guard.ts.

/**
 * Labelled blocked-command rule. The `reason` is surfaced in refusals so
 * callers know *which* policy fired. `alternative` names a command that does
 * the same job safely; the refusal suggests it only when the effective
 * allow-list grants it (see {@link blockedRuleMessage}).
 */
export interface BlockedCommandRule {
  readonly pattern: RegExp;
  readonly reason: string;
  readonly alternative?: {
    /** The command the hint relies on (e.g. `xargs`). */
    readonly command: string;
    /** Hint shown when `command` is allowed. */
    readonly hint: string;
    /** Hint shown when it is not; must name no command. */
    readonly fallback: string;
  };
}

/**
 * Refusal text for a fired rule, judged against the allow-list the call ran
 * under: the alternative is suggested only if that list grants it, otherwise
 * the text says it is not enabled and how a developer grants it.
 */
export function blockedRuleMessage(
  rule: BlockedCommandRule,
  allowedCommands: ReadonlyArray<string>,
): string {
  const alt = rule.alternative;
  if (!alt) return rule.reason;
  return allowedCommands.includes(alt.command)
    ? `${rule.reason} — ${alt.hint}`
    : `${rule.reason} — ${alt.fallback} (${alt.command} is not enabled; a developer grants it via additionalCommands)`;
}

/** How the static program-name allow-list is applied. */
export interface ShellAllowlistConfig {
  /**
   * `"strict"` (default): a program must be on the allow-list. `"classifier"`:
   * the static program-name check is skipped so an unfamiliar dev command
   * (`bun`, `python3`, `cargo`) reaches `classifyShellCommand` and the tool
   * policy gate (allow, require approval, or deny) instead of a hard refusal.
   * Only that one check is skipped: the block-list, shell-expansion, script
   * escape, secret-path and workspace-root checks still run, and `readOnlyShell`
   * still refuses anything not proven read. `readOnlyShellConfig` forces `"strict"`.
   */
  readonly allowlistMode?: "strict" | "classifier";
}

/** The resolved policy {@link checkShellInput} enforces. */
export interface ShellInputPolicy extends ShellAllowlistConfig {
  /** Every executable the tool may run (base list plus grants). */
  readonly allowedCommands: ReadonlyArray<string>;
  /** Labelled block-list rules (default table, or the caller's patterns). */
  readonly blockedRules: ReadonlyArray<BlockedCommandRule>;
  /** True when `blockedRules` came from a caller-supplied pattern list (sees the raw command). */
  readonly customBlocklist: boolean;
  /** Read-only git/gh preset on. */
  readonly gitReadOnly: boolean;
  /** Read-only shell: refuse any command `classifyShellCommand` does not prove `"read"`. */
  readonly readOnlyShell?: boolean;
  /** Commands the read-only preset lets through after a human approves. */
  readonly approvalCommands?: ReadonlyArray<string>;
}

/** Outcome of {@link checkShellInput}. */
export type ShellInputVerdict =
  | { readonly denied: false; readonly command: string }
  | {
      readonly denied: true;
      /** The exact text the model sees as the refusal. */
      readonly error: string;
      /** Audit record for the attempt; absent when the handler audits nothing for this denial. */
      readonly audit?: { readonly command: string; readonly reason: string };
    };

/**
 * Run every deterministic input check, in execution order, and return the first
 * refusal. Pure: no I/O, no audit callback.
 *
 * `sandboxDir`: a string is the resolved working directory (cwd-dependent checks
 * run); `null` means the configured directory is unusable (a refusal); `undefined`
 * means the directory is not known yet (preflight), so the path-confinement check
 * is skipped and a refusal whose text names the directory (`cd`) is not decided.
 *
 * `additionalRoots`: directories a developer granted besides `sandboxDir`
 * (./path-policy.ts); default none.
 */
export function checkShellInput(
  args: Record<string, unknown>,
  policy: ShellInputPolicy,
  sandboxDir: string | null | undefined,
  additionalRoots: ReadonlyArray<AllowedRoot> = [],
): ShellInputVerdict {
  const deny = (error: string, audit?: { command: string; reason: string }): ShellInputVerdict => ({
    denied: true,
    error,
    ...(audit ? { audit } : {}),
  });

  // ── 0. Validate input type ──
  if (typeof args.command !== "string" || !args.command.trim()) {
    return deny("Command must be a non-empty string");
  }

  // ── 0b. Validate sandbox dir resolved ──
  if (sandboxDir === null) {
    return deny("Working directory is outside the sandbox (/tmp). Set allowUnsafeCwd to override.");
  }

  // ── 1. Sanitize ──
  const command = sanitizeCommand(args.command);
  if (!command) {
    return deny("Command is empty after sanitization (too long or only control characters)", {
      command: args.command,
      reason: "sanitization-empty",
    });
  }
  const refuse = (reason: string, error: string): ShellInputVerdict => deny(error, { command, reason });

  // ── 1b. Read-only shell: only a command proven `read` runs (fail-closed) ──
  if (policy.readOnlyShell === true) {
    const effect = classifyShellCommand(command);
    if (effect.effect !== "read") {
      return refuse(
        "read-only-shell",
        `Read-only shell: this command is classified "${effect.effect}" (${effect.reason}) and is refused. Only commands that read (ls, cat, git log, rg, jq, ...) run here.`,
      );
    }
  }

  // ── 2. Allow-list check ──
  const disallowed = policy.allowlistMode === "classifier" ? null : findDisallowedCommand(command, policy.allowedCommands);
  if (disallowed !== null) {
    const firstWord = command.split(/\s+/)[0] ?? "";
    const offender = disallowed || firstWord;
    // `cd` can never work: each call is a fresh `sh -c` with cwd fixed at
    // the sandbox root — name the truth instead of a dead-end denial.
    if (offender === "cd") {
      if (sandboxDir === undefined) return { denied: false, command };
      return refuse(
        "not-in-allowlist",
        `cd does not persist between calls — the shell already starts in the sandbox root ${sandboxDir}; use paths relative to it`,
      );
    }
    // Hint when the offender is opt-in (e.g. xargs/curl/node): tells the
    // caller the command exists in the framework but must be granted.
    const optInHint = OPT_IN_COMMANDS.includes(offender)
      ? ` ("${offender}" is opt-in — add it to additionalCommands to grant access)`
      : "";
    const segmentNote =
      disallowed && disallowed !== firstWord ? ` (in pipeline segment "${disallowed}")` : "";
    // Neither allowlisted nor opt-in-grantable: name what IS available
    // so the model self-redirects. Skipped when optInHint fired.
    const redirectHint = optInHint
      ? ""
      : ` Allowed commands: ${policy.allowedCommands.join(", ")}.` +
        ` Commands requiring developer opt-in: ${optInCommandsNotGranted(policy.allowedCommands).join(", ")}`;
    return refuse(
      "not-in-allowlist",
      `Command "${offender}" is not in the allowed commands list${segmentNote}${optInHint}${redirectHint}`,
    );
  }

  // ── 3. Block-list check (default rules skip redirects to exactly /dev/null; custom patterns see the raw command) ──
  const scanned = policy.customBlocklist ? command : withoutNullRedirects(command);
  const blocked = policy.blockedRules.find((rule) => rule.pattern.test(scanned));
  if (blocked) {
    return refuse("blocked-pattern", `Command blocked by security policy: ${blockedRuleMessage(blocked, policy.allowedCommands)}`);
  }

  // ── 3b. Shell expansion / substitution check ──
  // A heredoc body is data to `sh`, so the quote-aware scan covers the command line only;
  // an unquoted body is scanned for the expansions `sh` performs there.
  const heredoc = command.includes("\n") ? parseHeredoc(command) : null;
  const expansionIssue =
    heredoc === null
      ? detectShellExpansion(command)
      : detectShellExpansion(heredoc.head) ?? (heredoc.quoted ? null : heredocBodyExpansion(heredoc.body));
  if (expansionIssue !== null) {
    return refuse("shell-expansion", `Command blocked by security policy: ${expansionIssue}`);
  }

  // ── 3d. sed/awk programs: deny-by-default parse (always on; a boundary, not a policy) ──
  const scriptDenial = scriptEscapeDenial(command, policy.allowedCommands);
  if (scriptDenial !== null) {
    return refuse("script-escape", `Command blocked by security policy: ${scriptDenial}`);
  }

  // ── 3c. Read-only git/gh preset: allow-list of subcommands ──
  const gitDenial = policy.gitReadOnly ? readOnlyGitDenial(command, policy.approvalCommands) : null;
  if (gitDenial !== null) {
    return refuse("git-read-only", `Command blocked by security policy: ${gitDenial}`);
  }

  // ── 4. Path safety check (needs the resolved working directory) ──
  // The verdict's command has `~` expanded to the real home (the shell runs with a scratch HOME).
  if (sandboxDir !== undefined) {
    const paths = checkShellPaths(command, withoutNullRedirects(command), sandboxDir, additionalRoots);
    if (!paths.ok) return refuse("unsafe-path", paths.error);
    return { denied: false, command: paths.command };
  }

  return { denied: false, command };
}
