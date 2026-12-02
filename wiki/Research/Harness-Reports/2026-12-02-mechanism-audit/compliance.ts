// Compliance of prose-only steering, measured from the next model call (not from the
// kernel's own `signal-effect` record, which mis-scores two signals; see the report).
// Read-only, zero tokens. Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-02-mechanism-audit/compliance.ts
//
// For each injected signal (by origin, text prefix) and each refusing guard event:
//   call      next think made a domain tool call
//   same-args next think repeated the exact call the signal/guard was about (same tool + args)
//   other     next think called a different domain tool than the target tool
//   answer    final-answer, or prose with no call
//   end       no later think
// Also: the parallel tool hint (system-prompt sentence) vs the share of think turns that
// batch 2+ domain calls, for runs where the hint rendered vs runs where it did not, per tier;
// and curator compressions per tier.
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join } from "node:path"

const ROOT = process.cwd()
const RESULTS = [
  "wiki/Research/Harness-Reports/2026-12-02-h3-release-head/results-main.json",
  "wiki/Research/Harness-Reports/2026-12-02-h3-release-head/results-qwen3-14b.json",
  "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-gemma4-e4b.json",
  "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-qwen3-14b.json",
  "wiki/Research/Ablations/2026-12-02-act-or-answer-retry-seeded/results/off-cogito-8b.json",
  "wiki/Research/Harness-Reports/2026-12-02-h3-v020-head/results-v020-head.json",
]
const META = new Set(["todo", "recall", "final-answer", "brief", "pulse", "find", "discover-tools", "checkpoint"])
type E = Record<string, unknown> & { kind: string; seq: number; iter: number }
interface Cell { taskId: string; tier: string; solved: boolean; traceDir?: string }

const tally = new Map<string, Record<string, number>>()
const bump = (k: string, v: string): void => { const t = tally.get(k) ?? {}; t[v] = (t[v] ?? 0) + 1; tally.set(k, t) }
const batch = new Map<string, { hintTurns: number; hintMulti: number; noTurns: number; noMulti: number }>()
const curator = new Map<string, { runs: number; compressedRuns: number; compressions: number; failedWithCompression: number }>()

for (const file of RESULTS) {
  for (const c of (JSON.parse(readFileSync(join(ROOT, file), "utf8")) as { cells: Cell[] }).cells) {
    const dir = c.traceDir ? join(ROOT, c.traceDir) : ""
    if (!dir || !existsSync(dir)) continue
    const f = readdirSync(dir).find((n) => n.endsWith(".jsonl"))
    if (!f) continue
    const events: E[] = []
    const seen = new Set<number>()
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line) continue
      try { const e = JSON.parse(line) as E; if (!seen.has(e.seq)) { seen.add(e.seq); events.push(e) } } catch { /* torn line */ }
    }
    events.sort((a, b) => a.seq - b.seq)
    const thinks = events.filter((e) => e.kind === "llm-exchange" && e["purpose"] === "think")
    const callsOf = (think: E): Array<{ name: string; args: string }> =>
      events.filter((e) => e.kind === "tool-call-start" && e["llmCallId"] === think["callId"]).map((e) => ({ name: String(e["toolName"]), args: JSON.stringify(e["args"]) }))
    const lastCallBefore = (seq: number, tool?: string): { name: string; args: string } | null => {
      const s = events.filter((e) => e.kind === "tool-call-start" && e.seq < seq && (tool === undefined || e["toolName"] === tool)).pop()
      return s ? { name: String(s["toolName"]), args: JSON.stringify(s["args"]) } : null
    }
    const classify = (at: number, targetTool: string | null): string => {
      const next = thinks.find((t) => t.seq > at)
      if (!next) return "end"
      const calls = callsOf(next).filter((x) => !META.has(x.name))
      if (callsOf(next).some((x) => x.name === "final-answer")) return "answer"
      if (calls.length === 0) return "answer"
      if (targetTool !== null) {
        const prev = lastCallBefore(at, targetTool)
        if (prev && calls.some((x) => x.name === targetTool && x.args === prev.args)) return "same-args"
        if (calls.some((x) => x.name === targetTool)) return "target-new-args"
        return "other"
      }
      return "call"
    }
    for (const e of events) {
      if (e.kind === "harness-signal-injected") {
        const origin = String(e["origin"]).replace(/:\d+(?::\d+)?(:\w+)?$/, "")
        const text = String(e["contentPreview"] ?? "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 28)
        if (origin === "parallel-tool-hint") continue
        const target = typeof e["targetTool"] === "string" ? (e["targetTool"] as string) : null
        bump(`${c.tier} | signal ${e["signalKind"]}@${origin} "${text}"`, classify(e.seq, target))
      }
      if (e.kind === "guard-fired" && (e["outcome"] === "block" || e["outcome"] === "redirect")) {
        const g = String(e["guard"])
        if (["plan-fanout-split", "plan-ref-normalized", "dispatcher_early_stop", "stall_deliverable", "ri-early-stop"].includes(g)) continue
        const md = e["metadata"] as Record<string, unknown> | undefined
        const tool = typeof md?.["toolName"] === "string" ? (md["toolName"] as string) : null
        bump(`${c.tier} | guard ${g}:${e["outcome"]}${g === "exit_gate" ? `<${String(md?.["proposedBy"])}>` : ""}`, classify(e.seq, tool))
      }
    }
    const hinted = events.some((e) => e.kind === "harness-signal-injected" && e["origin"] === "parallel-tool-hint")
    const b = batch.get(c.tier) ?? { hintTurns: 0, hintMulti: 0, noTurns: 0, noMulti: 0 }
    for (const t of thinks) {
      const n = callsOf(t).filter((x) => !META.has(x.name)).length
      if (n === 0) continue
      if (hinted) { b.hintTurns++; if (n > 1) b.hintMulti++ } else { b.noTurns++; if (n > 1) b.noMulti++ }
    }
    batch.set(c.tier, b)
    const cur = curator.get(c.tier) ?? { runs: 0, compressedRuns: 0, compressions: 0, failedWithCompression: 0 }
    const comp = events.filter((e) => e.kind === "curator-decision" && e["action"] !== "kept").length
    cur.runs++; cur.compressions += comp
    if (comp > 0) { cur.compressedRuns++; if (!c.solved) cur.failedWithCompression++ }
    curator.set(c.tier, cur)
  }
}
console.log("## prose / refusal compliance (next think)")
for (const [k, v] of [...tally].sort()) console.log(k, JSON.stringify(v))
console.log("## parallel batching: turns with a domain call, share with 2+ calls")
for (const [k, v] of batch) console.log(k, `hint ${v.hintMulti}/${v.hintTurns}`, `no-hint ${v.noMulti}/${v.noTurns}`)
console.log("## curator non-kept decisions")
for (const [k, v] of curator) console.log(k, JSON.stringify(v))
