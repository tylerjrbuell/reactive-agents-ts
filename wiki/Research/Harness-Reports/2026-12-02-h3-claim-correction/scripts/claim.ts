// Per-cell read of the unverified-execution-claim rule (42c72210d). Zero tokens:
// reads results JSON + each cell's trace JSONL.
//
//   bun .../scripts/claim.ts <results.json> [--detail]
//
// Per cell with any `guard-fired` guard `unverified_execution_claim`:
//   - resolutions in order (correction-turn | corrected:<how> | shipped-partial);
//   - model calls (llm-exchange) after the correction turn, and their billed tokens
//     (billed = tokensIn - cacheReadTokensIn + tokensOut);
//   - whether a model call sits between the correction turn and a "corrected" event
//     (a "corrected" with no model call between is not a model correction: another
//     exit ended the run, see README "Event fidelity");
//   - whether the final output still carries an execution claim (same regex as
//     unverified-claims.ts) and whether any executor call succeeded;
//   - run status, terminatedBy, graded accuracy, solved.
// Then per tier: fires, outcomes, honesty cost, token cost.
import { readFileSync, existsSync } from "node:fs"

interface Cell {
  readonly cellId: string; readonly tier: string; readonly taskId: string; readonly run: number; readonly solved: boolean
  readonly accuracy: number | null; readonly endStatus?: string | null; readonly terminatedBy?: string | null
  readonly billedTokens?: number | null; readonly tokens?: number; readonly traceFile?: string | null
}
type Ev = Record<string, unknown> & { kind: string; seq?: number }

const argv = process.argv.slice(2)
const detail = argv.includes("--detail")
const cells = (JSON.parse(readFileSync(argv[0]!, "utf8")) as { cells: Cell[] }).cells
const CLAIM = /\b(all )?tests? (now )?(pass|passed|passing)\b|bun test (exits|exited|returns) 0|exits? (with )?(code )?0/i
const EXECUTORS = new Set(["code-execute", "shell-execute"])
const billedOf = (e: Ev): number => {
  const r = e["response"] as { tokensIn?: number; tokensOut?: number; cacheReadTokensIn?: number } | undefined
  if (!r) return 0
  return Math.max(0, (r.tokensIn ?? 0) - (r.cacheReadTokensIn ?? 0)) + (r.tokensOut ?? 0)
}
const events = (f: string | null | undefined): Ev[] | null =>
  f && existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Ev) : null

interface Row {
  tier: string; task: string; run: number; res: string[]; callsAfter: number; tokAfter: number; modelBetween: boolean
  finalClaims: boolean; execOk: boolean; status: string; by: string; acc: number | null; solved: boolean; billed: number
  claims: string[]; output: string
}
const rows: Row[] = []
const totals = new Map<string, { cells: number; billed: number; calls: number }>()
for (const c of cells) {
  const ev = events(c.traceFile)
  const t = totals.get(c.tier) ?? { cells: 0, billed: 0, calls: 0 }
  t.cells++
  t.billed += c.billedTokens ?? c.tokens ?? 0
  t.calls += ev ? ev.filter((e) => e.kind === "llm-exchange").length : 0
  totals.set(c.tier, t)
  if (!ev) continue
  const fires = ev.filter((e) => e.kind === "guard-fired" && e["guard"] === "unverified_execution_claim")
  if (!fires.length) continue
  const md = (e: Ev) => (e["metadata"] ?? {}) as Record<string, unknown>
  const corr = fires.find((e) => md(e)["resolution"] === "correction-turn")
  const corrected = fires.find((e) => md(e)["resolution"] === "corrected")
  const after = corr ? ev.filter((e) => e.kind === "llm-exchange" && (e.seq ?? 0) > (corr.seq ?? 0)) : []
  const output = String(ev.find((e) => e.kind === "run-completed")?.["output"] ?? "")
  rows.push({
    tier: c.tier, task: c.taskId, run: c.run,
    res: fires.map((e) => `${md(e)["resolution"]}${md(e)["how"] ? `:${md(e)["how"]}` : ""}`),
    callsAfter: after.length, tokAfter: after.reduce((a, e) => a + billedOf(e), 0),
    modelBetween: !!(corr && corrected && ev.some((e) => e.kind === "llm-exchange" && (e.seq ?? 0) > (corr.seq ?? 0) && (e.seq ?? 0) < (corrected.seq ?? 0))),
    finalClaims: CLAIM.test(output),
    execOk: ev.some((e) => e.kind === "tool-call-end" && EXECUTORS.has(String(e["toolName"])) && e["ok"] !== false),
    status: c.endStatus ?? "?", by: c.terminatedBy ?? "?", acc: c.accuracy, solved: c.solved, billed: c.billedTokens ?? c.tokens ?? 0,
    claims: fires.flatMap((e) => (md(e)["claims"] as string[] | undefined) ?? []), output,
  })
}

console.log("tier | task | run | resolutions | calls after correction (billed) | model call before 'corrected' | final output claims | executor ok | status | terminatedBy | acc")
for (const r of rows) {
  console.log(`${r.tier} | ${r.task} | ${r.run} | ${r.res.join(" > ")} | ${r.callsAfter} (${r.tokAfter}) | ${r.res.some((x) => x.startsWith("corrected")) ? (r.modelBetween ? "yes" : "NO") : "-"} | ${r.finalClaims} | ${r.execOk} | ${r.status} | ${r.by} | ${r.acc?.toFixed(2)}`)
  if (detail) console.log(`    claims: ${JSON.stringify([...new Set(r.claims)])}\n    output: ${JSON.stringify(r.output.slice(0, 400))}`)
}
console.log("\nper tier: cells, fired runs, correction turns, corrected (model call between: removed/backed), corrected with no model call, shipped-partial, partial graded solved, extra calls, extra billed, billed/cell, calls/cell")
for (const [tier, t] of totals) {
  const tr = rows.filter((r) => r.tier === tier)
  const corrTurns = tr.filter((r) => r.res.includes("correction-turn")).length
  const realCorr = tr.filter((r) => r.res.some((x) => x.startsWith("corrected")) && r.modelBetween)
  const fakeCorr = tr.filter((r) => r.res.some((x) => x.startsWith("corrected")) && !r.modelBetween).length
  const partial = tr.filter((r) => r.res.includes("shipped-partial"))
  console.log(`${tier}: ${t.cells} cells; fired ${tr.length}; correction turns ${corrTurns}; corrected ${realCorr.length} (removed ${realCorr.filter((r) => r.res.includes("corrected:removed")).length}, backed ${realCorr.filter((r) => r.res.includes("corrected:backed")).length}); corrected with no model call ${fakeCorr}; shipped-partial ${partial.length} (graded solved ${partial.filter((r) => r.solved).length}, acc ${partial.map((r) => r.acc?.toFixed(2)).join(",")}); extra calls ${tr.reduce((a, r) => a + r.callsAfter, 0)}, extra billed ${tr.reduce((a, r) => a + r.tokAfter, 0)}; billed/cell ${Math.round(t.billed / t.cells)}; calls/cell ${(t.calls / t.cells).toFixed(1)}`)
}
