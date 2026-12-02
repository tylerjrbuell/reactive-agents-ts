// Rewrite absolute paths under the repo root to repo-relative in every text file
// of this report dir (results JSON embed trace/work paths). Run AFTER verdict.ts,
// which reads traceFile as written. Prints the files changed.
//
//   bun .../scripts/relativize.ts
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const DIR = resolve(dirname(new URL(import.meta.url).pathname), "..")
const ROOT = resolve(DIR, "../../../..") + "/"

const walk = (d: string): string[] => readdirSync(d).flatMap((n) => {
  const p = join(d, n)
  return statSync(p).isDirectory() ? walk(p) : [p]
})

for (const f of [...walk(DIR), `${DIR}.md`].filter((p) => existsSync(p))) {
  const text = readFileSync(f, "utf8")
  if (!text.includes(ROOT)) continue
  writeFileSync(f, text.split(ROOT).join(""))
  console.log(`relativized ${f.slice(ROOT.length)}`)
}
