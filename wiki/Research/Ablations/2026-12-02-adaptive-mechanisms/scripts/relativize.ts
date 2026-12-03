// Rewrite absolute paths under the repo root to repo-relative in every text file of
// this ablation dir (results JSON embed trace and work paths). act.ts, pairs.ts and
// diverge.ts resolve relative trace paths against the repo root, so they still run
// afterwards. Prints the files changed. Copied from the 2026-12-02 h3-v020-head report.
//   bun scripts/relativize.ts
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const DIR = resolve(dirname(new URL(import.meta.url).pathname), "..")
const ROOT = resolve(DIR, "../../../..") + "/"

const walk = (d: string): string[] => readdirSync(d).flatMap((n) => {
  const p = join(d, n)
  return statSync(p).isDirectory() ? walk(p) : [p]
})

for (const f of walk(DIR)) {
  const text = readFileSync(f, "utf8")
  if (!text.includes(ROOT)) continue
  writeFileSync(f, text.split(ROOT).join(""))
  console.log(`relativized ${f.slice(ROOT.length)}`)
}
