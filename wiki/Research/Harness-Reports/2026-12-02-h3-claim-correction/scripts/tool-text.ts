// Byte check of the tool text shipped on the wire across the mid-run re-pin
// (42c72210d -> 0c1ec0a8a, tools: file tools name configured additionalRoots).
// Hashes every distinct tool schema (name + full JSON) seen in llm-exchange
// toolSchemas, split by cell timestamp before/after a cutoff (epoch ms).
// Zero tokens.
//
//   bun .../scripts/tool-text.ts <results.json> <cutoffEpochMs>
import { readFileSync, existsSync } from "node:fs"
import { createHash } from "node:crypto"

const [resultsPath, cutoffArg] = process.argv.slice(2)
const cutoff = Number(cutoffArg)
const cells = (JSON.parse(readFileSync(resultsPath!, "utf8")) as { cells: { cellId: string; traceFile?: string | null }[] }).cells
const seen = { before: new Map<string, Set<string>>(), after: new Map<string, Set<string>>() }
let nBefore = 0, nAfter = 0
for (const c of cells) {
  if (!c.traceFile || !existsSync(c.traceFile)) continue
  const ev = readFileSync(c.traceFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
  const start = Number(ev[0]?.["timestamp"] ?? 0)
  const side = start < cutoff ? "before" : "after"
  side === "before" ? nBefore++ : nAfter++
  for (const e of ev.filter((x) => x["kind"] === "llm-exchange")) {
    // toolSchemas = { hash, tools: [{ name, wireChars, ... }], bodies: [{ name, schema... }] }
    const ts = e["toolSchemas"] as { bodies?: Record<string, unknown>[] } | undefined
    for (const s of ts?.bodies ?? []) {
      const name = String(s["name"] ?? "?")
      const h = createHash("sha256").update(JSON.stringify(s)).digest("hex").slice(0, 12)
      const m = seen[side]
      m.set(name, (m.get(name) ?? new Set()).add(h))
    }
  }
}
console.log(`cells before ${nBefore}, after ${nAfter}`)
for (const name of [...new Set([...seen.before.keys(), ...seen.after.keys()])].sort()) {
  const b = [...(seen.before.get(name) ?? [])].sort(), a = [...(seen.after.get(name) ?? [])].sort()
  const newAfter = a.filter((h) => !b.includes(h))
  console.log(`${name}: before ${b.join(",") || "-"} | after ${a.join(",") || "-"}${newAfter.length && b.length ? "  <-- NEW TEXT AFTER" : ""}`)
}
