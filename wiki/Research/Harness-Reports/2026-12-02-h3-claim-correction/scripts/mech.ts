// Per-tier mechanism and cost read of one or more H3 results files. Zero tokens:
// reads results JSON + each cell's trace JSONL.
//
//   bun .../scripts/mech.ts <label>=<results.json>[,<results.json>] ... [--tasks a,b] [--runs 0,1,2]
//
// Per tier it prints:
//   - graded-solved vs status-success agreement ("false failure" = graded solved, status not success;
//     "false success" = status success, not graded solved);
//   - model-answer denials (guard exit_gate outcome block, metadata.proposedBy "model"), runs with
//     an exit_gate_model_bound release, and never-ran tool calls (tool-call-end ok:false whose
//     error says nothing ran);
//   - billed tokens per cell and per solved cell (timed-out cells' tokens recovered from the trace),
//     and "veto tokens": billed tokens of every model call after the run's first model-answer denial;
//   - code-execute calls by failure kind, read from the error text the kernel renders
//     ("Nothing was executed" / "did not run" = not-executed; "timed out after" = timed-out;
//     other failure = failed; ok = success). Older corpora have no failureKind field, so the
//     text rule is used for both arms;
//   - "computed value used": a successful code-execute call whose output carries a number
//     (a decimal, or an integer of 3+ digits) that a later file-write content or the final
//     answer contains. A heuristic: it can miss values the model reformats.
import { readFileSync, existsSync } from "node:fs"

interface Cell {
  readonly cellId: string; readonly tier: string; readonly taskId: string; readonly run: number; readonly solved: boolean
  readonly endStatus?: string | null; readonly billedTokens?: number | null; readonly tokens?: number; readonly traceFile?: string | null
}
type Ev = Record<string, unknown> & { kind: string; seq?: number }

const argv = process.argv.slice(2)
const opt = (n: string): string[] | null => { const i = argv.indexOf(`--${n}`); return i >= 0 ? (argv[i + 1] ?? "").split(",") : null }
const taskFilter = opt("tasks"), runFilter = opt("runs")?.map(Number) ?? null
const specs = argv.filter((a, i) => a.includes("=") && !argv[i - 1]?.startsWith("--"))

const load = (p: string): Cell[] => (JSON.parse(readFileSync(p, "utf8")) as { cells: Cell[] }).cells
const events = (f: string | null | undefined): Ev[] | null => {
  if (!f || !existsSync(f)) return null
  return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Ev)
}
const billedOf = (e: Ev): number => {
  const r = e["response"] as { tokensIn?: number; tokensOut?: number; cacheReadTokensIn?: number } | undefined
  if (!r) return 0
  return Math.max(0, (r.tokensIn ?? 0) - (r.cacheReadTokensIn ?? 0)) + (r.tokensOut ?? 0)
}
const NEVER_RAN = /Nothing was executed|did not run|ToolNotFound|not found on the tool surface/i
const kindOf = (e: Ev): "success" | "not-executed" | "timed-out" | "failed" => {
  if (e["ok"] !== false) return "success"
  const text = `${String(e["error"] ?? "")} ${typeof e["result"] === "string" ? e["result"] : JSON.stringify(e["result"] ?? "")}`
  if (NEVER_RAN.test(text)) return "not-executed"
  if (/timed out after/i.test(text)) return "timed-out"
  return "failed"
}
const numbersIn = (s: string): string[] => [...new Set((s.match(/-?\d+\.\d+|\b\d{3,}\b/g) ?? []))]

