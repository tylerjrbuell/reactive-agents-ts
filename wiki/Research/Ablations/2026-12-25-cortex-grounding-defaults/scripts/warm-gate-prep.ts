import { readdirSync, readFileSync, writeFileSync } from "node:fs"
const M = "/home/tylerbuell/qa-r5b-bench-wt"
for (const f of readdirSync(`${M}/out/main`).filter((x) => x.startsWith("qwen3-4b"))) {
  const main = JSON.parse(readFileSync(`${M}/out/main/${f}`, "utf8")); const warm = JSON.parse(readFileSync(`${M}/out/warm/${f}`, "utf8"))
  const wb = warm.taskReports.filter((c: any) => c.variantId === "base").map((c: any) => ({ ...c, variantId: "base-warm" }))
  main.taskReports = [...main.taskReports, ...wb]
  writeFileSync(`${M}/out/warm-gate/chunks/${f}`, JSON.stringify(main))
}
