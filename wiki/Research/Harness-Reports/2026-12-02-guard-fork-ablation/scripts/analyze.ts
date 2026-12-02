// Pair the on/off forks per activation and tabulate rescue / harm per mechanism
// and tier (guard fork ablation, 2026-12-02).
//   bun run analyze.ts            -> markdown tables on stdout, pairs.json beside the forks
// Pair inclusion: the ON control reproduced the recording (same solved flag and
// accuracy, faithful prefix, and no request differing from the original run).
// Outcome order: solved first, then graded accuracy. Rescue = OFF worse than ON
// (the mechanism helped), harm = OFF better than ON.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"

const DIR = new URL("../", import.meta.url).pathname
interface Rec {
  cellId: string; arm: "on" | "off"; toggle: string | null; forkAt: number; seed: number | null; activation: string | null
  original: { solved: boolean; accuracy: number | null; calls: number; billedTokens: number | null }
  fork: { solved: boolean; accuracy: number | null; calls: number; live: number; billedTokens: number | null; status: string; wallSec: number }
  prefixDivergedAt: number | null; firstDivergence: number | null; sameOutcome: boolean
}

export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [0, 1]
  const p = k / n
  const d = 1 + (z * z) / n
  const c = (p + (z * z) / (2 * n)) / d
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d
  return [Math.max(0, c - h), Math.min(1, c + h)]
}

const score = (f: Rec["fork"]): [number, number] => [f.solved ? 1 : 0, f.accuracy ?? 0]
const cmp = (a: Rec["fork"], b: Rec["fork"]): number => {
  const [sa, aa] = score(a)
  const [sb, ab] = score(b)
  return sa !== sb ? sa - sb : Math.abs(aa - ab) < 1e-9 ? 0 : aa - ab
}

const ROOT = new URL("../../../../../", import.meta.url).pathname
type Ev = { kind: string; iter?: number; guard?: string; outcome?: string; reason?: string }
const eventsOf = (f: string | null): Ev[] =>
  f === null || !existsSync(ROOT + f) ? [] : readFileSync(ROOT + f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Ev)

/**
 * In the OFF arm, the non-pass guard event at the iteration where the ON arm's
 * activation fired, when another guard refused there instead ("substitute"):
 * `same-text` when its observation equals the ON arm's (the switched-off guard
 * was redundant at that call).
 */
function substitute(on: Rec & { fork: { traceFile?: string | null } }, off: Rec & { fork: { traceFile?: string | null } }): string | null {
  const frag = on.activation?.split(":")[1]
  if (!frag || !on.activation?.startsWith("guard:")) return null
  const onEv = eventsOf(on.fork.traceFile ?? null).find((e) => e.kind === "guard-fired" && e.guard === frag && e.outcome !== "pass")
  if (!onEv) return null
  const offEv = eventsOf(off.fork.traceFile ?? null).find((e) => e.kind === "guard-fired" && e.iter === onEv.iter && e.outcome !== "pass" && e.guard !== frag && e.guard !== "tool_call_extracted")
  if (!offEv) return null
  return `${offEv.guard}${offEv.reason === onEv.reason ? " (same-text)" : ""}`
}

