// ON-control fidelity per corpus and tier (guard fork ablation, 2026-12-02).
// Reads ../pairs.json (written by analyze.ts). Classes:
//   reproduced      same outcome, faithful prefix, every request equal to the original
//   suffix-drift    faithful prefix, outcome equal, a live request differed (lenient keep)
//   outcome-drift   faithful prefix, outcome differed (seeded live decode did not reproduce)
//   prefix-diverged the rebuilt prefix sent a request the recording never sent (code changed since)
import { readFileSync } from "node:fs"

const DIR = new URL("../", import.meta.url).pathname
type Arm = { solved: boolean; accuracy: number | null; billedTokens: number | null; firstDivergence: number | null; prefixDivergedAt: number | null }
type Pair = { corpus: string; mech: string; cellId: string; forkAt: number; strict: boolean; lenient: boolean; verdict: string; on: Arm; off: Arm; original: { solved: boolean; accuracy: number | null } }
const pairs = (JSON.parse(readFileSync(`${DIR}pairs.json`, "utf8")) as { pairs: Pair[] }).pairs

const cls = (p: Pair): string =>
  p.on.prefixDivergedAt !== null ? "prefix-diverged" : p.strict ? "reproduced" : p.lenient ? "suffix-drift" : "outcome-drift"
const table = new Map<string, Map<string, number>>()
for (const p of pairs) {
  const k = `${p.corpus} ${p.cellId.split("|")[0]}`
  const m = table.get(k) ?? new Map<string, number>()
  m.set(cls(p), (m.get(cls(p)) ?? 0) + 1)
  table.set(k, m)
}
const C = ["reproduced", "suffix-drift", "outcome-drift", "prefix-diverged"]
console.log(`| corpus tier | pairs | ${C.join(" | ")} |`)
console.log(`|---|---|${C.map(() => "---").join("|")}|`)
const tot = new Map<string, number>()
for (const [k, m] of [...table].sort()) {
  const n = [...m.values()].reduce((a, b) => a + b, 0)
  for (const c of C) tot.set(c, (tot.get(c) ?? 0) + (m.get(c) ?? 0))
  console.log(`| ${k} | ${n} | ${C.map((c) => m.get(c) ?? 0).join(" | ")} |`)
}
console.log(`| all | ${pairs.length} | ${C.map((c) => tot.get(c) ?? 0).join(" | ")} |`)

console.log("\nStrict pairs, token delta OFF - ON:")
for (const p of pairs.filter((x) => x.strict))
  console.log(`${p.mech.padEnd(24)} ${p.corpus.padEnd(15)} ${p.cellId.padEnd(27)} ${p.verdict.padEnd(8)} ${(p.off.billedTokens ?? 0) - (p.on.billedTokens ?? 0)}`)
