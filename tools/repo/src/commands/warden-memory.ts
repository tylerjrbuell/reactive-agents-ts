import { readFileSync } from "node:fs"
import type { Command } from "../cli.ts"
import { flagValue, rejectUnknown, splitArgs } from "../lib/args.ts"
import type { Io } from "../lib/output.ts"
import { resolveRoot } from "../lib/root.ts"
import {
  loadMemory,
  MEMORY_DIR,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_LINES,
  promoteMemory,
  reportProposals,
  storeProblems,
  storeVerdict,
} from "../lib/warden-memory.ts"

const HELP = "bun run repo warden-memory --help"

function readInput(source: string): string {
  return readFileSync(source === "-" ? 0 : source, "utf8")
}

/** Parse `--only 1,3` into 0-based indexes into a list of `count` items, or an error message. */
function parseOnly(raw: string, count: number): number[] | string {
  const parts = raw.split(",").map((s) => s.trim())
  const idx: number[] = []
  for (const p of parts) {
    const n = Number(p)
    if (!/^\d+$/.test(p) || n < 1 || n > count) return `--only ${raw}: each index must be 1..${count} (the report has ${count} proposal(s))`
    if (!idx.includes(n - 1)) idx.push(n - 1)
  }
  return idx
}

function load(io: Io, root: string, warden: string): number {
  const r = loadMemory(root, warden)
  io.data(r)
  if (r.kind === "unknown")
    return io.fail(`unknown warden "${warden}": not a key under wardens: in .claude/wardens.yaml`, `bun run warden memory load <one of: ${r.declared.join(", ")}>`)
  if (r.kind === "empty") {
    io.result(`no memory yet for ${warden} (${r.path} absent); propose lessons under memory-proposals in your UpwardReport`)
    return 0
  }
  for (const l of r.text.replace(/\n$/, "").split("\n")) io.result(l)
  if (r.truncated) io.result(`[truncated: ${r.omittedLines} more line(s) past the cap of ${MEMORY_MAX_LINES} lines / ${MEMORY_MAX_BYTES} bytes]`)
  if (r.topics.length > 0) io.result(`topics: ${r.topics.join(", ")} (Read ${MEMORY_DIR}/${warden}/<topic> when the mission touches it)`)
  io.result("next: apply these lessons; propose new ones under memory-proposals in your UpwardReport")
  return 0
}

function promote(io: Io, root: string, warden: string, source: string, only: string | undefined): number {
  let text: string
  try {
    text = readInput(source)
  } catch (e) {
    return io.usage(`cannot read ${source}: ${e instanceof Error ? e.message : String(e)}`, HELP)
  }
  const v = reportProposals(text)
  if (!v.ok) return io.fail(v.errors.map((e) => `error: ${e}`).join("\n"), "fix memory-proposals in the report (bun run repo warden-report <file>)")
  let picked = v.proposals
  if (only !== undefined) {
    const idx = parseOnly(only, v.proposals.length)
    if (typeof idx === "string") return io.usage(idx, HELP)
    picked = idx.map((i) => v.proposals[i] as string)
  }
  if (picked.length === 0) {
    io.data({ added: [], skipped: [] })
    io.result("nothing to promote: the report has no memory-proposals")
    return 0
  }
  const r = promoteMemory(root, warden, picked)
  io.data(r)
  if (!r.ok) return io.fail(r.error, `bun run warden memory load ${warden}`)
  for (const s of r.skipped) io.out(`skip (already present): ${s}`)
  for (const a of r.added) io.out(`add: ${a}`)
  io.result(
    r.added.length === 0
      ? "next: nothing changed (every proposal is already in memory)"
      : `next: review git diff ${MEMORY_DIR}/${warden}/MEMORY.md and commit it with the mission's PR`,
  )
  return 0
}

function validate(io: Io, source: string): number {
  let text: string
  try {
    text = readInput(source)
  } catch (e) {
    return io.usage(`cannot read ${source}: ${e instanceof Error ? e.message : String(e)}`, HELP)
  }
  const v = reportProposals(text)
  io.data(v)
  if (!v.ok) return io.fail(`memory-proposals invalid\n${v.errors.map((e) => `error: ${e}`).join("\n")}`, "fix memory-proposals in the report (.agents/skills/upward-report/SKILL.md)")
  io.result(`memory-proposals: ${v.proposals.length} valid`)
  return 0
}

function check(io: Io, root: string): number {
  io.data({ problems: storeProblems(root) })
  const r = storeVerdict(root)
  if (r.ok) {
    io.result(r.output)
    return 0
  }
  for (const l of r.output.split("\n")) io.out(l)
  return io.fail("warden memory store has problems", r.next ?? "bun run repo warden-memory check")
}

/** `repo warden-memory load|promote|validate|check`: the provider-agnostic warden memory store. */
export const wardenMemoryCommand: Command = {
  name: "warden-memory",
  summary: "Warden memory store: load, promote, validate proposals, check the store",
  example: "bun run repo warden-memory load kernel-warden",
  detail: [
    `store: ${MEMORY_DIR}/<warden>/MEMORY.md (cap ${MEMORY_MAX_LINES} lines / ${MEMORY_MAX_BYTES} bytes) plus optional topic *.md; any harness reads it via bun run warden memory load <warden>`,
    "load <warden>: print the capped memory and topic names; undeclared warden -> exit 1; no memory yet -> one-line note, exit 0",
    "promote <warden> <report|-> [--only 1,3]: append the report's memory-proposals under ## Lessons; skips duplicates; refuses (writes nothing) past the cap",
    "validate <report|->: check only the report's memory-proposals (scripts/warden.sh check-report runs it after the wardens CLI)",
    "check: the warden-memory gate (undeclared dirs, over-cap MEMORY.md, secret patterns)",
  ],
  async run(args, io) {
    const { positionals, flagTokens } = splitArgs(args, ["--root", "--only"])
    const bad = rejectUnknown(io, "warden-memory", flagTokens, { values: ["--root", "--only"] })
    if (bad !== undefined) return bad
    const root = resolveRoot(flagValue(flagTokens, "--root"))
    const [sub, ...rest] = positionals
    const only = flagValue(flagTokens, "--only")
    if (only !== undefined && sub !== "promote") return io.usage("--only applies to promote only", HELP)
    const arity = (n: number, shape: string): number | undefined =>
      rest.length === n ? undefined : io.usage(`usage: warden-memory ${shape}`, HELP)
    switch (sub) {
      case "load":
        return arity(1, "load <warden>") ?? load(io, root, rest[0] as string)
      case "promote":
        return arity(2, "promote <warden> <report-file|-> [--only 1,3]") ?? promote(io, root, rest[0] as string, rest[1] as string, only)
      case "validate":
        return arity(1, "validate <report-file|->") ?? validate(io, rest[0] as string)
      case "check":
        return arity(0, "check") ?? check(io, root)
      default:
        return io.usage(`expected load | promote | validate | check (got ${JSON.stringify(sub ?? "")})`, HELP)
    }
  },
}
