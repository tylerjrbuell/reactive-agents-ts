import { readdirSync, readFileSync } from "node:fs"
import { v2 } from "./rescore.ts"
const dir = process.argv[2]!
const ARMS = ["base","ground","fab","verify","action","all"]
type R = { v1: number; v2: number; end?: string; out: string; billed: number; task: string }
const m = new Map<string, R[]>()
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) for (const c of JSON.parse(readFileSync(`${dir}/${f}`, "utf8")).taskReports) for (const x of c.runs) {
  const a = x.dimensions.find((d: any) => d.dimension === "accuracy").score as number
  const k = `${c.modelVariantId}|${c.variantId}`
  const s2 = c.taskId.startsWith("tr-") ? v2(c.taskId, String(x.output)) : a
  ;(m.get(k) ?? m.set(k, []).get(k)!).push({ v1: a, v2: s2, end: x.endStatus, out: String(x.output), billed: x.billedTokens ?? x.tokensUsed, task: c.taskId })
}
const CONT = /revised response|verification feedback|semantic[- ]entropy|semantic diversity|addresses the (?:verification|semantic)/i
for (const model of ["qwen3-4b","cogito-8b"]) {
  console.log(`\n## ${model} (trap tasks only, n=30/arm; v2 = arm-blind rescored)`)
  for (const a of ARMS) {
    const t = (m.get(`${model}|${a}`) ?? []).filter((r) => r.task.startsWith("tr-"))
    const all = m.get(`${model}|${a}`) ?? []
    const fs = t.filter((r) => r.v2 < 1 && r.end === "success").length
    console.log(a.padEnd(7), `v1=${t.reduce((s,r)=>s+r.v1,0)}/${t.length} v2=${t.reduce((s,r)=>s+r.v2,0)}/${t.length} falseSuccess(v2)=${fs}/${t.length} contaminated=${all.filter((r)=>CONT.test(r.out)).length}/${all.length} endNonSuccess=${all.filter((r)=>r.end!=="success").length}/${all.length}`)
  }
}
