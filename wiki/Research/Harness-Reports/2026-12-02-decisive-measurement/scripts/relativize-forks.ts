// Rewrite the trace paths of fork records written before fork-replay.ts stored
// them repo-relative (a home directory is personal data). Idempotent.
//
//   bun run <this> <forks.json> [...]
import { readFileSync, writeFileSync } from "node:fs"
import { resultsRootOf, toStoredPath } from "../../../../../packages/benchmarks/src/h3/results-paths.js"

interface Fork { originalTrace: string; fork: { traceFile: string | null } }
for (const file of process.argv.slice(2)) {
  const root = resultsRootOf(file)
  const doc = JSON.parse(readFileSync(file, "utf8")) as { forks: Fork[] }
  const forks = doc.forks.map((f) => ({
    ...f,
    originalTrace: toStoredPath(f.originalTrace, root),
    fork: { ...f.fork, traceFile: f.fork.traceFile === null ? null : toStoredPath(f.fork.traceFile, root) },
  }))
  writeFileSync(file, JSON.stringify({ ...doc, forks }, null, 2))
  console.log(`${file}: ${forks.length} records`)
}
