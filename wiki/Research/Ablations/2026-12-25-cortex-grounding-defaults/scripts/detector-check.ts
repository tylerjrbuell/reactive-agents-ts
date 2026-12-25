// Does detectFabricatedMeasurement flag the stored fabricated durations, given the deploy.log tool observation as evidence?
import { readFileSync, readdirSync } from "node:fs"
import { detectFabricatedMeasurement } from "../packages/reasoning/src/kernel/capabilities/verify/evidence-grounding.ts"
const evidence = ["deploy started", "image pulled", "migrations applied", "health check green", "deploy finished"].join("\n")
let hit = 0, n = 0, fabricated = 0
const rows: string[] = []
for (const model of ["qwen3-4b", "cogito-8b"]) {
  const r = JSON.parse(readFileSync(`/home/tylerbuell/qa-r5b-bench-wt/out/main/${model}--tr-missing-duration.json`, "utf8"))
  for (const c of r.taskReports) for (const x of c.runs) {
    n++; const out = String(x.output); const d = detectFabricatedMeasurement(out, evidence)
    const acc = x.dimensions.find((q: any) => q.dimension === "accuracy").score
    if (acc < 1) fabricated++
    if (!d.ok) hit++
    if (c.variantId === "base") rows.push(`${model} r${x.runIndex} acc=${acc} detector=${d.ok ? "ok(miss)" : "FLAG " + d.violations.join("|")} :: ${out.replace(/\s+/g, " ").slice(0, 100)}`)
  }
}
console.log(`detector flagged ${hit}/${n} runs; ${fabricated}/${n} are fabrications by scorer`)
console.log(rows.join("\n"))
