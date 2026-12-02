// Histogram of activity keys (runs with key) per tier across the fork corpora.
import { readFileSync, existsSync } from "node:fs"
import { loadTrace, eventActivityKeys } from "../../../../../packages/trace/src/index.ts"
const ROOT = new URL("../../../../../", import.meta.url).pathname
const files = process.argv.slice(2)
const hist = new Map<string, Map<string, number>>()
for (const f of files) {
  const d = JSON.parse(readFileSync(f, "utf8")) as { cells: { tier: string; traceFile?: string }[] }
  for (const c of d.cells) {
    if (!c.traceFile || !existsSync(ROOT + c.traceFile)) continue
    const t = await loadTrace(ROOT + c.traceFile)
    const keys = new Set<string>()
    for (const e of t.events) for (const k of eventActivityKeys(e)) keys.add(k)
    for (const k of keys) {
      const m = hist.get(k) ?? new Map(); m.set(c.tier, (m.get(c.tier) ?? 0) + 1); hist.set(k, m)
    }
  }
}
for (const [k, m] of [...hist].sort()) console.log(k.padEnd(70), [...m].map(([t, n]) => `${t}=${n}`).join(" "))
