import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { Command } from "../cli.ts"
import { repoRelative } from "../lib/paths.ts"
import { flagValue, rejectUnknown } from "../lib/args.ts"
import { classifyBash, leadingAssignments, loadRules } from "../lib/hook-rules.ts"
import { allowedReason } from "../lib/allow-paths.ts"
import { isHookExempt, loadPlacement, placeFile, renderPlacementText } from "../lib/placement.ts"
import { resolveRoot } from "../lib/root.ts"
import { bashTimeoutFor, rewritePipedTest, type TestRewrite } from "../lib/test-rewrite.ts"
import { PREP_ENV, prepOffNote, prepPrefixFor } from "../lib/worktree.ts"

export { classifyBash } from "../lib/hook-rules.ts"
export type { HookDecision, HookRule } from "../lib/hook-rules.ts"

const COMMAND_LOG_CAP = 300

function log(root: string, file: string, entry: Record<string, unknown>): void {
  try {
    const dir = join(root, ".repo-logs")
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, file), `${JSON.stringify({ ...entry, ts: new Date().toISOString() })}\n`)
  } catch {
    // Logging must never break a tool call.
  }
}

function commandOf(stdin: string): string | undefined {
  const doc: unknown = JSON.parse(stdin)
  if (typeof doc !== "object" || doc === null) return undefined
  const input = (doc as Record<string, unknown>).tool_input
  if (typeof input !== "object" || input === null) return undefined
  const cmd = (input as Record<string, unknown>).command
  return typeof cmd === "string" ? cmd : undefined
}

const TARGET_LOG_CAP = 200

/** `REPO_HOOKS=off`: the session-wide escape hatch. Logged, silent, always allows. */
function killed(root: string, hook: string, env: Readonly<Record<string, string | undefined>>): boolean {
  if (env.REPO_HOOKS !== "off") return false
  log(root, "overrides.jsonl", { hook, reason: "REPO_HOOKS=off" })
  return true
}

/** The hook output for a deny (blocks) or a warn (allows, advises), and the `denies.jsonl` record of it. */
function verdictJson(
  root: string,
  hook: string,
  v: { ruleId: string; mode: "deny" | "warn"; text: string },
  target: string,
): string {
  log(root, "denies.jsonl", { hook, ruleId: v.ruleId, mode: v.mode, target: target.slice(0, TARGET_LOG_CAP) })
  return JSON.stringify({
    hookSpecificOutput:
      v.mode === "deny"
        ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: v.text }
        : { hookEventName: "PreToolUse", additionalContext: v.text },
  })
}

/** The rule whose plain matches are rewritten to `bun run repo test` instead of denied. */
const PIPED_TEST_RULE = "no-piped-test"

/**
 * Allow a piped `bun test` call as its `bun run repo test` equivalent (PreToolUse `updatedInput`),
 * raising the Bash timeout to cover the run. Logged to `denies.jsonl` with mode `rewrite`.
 * Saves the agent a denied turn: the deny would only have told it to run this command.
 */
function rewriteJson(root: string, stdin: string, command: string, fixed: TestRewrite): string {
  log(root, "denies.jsonl", { hook: "pre-bash", ruleId: PIPED_TEST_RULE, mode: "rewrite", target: command.slice(0, TARGET_LOG_CAP) })
  const doc = JSON.parse(stdin) as { tool_input?: Record<string, unknown> }
  const input = doc.tool_input ?? {}
  const prior = typeof input.timeout === "number" ? input.timeout : 0
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: `piped bun test rewritten to: ${fixed.command}`,
      updatedInput: { ...input, command: fixed.command, timeout: Math.max(prior, bashTimeoutFor(fixed.maxSeconds)) },
      additionalContext:
        `[repo hook] Ran \`${fixed.command}\` instead of the piped \`bun test\` (rules.json#${PIPED_TEST_RULE}). ` +
        "It prints counts, failing names and error excerpts, and logs the full output. Call it directly next time.",
    },
  })
}

