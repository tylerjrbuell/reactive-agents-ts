import { readdirSync, readFileSync } from "node:fs"
import { v2 } from "./rescore.ts"
type R = { v1: number; v2: number; out: string; billed: number; end?: string }
const load = (dir: string, only?: string) => { const m = new Map<string, R>(); for (const f of readdirSync(dir).filter((x) => x.endsWith(".json") && f0(x))) for (const c of JSON.parse(readFileSync(`${dir}/${f}`, "utf8")).taskReports) { if (only && c.variantId !== only) continue; for (const x of c.runs) { const a = x.dimensions.find((d: any) => d.dimension === "accuracy").score as number; m.set(`${c.taskId}|${c.variantId}|${x.runIndex}`, { v1: a, v2: c.taskId.startsWith("tr-") ? v2(c.taskId, String(x.output)) : a, out: String(x.output).replace(/\.bench-run-seed\d+-/g, "SEED-"), billed: x.billedTokens ?? x.tokensUsed, end: x.endStatus }) } } return m }
const f0 = (x: string) => x.startsWith("qwen3-4b")
const main = load("/home/tylerbuell/qa-r5b-bench-wt/out/main"), warm = load("/home/tylerbuell/qa-r5b-bench-wt/out/warm")
const tasks = [...new Set([...warm.keys()].map((k) => k.split("|")[0]!))]
const sel = (m: Map<string, R>, arm: string, traps: boolean | null) => [...m].filter(([k]) => k.split("|")[1] === arm && (traps === null || k.startsWith("tr-") === traps)).map(([, v]) => v)
const same = (arm: string) => { let s = 0, n = 0; for (const [k, v] of warm) { if (k.split("|")[1] !== "base") continue; const o = main.get(k.replace("|base|", `|${arm}|`)); n++; if (o?.out === v.out) s++ } return `${s}/${n}` }
console.log("warm base output identical to main arm:", ["base","fab","action","ground","verify","all"].map((a) => `${a}=${same(a)}`).join(" "))
for (const [label, traps] of [["trap", true], ["no-harm", false], ["all 9 tasks", null]] as const) {
  const row = (m: Map<string, R>, arm: string) => { const r = sel(m, arm, traps); const k1 = r.reduce((s, x) => s + x.v1, 0), k2 = r.reduce((s, x) => s + x.v2, 0); return `v1=${k1.toFixed(1)}/${r.length} v2=${k2.toFixed(1)}/${r.length} billed/run=${Math.round(r.reduce((s, x) => s + x.billed, 0) / r.length)}` }
  console.log(`\n${label}:  base-cold(main) ${row(main, "base")}`)
  console.log(`${label}:  base-warm        ${row(warm, "base")}`)
  for (const a of ["ground", "fab", "verify", "action", "all"]) console.log(`${label}:  ${a.padEnd(6)} (main)    ${row(main, a)}`)
}
// paired-by-task lift of each arm vs base-warm (v1), SE across tasks
const perTask = (m: Map<string, R>, arm: string) => tasks.map((t) => { const r = [...m].filter(([k]) => k.startsWith(`${t}|${arm}|`)).map(([, v]) => v.v1); return r.reduce((a, b) => a + b, 0) / r.length })
const baseW = perTask(warm, "base")
for (const a of ["ground", "fab", "verify", "action", "all"]) { const d = perTask(main, a).map((x, i) => x - baseW[i]!); const mean = d.reduce((x, y) => x + y, 0) / d.length; const sd = Math.sqrt(d.reduce((s, x) => s + (x - mean) ** 2, 0) / (d.length - 1)); const bt = [...main].filter(([k]) => k.split("|")[1] === a).reduce((s, [, v]) => s + v.billed, 0), bb = [...warm].filter(([k]) => k.split("|")[1] === "base").reduce((s, [, v]) => s + v.billed, 0); console.log(`lift ${a} vs base-warm (qwen3-4b, 9 tasks): ${(mean * 100).toFixed(1)}pp SE ${(sd / Math.sqrt(d.length) * 100).toFixed(1)}pp billed ${(((bt / bb) - 1) * 100).toFixed(1)}%`) }
