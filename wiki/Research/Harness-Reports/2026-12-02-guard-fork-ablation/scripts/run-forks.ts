// Driver for the guard fork ablation (2026-12-02): runs the on/off fork pair of
// every manifest activation, one fork process at a time (one live model on the
// GPU), resumable. Stops starting forks after --budget-sec so a foreground call
// fits a 590 s timeout; re-invoke until it prints remaining=0.
//   bun run run-forks.ts [--budget-sec 380] [--tier cogito:8b] [--mech duplicate_guard,...]
// Contention: checks the host before each fork (same check run-h3 uses); waits
// up to 60 s, then stops the chunk. Never forces past it.
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { checkContention, formatContention } from "../../../../../packages/benchmarks/src/preflight-provenance.ts"

const ROOT = new URL("../../../../../", import.meta.url).pathname
const DIR = new URL("../", import.meta.url).pathname
const TRACE_ROOT = `${ROOT}packages/benchmarks/benchmark-traces/guard-fork-ablation`
const arg = (n: string): string | undefined => {
  const i = process.argv.indexOf(`--${n}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const budgetSec = Number(arg("budget-sec") ?? 380)
const tierFilter = arg("tier")?.split(",")
const mechFilter = arg("mech")?.split(",")

interface Activation { corpus: string; results: string; cellId: string; tier: string; mech: string; toggle: string; key: string; forkAt: number }
const PRIORITY = ["duplicate_guard", "stall_deliverable", "repetition_guard", "write_before_read_guard", "tool_failure_redirect", "ri_early_stop"]
const TIER_ORDER = ["cogito:8b", "gemma4:e4b", "qwen3:14b", "qwen3:4b"]
const all = (JSON.parse(readFileSync(`${DIR}manifest.json`, "utf8")) as { activations: Activation[] }).activations
const todo = all
  .filter((a) => (!tierFilter || tierFilter.includes(a.tier)) && (!mechFilter || mechFilter.includes(a.mech)))
  .sort((a, b) => TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) || PRIORITY.indexOf(a.mech) - PRIORITY.indexOf(b.mech))

const outOf = (a: Activation) => `${DIR}forks/${a.corpus}--${a.mech}.json`
// A fork that exited without a record is logged here and not retried.
const FAILED = `${DIR}forks/failed.jsonl`
const failed = (a: Activation, arm: string): boolean =>
  existsSync(FAILED) && readFileSync(FAILED, "utf8").split("\n").some((l) => l === JSON.stringify([a.corpus, a.mech, a.cellId, arm]))
const done = (a: Activation, arm: "on" | "off"): boolean => {
  if (failed(a, arm)) return true
  const f = outOf(a)
  if (!existsSync(f)) return false
  const recs = (JSON.parse(readFileSync(f, "utf8")) as { forks: { cellId: string; arm: string }[] }).forks
  return recs.some((r) => r.cellId === a.cellId && r.arm === arm)
}

async function waitClear(tier: string): Promise<boolean> {
  for (let i = 0; i < 12; i++) {
    const r = await checkContention([tier])
    if (r.ok) return true
    if (i === 0) console.error(formatContention(r, false))
    await new Promise((res) => setTimeout(res, 5000))
  }
  return false
}

const t0 = Date.now()
let ran = 0
let lastTier: string | null = null
for (const a of todo) {
  for (const arm of ["on", "off"] as const) {
    if (done(a, arm)) continue
    if ((Date.now() - t0) / 1000 > budgetSec) {
      const remaining = todo.reduce((n, x) => n + (done(x, "on") ? 0 : 1) + (done(x, "off") ? 0 : 1), 0)
      console.log(`[run-forks] budget reached: ran=${ran} remaining=${remaining}`)
      process.exit(0)
    }
    // Switching tier: unload this driver's previous tier so it does not read as a foreign model.
    if (lastTier !== null && lastTier !== a.tier) spawnSync("ollama", ["stop", lastTier])
    lastTier = a.tier
    if (!(await waitClear(a.tier))) {
      console.log(`[run-forks] contention did not clear; stopping chunk. ran=${ran}`)
      process.exit(3)
    }
    const args = [
      "run", `${ROOT}packages/benchmarks/src/fork/fork-replay.ts`,
      "--results", `${ROOT}${a.results}`, "--cell", a.cellId, "--activation", a.key, "--arm", arm,
      ...(arm === "off" ? ["--toggle", a.toggle] : []),
      "--out", outOf(a), "--trace-root", `${TRACE_ROOT}/${a.corpus}/${a.mech}`, "--cell-timeout-sec", "180",
    ]
    const r = spawnSync("bun", args, { cwd: ROOT, encoding: "utf8", timeout: 240_000 })
    const rec = (r.stdout ?? "").split("\n").find((l) => l.startsWith("[fork]"))
    if (rec === undefined) {
      mkdirSync(`${DIR}forks`, { recursive: true })
      appendFileSync(FAILED, `${JSON.stringify([a.corpus, a.mech, a.cellId, arm])}\n`)
    }
    const line = rec ?? `(no record) exit=${r.status} ${(r.stderr ?? "").split("\n").filter(Boolean).slice(-3).join(" | ")}`
    console.log(`${a.mech} ${a.corpus} ${line}`)
    ran++
  }
}
const remaining = todo.reduce((n, x) => n + (done(x, "on") ? 0 : 1) + (done(x, "off") ? 0 : 1), 0)
console.log(`[run-forks] ran=${ran} remaining=${remaining}`)