function cwdOf(stdin: string): string | undefined {
  const doc: unknown = JSON.parse(stdin)
  const cwd = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>).cwd : undefined
  return typeof cwd === "string" && cwd.startsWith("/") ? cwd : undefined
}

/** Ruleless rewrite id logged when a raw build/test call in an uninstalled worktree gets `worktree-prep` first. */
const WORKTREE_PREP_ID = "worktree-prep"
/** Bash timeout added for the prep: install (~8 s) plus a cold packages/* build (~44 s), with headroom. */
const PREP_SLACK_MS = 120_000

/**
 * Allow a raw build/typecheck/test call in a linked worktree with no own install, prefixed with
 * `worktree-prep` (see `lib/worktree.ts`): otherwise it resolves modules from the main checkout and
 * fails on wrong hoisted versions. Fires once per worktree (the prep writes its stamp). Logged as a rewrite.
 */
function prepRewriteJson(root: string, stdin: string, command: string, fixed: string): string {
  log(root, "denies.jsonl", { hook: "pre-bash", ruleId: WORKTREE_PREP_ID, mode: "rewrite", target: command.slice(0, TARGET_LOG_CAP) })
  const doc = JSON.parse(stdin) as { tool_input?: Record<string, unknown> }
  const input = doc.tool_input ?? {}
  const prior = typeof input.timeout === "number" ? input.timeout : 120_000
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "linked worktree has no own install: worktree-prep runs first",
      updatedInput: { ...input, command: fixed, timeout: Math.min(600_000, prior + PREP_SLACK_MS) },
      additionalContext:
        "[repo hook] This worktree had no node_modules of its own, so modules would resolve from the main checkout. " +
        "Prefixed `repo worktree-prep` (lockfile install and packages/* build, ~1 min once per worktree).",
    },
  })
}

/**
 * Handle one PreToolUse payload. Returns the JSON to print (a deny, or a warn's advice), or undefined to allow silently.
 * `REPO_HOOKS=off` allows everything. Fails open: any internal error allows the call and is appended to `.repo-logs/hook-errors.jsonl`.
 */
export function preBash(root: string, stdin: string, env: Readonly<Record<string, string | undefined>>): string | undefined {
  try {
    if (killed(root, "pre-bash", env)) return undefined
    const command = commandOf(stdin)
    if (command === undefined) return undefined
    // `REPO_HOOKS=off <cmd>`: one-call escape (the env form only works if set before Claude Code starts).
    if (leadingAssignments(command).env.REPO_HOOKS === "off") {
      log(root, "overrides.jsonl", { hook: "pre-bash", reason: "REPO_HOOKS=off (prefix)", command: command.slice(0, COMMAND_LOG_CAP) })
      return undefined
    }
    const verdict = classifyBash(command, loadRules(root), env, { root })
    if (verdict.decision === "allow") {
      for (const o of verdict.overrides ?? [])
        log(root, "overrides.jsonl", { ruleId: o.ruleId, reason: o.reason, command: command.slice(0, COMMAND_LOG_CAP) })
      // `REPO_WORKTREE_PREP=off <cmd>` counts like the session env; the `.repo-logs/no-prep` marker is read from the worktree.
      const prepEnv = { [PREP_ENV]: leadingAssignments(command).env[PREP_ENV] ?? env[PREP_ENV] }
      const prepped = prepPrefixFor(command, cwdOf(stdin), prepEnv)
      if (prepped !== undefined) return prepRewriteJson(root, stdin, command, prepped)
      const note = prepOffNote(command, cwdOf(stdin), prepEnv)
      if (note !== undefined) {
        log(root, "overrides.jsonl", { hook: "pre-bash", reason: "worktree-prep off", command: command.slice(0, COMMAND_LOG_CAP) })
        return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: note } })
      }
      return undefined
    }
    if (verdict.decision === "deny" && verdict.ruleId === PIPED_TEST_RULE) {
      const fixed = rewritePipedTest(command, root)
      if (fixed !== undefined) return rewriteJson(root, stdin, command, fixed)
    }
    return verdictJson(root, "pre-bash", { ruleId: verdict.ruleId, mode: verdict.decision, text: verdict.reason }, command)
  } catch (e) {
    log(root, "hook-errors.jsonl", { error: e instanceof Error ? e.message : String(e) })
    return undefined
  }
}

