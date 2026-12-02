// Zero-token mechanism audit (S3 of the harness leverage spike program).
// Read-only. Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-02-mechanism-audit/scan.ts > /tmp-or-scratch/out.json
//
// For every activity key (packages/trace/src/activity.ts) seen in the corpus, per tier:
//   fire rate; solved when fired vs not fired; a task-matched expectation (for each fired run,
//   the solve rate of NOT-fired runs of the same tier and task); billed tokens and model calls
//   after the first firing; extra tokens / calls vs task-matched not-fired runs; compliance
//   (signal-effect responses for injected signals, next-iteration behavior for guard refusals);
//   and loss candidates (fired, failed, where not-fired runs of the same task solve >= 60%).
// Observational only: fired runs are selected by difficulty (most mechanisms fire on runs
// already off track). Read the task-matched expectation, not the raw affected-vs-unaffected gap.
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join } from "node:path"
import { mechanismActivity } from "../../../../packages/trace/src/activity.ts"
import { parseTrace } from "../../../../packages/trace/src/replay.ts"
import type { TraceEvent } from "../../../../packages/trace/src/events.ts"

const ROOT = process.cwd()
const RESULTS: ReadonlyArray<{ corpus: string; file: string }> = [
  { corpus: "head", file: "wiki/Research/Harness-Reports/2026-12-02-h3-release-head/results-main.json" },
  { corpus: "head", file: "wiki/Research/Harness-Reports/2026-12-02-h3-release-head/results-qwen3-14b.json" },
  { corpus: "aoa-off", file: "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-gemma4-e4b.json" },
  { corpus: "aoa-off", file: "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-qwen3-14b.json" },
  { corpus: "aoa-off", file: "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-cogito-8b.json" },
  { corpus: "v020-head", file: "wiki/Research/Harness-Reports/2026-12-02-h3-v020-head/results-v020-head.json" },
]

interface Cell { taskId: string; tier: string; run: string; solved: boolean; traceDir?: string; traceFile?: string | null; billedTokens?: number | null; tokens?: number }
interface Run {
  corpus: string; tier: string; task: string; run: string; runId: string; solved: boolean
  tokens: number; calls: number
  keys: Set<string>
  first: Map<string, { seq: number; iter: number }>
  tokAfter: Map<string, number>; callsAfter: Map<string, number>
  compliance: Map<string, string[]>
}

// One event's keys: reuse mechanismActivity on a one-event trace so key derivation stays the instrument's own.
const keysOf = (e: TraceEvent): Set<string> => new Set(mechanismActivity({ runId: e.runId, events: [e] }))

function traceFor(c: Cell): string | null {
  const dir = c.traceDir ? join(ROOT, c.traceDir) : null
  if (dir === null || !existsSync(dir)) return null
  const files = readdirSync(dir).filter((n) => n.endsWith(".jsonl"))
  return files.length > 0 ? join(dir, files[0]!) : null
}

type Ev = TraceEvent & Record<string, unknown>

function nextIterBehavior(events: readonly Ev[], at: number, refusedTool: string | null): string {
  // The model call after the event: what did the next think do?
  const after = events.filter((e) => e.seq > at)
  const nextThink = after.find((e) => e.kind === "llm-exchange" && e["purpose"] === "think")
  if (!nextThink) return "end"
  const callId = nextThink["callId"]
  const calls = after.filter((e) => e.kind === "tool-call-start" && e["llmCallId"] === callId).map((e) => String(e["toolName"]))
  const domain = calls.filter((n) => !["todo", "recall", "final-answer", "brief", "pulse", "find", "discover-tools"].includes(n))
  if (calls.includes("final-answer")) return "answer"
  if (refusedTool !== null && domain.includes(refusedTool)) return "repeat-tool"
  if (domain.length > 0) return "new-work"
  const resp = nextThink["response"] as { content?: string } | undefined
  return (resp?.content ?? "").trim().length > 0 ? "text" : "empty"
}

const runs: Run[] = []
// CORPUS=head (or aoa-off, v020-head) restricts the scan to one corpus.
for (const { corpus, file } of RESULTS.filter((r) => process.env["CORPUS"] === undefined || r.corpus === process.env["CORPUS"])) {
  const cells = (JSON.parse(readFileSync(join(ROOT, file), "utf8")) as { cells: Cell[] }).cells
  for (const c of cells) {
    const tf = traceFor(c)
    if (tf === null) continue
    const trace = parseTrace(readFileSync(tf, "utf8"))
    const events = trace.events as readonly Ev[]
    const exch = events.filter((e) => e.kind === "llm-exchange")
    const tokOf = (e: Ev): number => { const r = e["response"] as { tokensIn?: number; tokensOut?: number } | undefined; return (r?.tokensIn ?? 0) + (r?.tokensOut ?? 0) }
    const r: Run = {
      corpus, tier: c.tier, task: c.taskId, run: c.run, runId: trace.runId, solved: c.solved,
      tokens: exch.reduce((s, e) => s + tokOf(e), 0), calls: exch.length,
      keys: new Set(mechanismActivity(trace)), first: new Map(), tokAfter: new Map(), callsAfter: new Map(), compliance: new Map(),
    }
    const sigKey = new Map<string, string>()
    const compiled = new Set<string>()
    for (const e of events) {
      let ks = keysOf(e)
      if (e.kind === "contract-compiled") for (const q of (e["requirements"] as Array<{ id: string }>)) compiled.add(q.id)
      if (e.kind === "ledger-entry") {
        ks = new Set()
        for (const en of (e["entries"] as Array<Record<string, unknown>>)) {
          if (en["kind"] === "requirement" && en["status"] === "declared" && typeof en["requirementId"] === "string" && !compiled.has(en["requirementId"] as string))
            ks.add(`requirement:${typeof en["requirementKind"] === "string" ? en["requirementKind"] : "unknown"}@declared-mid-run`)
        }
      }
      for (const k of ks) {
        if (!r.first.has(k)) r.first.set(k, { seq: e.seq, iter: e.iter })
        if (e.kind === "harness-signal-injected" && typeof e["signalId"] === "string") sigKey.set(e["signalId"] as string, k)
        if (e.kind === "guard-fired" && (e["outcome"] === "block" || e["outcome"] === "redirect")) {
          const md = e["metadata"] as Record<string, unknown> | undefined
          const tool = typeof md?.["toolName"] === "string" ? (md["toolName"] as string) : null
          const arr = r.compliance.get(k) ?? []; arr.push(`next:${nextIterBehavior(events, e.seq, tool)}`); r.compliance.set(k, arr)
        }
      }
      if (e.kind === "signal-effect") {
        const k = sigKey.get(String(e["signalId"]))
        if (k) { const arr = r.compliance.get(k) ?? []; arr.push(`effect:${String(e["response"])}`); r.compliance.set(k, arr) }
      }
    }
    for (const [k, f] of r.first) {
      const later = exch.filter((e) => e.seq > f.seq)
      r.tokAfter.set(k, later.reduce((s, e) => s + tokOf(e), 0))
      r.callsAfter.set(k, later.length)
    }
    runs.push(r)
  }
}