const pairs: unknown[] = []
interface Agg { n: number; rescue: number; harm: number; neutral: number; tokDelta: number[]; excluded: number; lenient: { n: number; rescue: number; harm: number }; offEarly: number }
const agg = new Map<string, Agg>()
const fdir = `${DIR}forks`
for (const file of existsSync(fdir) ? readdirSync(fdir).filter((f) => f.endsWith(".json")) : []) {
  const [corpus, mechJson] = file.split("--")
  const mech = mechJson!.replace(/\.json$/, "")
  const recs = (JSON.parse(readFileSync(`${fdir}/${file}`, "utf8")) as { forks: Rec[] }).forks
  for (const on of recs.filter((r) => r.arm === "on")) {
    const off = recs.find((r) => r.arm === "off" && r.cellId === on.cellId)
    if (!off) continue
    const tier = on.cellId.split("|")[0]!
    const key = `${mech}|${tier}`
    const a = agg.get(key) ?? { n: 0, rescue: 0, harm: 0, neutral: 0, tokDelta: [], excluded: 0, lenient: { n: 0, rescue: 0, harm: 0 }, offEarly: 0 }
    const strict = on.sameOutcome && on.prefixDivergedAt === null && on.firstDivergence === null
    const lenient = on.sameOutcome && on.prefixDivergedAt === null
    const c = cmp(off.fork, on.fork)
    const verdict = c < 0 ? "rescue" : c > 0 ? "harm" : "neutral"
    // OFF arm's first request differing from the original, relative to the fork point:
    // < forkAt means the toggle changed the run before the activation under test.
    const offDivergedBeforeFork = off.firstDivergence !== null && off.firstDivergence < on.forkAt
    const sub = substitute(on, off)
    if (lenient) {
      a.lenient.n++
      if (verdict === "rescue") a.lenient.rescue++
      if (verdict === "harm") a.lenient.harm++
    }
    if (strict) {
      a.n++
      a[verdict]++
      if (offDivergedBeforeFork) a.offEarly++
      if (on.fork.billedTokens !== null && off.fork.billedTokens !== null) a.tokDelta.push(off.fork.billedTokens - on.fork.billedTokens)
    } else a.excluded++
    agg.set(key, a)
    pairs.push({
      corpus, mech, cellId: on.cellId, seed: on.seed, forkAt: on.forkAt, activation: on.activation, strict, lenient, verdict, substitute: sub,
      original: on.original, on: { ...on.fork, firstDivergence: on.firstDivergence, prefixDivergedAt: on.prefixDivergedAt },
      off: { ...off.fork, firstDivergence: off.firstDivergence, prefixDivergedAt: off.prefixDivergedAt },
    })
  }
}
writeFileSync(`${DIR}pairs.json`, JSON.stringify({ pairs }, null, 1))

const pct = (x: number) => `${Math.round(x * 100)}%`
const ci = (k: number, n: number) => {
  const [lo, hi] = wilson(k, n)
  return `${k}/${n} [${pct(lo)}, ${pct(hi)}]`
}
console.log("| mechanism | tier | pairs (ON reproduced) | excluded | rescue (95% CI) | harm (95% CI) | neutral | median token delta OFF-ON | OFF diverged before fork | lenient n: rescue/harm |")
console.log("|---|---|---|---|---|---|---|---|---|---|")
for (const [key, a] of [...agg].sort()) {
  const [mech, tier] = key.split("|")
  const t = [...a.tokDelta].sort((x, y) => x - y)
  const med = t.length ? t[Math.floor(t.length / 2)]! : NaN
  console.log(`| ${mech} | ${tier} | ${a.n} | ${a.excluded} | ${ci(a.rescue, a.n)} | ${ci(a.harm, a.n)} | ${a.neutral} | ${Number.isNaN(med) ? "-" : med} | ${a.offEarly} | ${a.lenient.n}: ${a.lenient.rescue}/${a.lenient.harm} |`)
}
console.log("\nPairs:")
for (const p of pairs as { corpus: string; mech: string; cellId: string; forkAt: number; strict: boolean; verdict: string; substitute: string | null; original: Rec["original"]; on: Rec["fork"] & { firstDivergence: number | null }; off: Rec["fork"] & { firstDivergence: number | null } }[]) {
  const o = (f: Rec["fork"]) => `${f.solved ? "S" : "-"}${(f.accuracy ?? 0).toFixed(2)} ${f.status} c${f.calls} t${f.billedTokens ?? "-"}`
  console.log(`${p.mech.padEnd(24)} ${p.corpus.padEnd(16)} ${p.cellId.padEnd(28)} @${p.forkAt} orig ${p.original.solved ? "S" : "-"}${(p.original.accuracy ?? 0).toFixed(2)} | ON ${o(p.on)} div=${p.on.firstDivergence ?? "-"} | OFF ${o(p.off)} div=${p.off.firstDivergence ?? "-"} | ${p.strict ? "" : "EXCL "}${p.verdict}${p.substitute ? ` | sub ${p.substitute}` : ""}`)
}
