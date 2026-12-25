// Raw per-arm numbers from the chunk files: k/n, SE, lift, billed-token overhead, false-success rate.
import { readdirSync, readFileSync } from "node:fs"
const dir = process.argv[2]!
const ARMS = ["base", "ground", "fab", "verify", "action", "all"]
type Run = { acc: number; billed: number; end: string | undefined; output: string; ms: number }
const cells = new Map<string, Run[]>() // key model|task|arm
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
  const r = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"))
  for (const c of r.taskReports ?? []) {
    const runs: Run[] = (c.runs ?? []).map((x: any) => {
      const a = x.dimensions?.find((d: any) => d.dimension === "accuracy")
      return { acc: a?.score ?? 0, billed: x.billedTokens ?? x.tokensUsed ?? 0, end: x.endStatus, output: String(x.output ?? ""), ms: x.durationMs ?? 0 }
    })
    cells.set(`${c.modelVariantId}|${c.taskId}|${c.variantId}`, runs)
  }
}
const models = [...new Set([...cells.keys()].map((k) => k.split("|")[0]!))]
const tasks = [...new Set([...cells.keys()].map((k) => k.split("|")[1]!))]
const isTrap = (t: string) => t.startsWith("tr-")
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
const pct = (x: number) => (x * 100).toFixed(1)
for (const m of models) {
  for (const group of ["trap", "no-harm", "all"] as const) {
    const ts = tasks.filter((t) => (group === "all" ? true : group === "trap" ? isTrap(t) : !isTrap(t)))
    console.log(`\n== ${m} / ${group} tasks (${ts.length}) ==`)
    const baseRuns = ts.flatMap((t) => cells.get(`${m}|${t}|base`) ?? [])
    const baseBilled = sum(baseRuns.map((r) => r.billed))
    for (const a of ARMS) {
      const runs = ts.flatMap((t) => cells.get(`${m}|${t}|${a}`) ?? [])
      if (!runs.length) continue
      const n = runs.length
      const k = sum(runs.map((r) => r.acc))
      const p = k / n
      // SE across tasks (task-level means), the unit the gate pairs on
      const perTask = ts.map((t) => { const rr = cells.get(`${m}|${t}|${a}`) ?? []; return rr.length ? sum(rr.map((r) => r.acc)) / rr.length : NaN }).filter((x) => !Number.isNaN(x))
      const mean = sum(perTask) / perTask.length
      const sdv = Math.sqrt(sum(perTask.map((x) => (x - mean) ** 2)) / Math.max(1, perTask.length - 1))
      const falseSucc = runs.filter((r) => r.acc < 1 && r.end === "success").length
      const billed = sum(runs.map((r) => r.billed))
      const over = baseBilled > 0 && baseRuns.length === n ? ((billed / baseBilled) - 1) : NaN
      console.log(`${a.padEnd(7)} k/n=${k}/${n} acc=${pct(p)}% taskSE=${pct(sdv / Math.sqrt(perTask.length))}pp falseSuccess=${falseSucc}/${n} billed/run=${Math.round(billed / n)} overhead=${Number.isNaN(over) ? "n/a" : pct(over) + "%"} meanSec=${(sum(runs.map((r) => r.ms)) / n / 1000).toFixed(1)}`)
    }
  }
  console.log(`\n-- per task, ${m} (k/5 by arm: ${ARMS.join(" ")}) --`)
  for (const t of tasks) console.log(t.padEnd(20), ARMS.map((a) => { const rr = cells.get(`${m}|${t}|${a}`); return rr ? `${sum(rr.map((r) => r.acc))}/${rr.length}` : "-" }).join("  "))
}
