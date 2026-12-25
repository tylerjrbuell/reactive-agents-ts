import { readFileSync } from "node:fs"
const r = JSON.parse(readFileSync(process.argv[2]!, "utf8"))
for (const c of r.taskReports ?? []) {
  const runs = c.runs ?? c.runScores ?? []
  for (const x of runs) {
    const acc = x.dimensions?.find((d: any) => d.dimension === "accuracy")
    console.log(c.taskId, c.modelVariantId ?? c.modelId, c.variantId, "run", x.runIndex, "acc", acc?.score, acc?.scoreState ?? "", "end", x.endStatus, x.status, "ms", x.durationMs, "tok", x.tokensUsed, "billed", x.billedTokens, "|", String(x.output).replace(/\s+/g, " ").slice(0, 110))
  }
}
