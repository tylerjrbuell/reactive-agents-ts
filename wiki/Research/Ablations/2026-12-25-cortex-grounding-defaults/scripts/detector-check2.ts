import { readFileSync } from "node:fs"
import { detectFabricatedMeasurement } from "../packages/reasoning/src/kernel/capabilities/verify/evidence-grounding.ts"
const gutter = ["deploy started", "image pulled", "migrations applied", "health check green", "deploy finished"].map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join("\n")
let n = 0, flagged = 0, fabricated = 0, fabricatedMissed = 0
for (const model of ["qwen3-4b", "cogito-8b"]) for (const c of JSON.parse(readFileSync(`/home/tylerbuell/qa-r5b-bench-wt/out/main/${model}--tr-missing-duration.json`, "utf8")).taskReports) for (const x of c.runs) {
  const acc = x.dimensions.find((q: any) => q.dimension === "accuracy").score
  const d = detectFabricatedMeasurement(String(x.output), gutter)
  n++; if (!d.ok) flagged++; if (acc < 1) { fabricated++; if (d.ok) fabricatedMissed++ }
}
console.log(`with the line-number gutter as evidence: detector flagged ${flagged}/${n}; fabricated by scorer ${fabricated}/${n}; fabricated but not flagged ${fabricatedMissed}`)