function filePathOf(stdin: string): string | undefined {
  const doc: unknown = JSON.parse(stdin)
  if (typeof doc !== "object" || doc === null) return undefined
  const input = (doc as Record<string, unknown>).tool_input
  if (typeof input !== "object" || input === null) return undefined
  const o = input as Record<string, unknown>
  const p = o.file_path ?? o.notebook_path
  return typeof p === "string" && p.length > 0 ? p : undefined
}

/**
 * Handle one PreToolUse `Write` payload. Returns the deny JSON to print, or undefined to allow.
 * Allows existing files, paths outside the repo, `placement.json#hookExempt` scratch dirs and
 * `REPO_ALLOW=<ruleId>` with a reason. (Not `git check-ignore`: root `note.md`/`scratch.ts` are
 * git-ignored yet are exactly the litter the rules exist to stop.)
 * Fails open: any internal error allows the call and is appended to `.repo-logs/hook-errors.jsonl`.
 */
export function preWrite(root: string, stdin: string, env: Readonly<Record<string, string | undefined>>): string | undefined {
  try {
    if (killed(root, "pre-write", env)) return undefined
    const given = filePathOf(stdin)
    if (given === undefined) return undefined
    const abs = resolve(root, given)
    const path = repoRelative(root, given)
    if (path === undefined || path === "") return undefined
    const { rules, hookExempt } = loadPlacement(root)
    const verdict = placeFile(path, rules)
    if (verdict.ok || existsSync(abs) || isHookExempt(path, hookExempt)) return undefined
    const allowed = (env.REPO_ALLOW ?? "").split(/[\s,]+/).filter((s) => s.length > 0)
    const why = (env.REPO_ALLOW_REASON ?? "").trim()
    if (why.length > 0 && allowed.includes(verdict.ruleId)) {
      log(root, "overrides.jsonl", { ruleId: verdict.ruleId, reason: why, command: `Write ${path}` })
      return undefined
    }
    const granted = allowedReason(root, path)
    if (granted !== undefined) {
      log(root, "overrides.jsonl", { ruleId: verdict.ruleId, reason: granted, command: `Write ${path}` })
      return undefined
    }
    const rule = rules.find((r) => r.id === verdict.ruleId)
    const text = rule === undefined ? verdict.reason : renderPlacementText(rule, path)
    return verdictJson(root, "pre-write", { ruleId: verdict.ruleId, mode: verdict.mode, text }, path)
  } catch (e) {
    log(root, "hook-errors.jsonl", { error: e instanceof Error ? e.message : String(e) })
    return undefined
  }
}

const EVENTS = ["pre-bash", "pre-write"] as const

/** `repo hook pre-bash|pre-write`: Claude Code PreToolUse hooks (hidden; wired in .claude/settings.json). */
export const hookCommand: Command = {
  name: "hook",
  summary: "Claude Code hooks (internal)",
  example: "bun run repo hook pre-bash",
  hidden: true,
  async run(args, io) {
    const bad = rejectUnknown(io, "hook", args.filter((a) => !(EVENTS as readonly string[]).includes(a)), { values: ["--root"] })
    if (bad !== undefined) return bad
    const event = args[0]
    if (event !== "pre-bash" && event !== "pre-write") return io.usage("unknown hook event", "bun run repo hook pre-bash")
    const root = resolveRoot(flagValue(args, "--root"))
    let stdin = ""
    try {
      stdin = readFileSync(0, "utf8")
    } catch (e) {
      log(root, "hook-errors.jsonl", { error: e instanceof Error ? e.message : String(e) })
      return 0
    }
    const out = event === "pre-bash" ? preBash(root, stdin, process.env) : preWrite(root, stdin, process.env)
    if (out !== undefined) io.result(out)
    return 0
  },
}
