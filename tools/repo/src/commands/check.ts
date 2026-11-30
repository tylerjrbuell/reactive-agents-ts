import { spawn } from "node:child_process"
import type { Command } from "../cli.ts"
import { flagValue, rejectUnknown } from "../lib/args.ts"
import { builtins, fixers, type BuiltinCtx, type BuiltinResult } from "../lib/builtins.ts"
import { changedFiles, stagedFiles } from "../lib/changed-files.ts"
import { expiry, loadChecks, registryProblems, selectChecks, type CheckEntry, type Stage } from "../lib/manifest.ts"
import { resolveRoot } from "../lib/root.ts"

interface Outcome {
  id: string
  ok: boolean
  next?: string
}

/** Message of a thrown value. */
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * Run a builtin. A throw is a failed check, not a tool crash: builtins throw on invalid repo
 * input (an over-long catalog.json summary, a malformed manifest), which the commit must not
 * slip past. Gates fail closed; `repo check` exits 1 and pre-commit blocks.
 */
function runBuiltin(root: string, c: CheckEntry, ctx: BuiltinCtx): BuiltinResult {
  const fn = builtins[c.script.slice("builtin:".length)]
  if (!fn) return { ok: false, output: `unknown builtin ${c.script}` }
  try {
    return fn(root, c, ctx)
  } catch (e) {
    return { ok: false, output: `${c.id} errored: ${message(e)}`, next: `fix the input named above, then bun run repo check --only ${c.id}` }
  }
}

/** Run one check, forwarding output line by line as it arrives. */
function run(root: string, c: CheckEntry, ctx: BuiltinCtx, emit: (line: string) => void): Promise<{ ok: boolean; next?: string }> {
  if (c.script.startsWith("builtin:")) {
    const r = runBuiltin(root, c, ctx)
    for (const l of r.output.split("\n")) if (l.length > 0) emit(l)
    return Promise.resolve({ ok: r.ok, ...(r.next === undefined ? {} : { next: r.next }) })
  }
  return new Promise((done) => {
    const child = spawn("bash", [c.script], { cwd: root, stdio: ["ignore", "pipe", "pipe"] })
    let pending = ""
    const feed = (chunk: Buffer): void => {
      pending += chunk.toString("utf8")
      const parts = pending.split("\n")
      pending = parts.pop() ?? ""
      for (const l of parts) emit(l)
    }
    child.stdout.on("data", feed)
    child.stderr.on("data", feed)
    child.on("close", (code) => {
      if (pending.length > 0) emit(pending)
      done({ ok: code === 0 })
    })
    child.on("error", () => done({ ok: false }))
  })
}

/** `repo check`: run each registered gate once. */
export function makeCheck(list: () => readonly Command[]): Command {
  return {
    name: "check",
    summary: "Run registered gates from checks.json, each once",
    example: "bun run repo check --changed",
    detail: [`--fix: before a gate runs, apply its deterministic fixer if it has one (${Object.keys(fixers).join(", ")})`],
    async run(args, io) {
      const bad = rejectUnknown(io, "check", args, {
        flags: ["--all", "--changed", "--staged", "--fix"],
        values: ["--stage", "--only", "--root"],
      })
      if (bad !== undefined) return bad
      const stage = (flagValue(args, "--stage") ?? "ci") as Stage
      if (!["hook", "pre-commit", "ci"].includes(stage))
        return io.usage(`unknown stage: ${stage}`, "bun run repo check --help")
      if (["--all", "--changed", "--staged"].filter((f) => args.includes(f)).length > 1)
        return io.usage("--all, --changed and --staged are mutually exclusive", "bun run repo check --help")
      const root = resolveRoot(flagValue(args, "--root"))
      const only = flagValue(args, "--only")

      // An invalid checks.json is a repo problem (fixable by editing it), not a tool crash: fail, exit 1.
      let checks: readonly CheckEntry[]
      try {
        checks = loadChecks(root)
      } catch (e) {
        return io.fail(`tools/repo/checks.json is invalid: ${message(e)}`, "fix tools/repo/checks.json, then bun run repo check --all")
      }
      const problems = registryProblems(root, checks)
      if (problems.unregistered.length > 0) {
        const names = problems.unregistered.map((s) => s.replace(/^scripts\//, ""))
        return io.fail(
          `unregistered check scripts: ${names.join(", ")}`,
          `add ${(names[0] as string).replace(/\.sh$/, "")} to tools/repo/checks.json`,
        )
      }
      if (problems.missing.length > 0)
        return io.fail(`checks.json references missing scripts: ${problems.missing.join(", ")}`, "remove it from tools/repo/checks.json")

      const today = new Date().toISOString().slice(0, 10)
      const ctx: BuiltinCtx = { today, commandNames: list().map((c) => c.name) }
      const exp = expiry(checks, today)
      for (const id of exp.warn) io.out(`warn: ${id} is past reviewBy (tools/repo/checks.json)`)
      // Expiry blocks only CI-style runs; hooks and pre-commit just warn so a commit is never blocked by a date.
      if (exp.fail.length > 0 && stage !== "ci")
        io.out(`warn: past reviewBy + 30 days: ${exp.fail.join(", ")} (fails in CI; bump reviewBy in tools/repo/checks.json)`)
      else if (exp.fail.length > 0)
        return io.fail(`checks past reviewBy + 30 days: ${exp.fail.join(", ")}`, "bump reviewBy in tools/repo/checks.json after reviewing the entry")

      let selected: readonly CheckEntry[]
      if (only !== undefined) {
        selected = checks.filter((c) => c.id === only)
        if (selected.length === 0) return io.usage(`unknown check id: ${only}`, "bun run repo check --all")
      } else if (args.includes("--all")) selected = checks.filter((c) => c.stages.includes(stage))
      else selected = selectChecks(checks, args.includes("--staged") ? stagedFiles(root) : changedFiles(root), stage)

      const outcomes: Outcome[] = []
      for (const c of selected) {
        // Lines the output cap dropped; replayed uncapped if the check fails, so failure detail is never lost.
        const dropped: string[] = []
        const emit = (l: string): void => void (io.out(l) || dropped.push(l))
        emit(`── ${c.id}`)
        const fixer = args.includes("--fix") ? fixers[c.id] : undefined
        if (fixer !== undefined) for (const f of fixer(root)) emit(`fixed: ${f}`)
        const r = await run(root, c, ctx, emit)
        if (!r.ok) io.replay(dropped)
        outcomes.push({ id: c.id, ...r })
      }
      const failed = outcomes.filter((o) => !o.ok)
      const summary = `checks: ${outcomes.length - failed.length} pass, ${failed.length} fail`
      io.data({ checks: outcomes, pass: outcomes.length - failed.length, fail: failed.length })
      if (failed.length > 0)
        return io.fail(`${summary}\nfailed: ${failed.map((o) => o.id).join(", ")}`, (failed[0] as Outcome).next ?? `bun run repo check --only ${(failed[0] as Outcome).id}`)
      io.result(summary)
      return 0
    },
  }
}