// Aggregate per (key, tier). Tier = model; corpora pooled per model, and also reported per corpus.
const tiers = [...new Set(runs.map((r) => r.tier))].sort()
const allKeys = [...new Set(runs.flatMap((r) => [...r.keys]))].sort()
const mean = (xs: number[]): number => (xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length)
const out: Record<string, unknown>[] = []
for (const key of allKeys) {
  for (const tier of tiers) {
    const pool = runs.filter((r) => r.tier === tier)
    const fired = pool.filter((r) => r.keys.has(key))
    if (fired.length === 0) continue
    const not = pool.filter((r) => !r.keys.has(key))
    let expSolved = 0, matched = 0, matchedSolved = 0, extraTok: number[] = [], extraCalls: number[] = []
    const losses: string[] = []
    for (const f of fired) {
      const peers = not.filter((r) => r.task === f.task && r.corpus === f.corpus)
      const peersAny = peers.length > 0 ? peers : not.filter((r) => r.task === f.task)
      if (peersAny.length === 0) continue
      matched++
      const p = peersAny.filter((r) => r.solved).length / peersAny.length
      expSolved += p
      if (f.solved) matchedSolved++
      extraTok.push(f.tokens - mean(peersAny.map((r) => r.tokens)))
      extraCalls.push(f.calls - mean(peersAny.map((r) => r.calls)))
      if (!f.solved && p >= 0.6) losses.push(`${f.corpus}/${f.task}/run${f.run} ${f.runId} seq${f.first.get(key)!.seq} iter${f.first.get(key)!.iter} peers ${peersAny.filter((r) => r.solved).length}/${peersAny.length}`)
    }
    const comp: Record<string, number> = {}
    for (const f of fired) for (const c of f.compliance.get(key) ?? []) comp[c] = (comp[c] ?? 0) + 1
    out.push({
      key, tier, runs: pool.length, fired: fired.length,
      firedTasks: [...new Set(fired.map((r) => r.task))].join(","),
      solvedFired: fired.filter((r) => r.solved).length, solvedNot: not.filter((r) => r.solved).length, notRuns: not.length,
      matched, matchedSolved, expSolved: +expSolved.toFixed(1),
      extraTokPerRun: Math.round(mean(extraTok)), extraCallsPerRun: +mean(extraCalls).toFixed(1),
      tokAfterSolved: Math.round(mean(fired.filter((r) => r.solved).map((r) => r.tokAfter.get(key)!))),
      tokAfterFailed: Math.round(mean(fired.filter((r) => !r.solved).map((r) => r.tokAfter.get(key)!))),
      callsAfterSolved: +mean(fired.filter((r) => r.solved).map((r) => r.callsAfter.get(key)!)).toFixed(1),
      callsAfterFailed: +mean(fired.filter((r) => !r.solved).map((r) => r.callsAfter.get(key)!)).toFixed(1),
      compliance: comp, losses,
    })
  }
}
// Per-task split of each (key, tier): fired solved/n vs not-fired solved/n on the same task.
const perTask: Record<string, Record<string, string>> = {}
for (const key of allKeys) for (const tier of tiers) {
  const pool = runs.filter((r) => r.tier === tier)
  const tasks = [...new Set(pool.filter((r) => r.keys.has(key)).map((r) => r.task))]
  if (tasks.length === 0 || tasks.length > 8) continue
  perTask[`${key} | ${tier}`] = Object.fromEntries(tasks.map((t) => {
    const p = pool.filter((r) => r.task === t), f = p.filter((r) => r.keys.has(key)), n = p.filter((r) => !r.keys.has(key))
    return [t, `fired ${f.filter((r) => r.solved).length}/${f.length} not ${n.filter((r) => r.solved).length}/${n.length}`]
  }))
}
const summary = tiers.map((t) => { const p = runs.filter((r) => r.tier === t); return { tier: t, runs: p.length, solved: p.filter((r) => r.solved).length, byCorpus: Object.fromEntries([...new Set(p.map((r) => r.corpus))].map((c) => [c, p.filter((r) => r.corpus === c).length])) } })
console.log(JSON.stringify({ summary, keys: allKeys.length, rows: out, perTask }, null, 1))
