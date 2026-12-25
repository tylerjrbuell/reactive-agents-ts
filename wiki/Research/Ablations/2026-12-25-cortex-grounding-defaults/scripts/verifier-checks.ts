import { readdirSync, readFileSync } from "node:fs"
const dir = process.argv[2]!
const tally = new Map<string, number>()
let shown = 0
for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
  let arm = "?", task = ""
  for (const l of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
    if (!l) continue; let e: any; try { e = JSON.parse(l) } catch { continue }
    if (e.kind === "run-started") { const m = e.config?.mechanisms ?? {}; arm = (m.fabricationGuard === "block" ? "F" : "") + (m.grounding ? "G" : "") || "off"; task = String(e.task).includes("deploy.log") ? "dur" : "other" }
    if (e.kind === "verifier-verdict") {
      const checks: any[] = e.checks ?? e.verdict?.checks ?? []
      for (const c of checks) if (/fabricat|ground/i.test(c.name)) { const k = `${arm}|${task}|${c.name}|${c.severity}|passed=${c.passed}`; tally.set(k, (tally.get(k) ?? 0) + 1) }
      if (task === "dur" && arm === "F" && shown++ < 1) console.log(JSON.stringify(e).slice(0, 1500))
    }
  }
}
for (const [k, v] of [...tally].sort()) console.log(v, k)
