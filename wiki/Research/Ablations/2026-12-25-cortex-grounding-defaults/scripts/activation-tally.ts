import { readdirSync, readFileSync } from "node:fs"
const root = "/home/tylerbuell/qa-r5b-bench-wt/benchmark-traces/qa-grounding"
for (const model of ["qwen3-4b", "cogito-8b"]) {
  const byArm = new Map<string, { runs: number; ev: Map<string, number> }>()
  const dir = `${root}/${model}`
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    let arm = "?"; const seen = new Set<string>()
    for (const l of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
      if (!l) continue; let e: any; try { e = JSON.parse(l) } catch { continue }
      if (e.kind === "run-started") { const m = e.config?.mechanisms ?? {}; arm = [m.grounding ? "G" : "", m.fabricationGuard === "block" ? "F" : "", m.verification ? "V" : "", m.actionGrounding ? "A" : ""].join("") || "base" }
      if (e.kind === "guard-fired") seen.add(`${e.guard}:${e.outcome}`)
      if (e.kind === "verifier-verdict") seen.add(`verifier-verdict:${e.verdict ?? e.status ?? e.action ?? ""}`)
      if (e.kind === "harness-signal" || e.kind === "claim") seen.add(e.kind)
    }
    const a = byArm.get(arm) ?? { runs: 0, ev: new Map() }; a.runs++; for (const k of seen) a.ev.set(k, (a.ev.get(k) ?? 0) + 1); byArm.set(arm, a)
  }
  console.log(`\n## ${model}`)
  const base = byArm.get("base")!
  for (const [arm, a] of byArm) {
    const interesting = [...a.ev].filter(([k, v]) => /action_grounding|ground|fabric|block|override|retry|reject|verifier|claim|harness-signal|nudge/.test(k) || (base.ev.get(k) ?? 0) !== v)
    console.log(arm.padEnd(5), `runs=${a.runs}`, interesting.map(([k, v]) => `${k}=${v}`).join(" "))
  }
}
