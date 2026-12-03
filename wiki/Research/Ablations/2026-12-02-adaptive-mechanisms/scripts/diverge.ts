// First divergence per seed pair: walks the off and on traces' llm-exchange events
// in order and reports where they first differ, and how:
//   request  = the harness sent a different request (system prompt, messages, tool list, sampling)
//   response = same request, different model output (decode nondeterminism)
//   length   = one arm made more model calls with everything before identical
// A pair whose first divergence is a "request" with forced=0 differs for a reason
// other than the mechanism (rw-9's per-run API port, plan-execute step order).
//   bun diverge.ts <results dir> [--all]
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

type Ex = Record<string, unknown> & { kind: string; seq: number; guard?: string; response?: Record<string, unknown> }
type Cell = { taskId: string; run: number; accuracy: number | null; traceFile: string | null }
const dir = process.argv[2]!
const all = process.argv.includes("--all")
const abs = (p: string): string => (p.startsWith("/") ? p : new URL(`../../../../../${p}`, import.meta.url).pathname)
const load = (arm: string, tier: string): Cell[] => (JSON.parse(readFileSync(join(dir, `${arm}-${tier}.json`), "utf8")) as { cells: Cell[] }).cells
const ev = (f: string | null): Ex[] => (f && existsSync(abs(f)) ? readFileSync(abs(f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Ex).sort((a, b) => a.seq - b.seq) : [])
// Workspace paths and timestamps differ per run by construction; normalise them away.
const norm = (s: string): string => s.replace(/\/tmp\/[^"\s]*/g, "<tmp>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<ts>")
const reqOf = (x: Ex): string => norm(JSON.stringify({ s: x.systemPrompt, m: x.messages, t: x.toolSchemaNames, temp: x.temperature, mt: x.maxTokens }))
const resOf = (x: Ex): string => { const { durationMs: _d, usage: _u, ...r } = x.response ?? {}; return norm(JSON.stringify(r)) }
const at = (a: string, b: string): string => { let k = 0; while (a[k] === b[k]) k++; return `off:${a.slice(Math.max(0, k - 40), k + 60)} | on:${b.slice(Math.max(0, k - 40), k + 60)}` }

for (const tier of ["cogito-8b", "gemma4-e4b", "qwen3-14b"]) {
  const off = load("off", tier), on = load("on", tier)
  for (const a of off) {
    const b = on.find((c) => c.taskId === a.taskId && c.run === a.run)
    if (!b) continue
    const A = ev(a.traceFile), B = ev(b.traceFile)
    const la = A.filter((e) => e.kind === "llm-exchange"), lb = B.filter((e) => e.kind === "llm-exchange")
    const forced = B.filter((e) => e.kind === "guard-fired" && e.guard === "act-or-answer").length
    let i = 0, kind = "identical", detail = ""
    for (; i < Math.max(la.length, lb.length); i++) {
      const x = la[i], y = lb[i]
      if (!x || !y) { kind = "length"; break }
      if (reqOf(x) !== reqOf(y)) { kind = "request"; detail = at(reqOf(x), reqOf(y)); break }
      if (resOf(x) !== resOf(y)) { kind = "response"; detail = at(resOf(x), resOf(y)); break }
    }
    if (kind === "identical" && !all) continue
    console.log(`${tier} ${a.taskId} r${a.run} forced=${forced} acc ${a.accuracy?.toFixed(2)}->${b.accuracy?.toFixed(2)} firstDiff=${kind}@${i}/${la.length},${lb.length} ${detail.replace(/\n/g, " ").replace(/\/home\/[^"\s]*/g, "<path>").slice(0, 240)}`)
  }
}