for (const spec of specs) {
  const [label, paths] = spec.split("=") as [string, string]
  let cells = paths.split(",").flatMap(load)
  if (taskFilter) cells = cells.filter((c) => taskFilter.includes(c.taskId))
  if (runFilter) cells = cells.filter((c) => runFilter.includes(c.run))
  console.log(`\n## ${label} (${cells.length} cells)`)
  for (const tier of [...new Set(cells.map((c) => c.tier))]) {
    const tc = cells.filter((c) => c.tier === tier)
    let billed = 0, solved = 0, falseFail = 0, falseSucc = 0, statusSucc = 0, traced = 0
    let denials = 0, denialRuns = 0, boundRuns = 0, neverRan = 0, neverRanRuns = 0, vetoTok = 0, vetoTokSolved = 0
    const ce: Record<string, number> = { success: 0, "not-executed": 0, failed: 0, "timed-out": 0 }
    let ceRuns = 0, computedUsed = 0, computedUsedSolved = 0
    const falseFailIds: string[] = []
    for (const c of tc) {
      const ev = events(c.traceFile)
      const traceBilled = ev ? ev.filter((e) => e.kind === "llm-exchange").reduce((a, e) => a + billedOf(e), 0) : 0
      billed += (c.billedTokens ?? c.tokens ?? 0) > 0 ? (c.billedTokens ?? c.tokens ?? 0) : traceBilled
      if (c.solved) solved++
      if (c.endStatus === "success") statusSucc++
      if (c.solved && c.endStatus !== "success") { falseFail++; falseFailIds.push(`${c.taskId}|${c.run}:${c.endStatus ?? "?"}`) }
      if (!c.solved && c.endStatus === "success") falseSucc++
      if (!ev) continue
      traced++
      const den = ev.filter((e) => e.kind === "guard-fired" && e["guard"] === "exit_gate" && e["outcome"] === "block" && (e["metadata"] as Record<string, unknown> | undefined)?.["proposedBy"] === "model")
      denials += den.length
      if (den.length) {
        denialRuns++
        const first = den[0]!.seq ?? 0
        const t = ev.filter((e) => e.kind === "llm-exchange" && (e.seq ?? 0) > first).reduce((a, e) => a + billedOf(e), 0)
        vetoTok += t
        if (c.solved) vetoTokSolved += t
      }
      if (ev.some((e) => e.kind === "guard-fired" && e["guard"] === "exit_gate_model_bound")) boundRuns++
      const ends = ev.filter((e) => e.kind === "tool-call-end")
      const nr = ends.filter((e) => kindOf(e) === "not-executed").length
      neverRan += nr
      if (nr) neverRanRuns++
      const codeEnds = ends.filter((e) => e["toolName"] === "code-execute")
      if (codeEnds.length) ceRuns++
      for (const e of codeEnds) ce[kindOf(e)]!++
      // computed value used: a number from a successful code-execute output in a later write or the final answer
      const final = String((ev.find((e) => e.kind === "run-completed")?.["output"]) ?? "")
      let used = false
      for (const e of codeEnds.filter((x) => kindOf(x) === "success")) {
        const nums = numbersIn(typeof e["result"] === "string" ? e["result"] : JSON.stringify(e["result"] ?? ""))
        const later = ends.filter((w) => w["toolName"] === "file-write" && (w.seq ?? 0) > (e.seq ?? 0))
          .map((w) => String((w["args"] as Record<string, unknown> | undefined)?.["content"] ?? "")).join("\n") + "\n" + final
        if (nums.some((n) => later.includes(n))) used = true
      }
      if (used) { computedUsed++; if (c.solved) computedUsedSolved++ }
    }
    const n = tc.length
    console.log(`### ${tier}: ${n} cells, traced ${traced}`)
    console.log(`  solved ${solved}/${n}; status success ${statusSucc}/${n}; false failure (graded solved, status not success) ${falseFail}; false success ${falseSucc}${falseFailIds.length ? ` [${falseFailIds.join(", ")}]` : ""}`)
    console.log(`  model-answer denials ${denials} in ${denialRuns} runs; exit_gate_model_bound runs ${boundRuns}; never-ran calls ${neverRan} in ${neverRanRuns} runs`)
    console.log(`  billed tokens: per cell ${Math.round(billed / n)}, per solved ${solved ? Math.round(billed / solved) : "-"}, total ${billed}; veto tokens (after first model-answer denial) ${vetoTok} (in graded-solved runs ${vetoTokSolved})`)
    console.log(`  code-execute: ${Object.values(ce).reduce((a, b) => a + b, 0)} calls in ${ceRuns} runs; success ${ce["success"]}, not-executed ${ce["not-executed"]}, failed ${ce["failed"]}, timed-out ${ce["timed-out"]}; runs where a computed value reached a write/answer ${computedUsed} (solved ${computedUsedSolved})`)
  }
}
