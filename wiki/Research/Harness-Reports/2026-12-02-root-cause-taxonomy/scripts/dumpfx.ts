// Write the H3 CSV fixtures to a folder, named <taskId>__<file>, for profile.py and healspike.py.
// Run from the repo root: bun <this file> <out-dir>
import { H3_TASKS } from "../../../../../packages/benchmarks/src/h3/tasks.ts"
import { mkdirSync, writeFileSync } from "node:fs"

const out = process.argv[2] ?? "fx"
mkdirSync(out, { recursive: true })
for (const t of H3_TASKS) for (const f of t.fixtures ?? []) if (f.path.endsWith(".csv")) writeFileSync(`${out}/${t.id}__${f.path}`, f.content)
