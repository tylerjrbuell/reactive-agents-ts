// Zero-token: attribute every run in the S2 corpus and write one row per run
// (corpus, tier, task, run, runId, verdict, reason, evidence, activity, trace path).
// Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-02-root-cause-taxonomy/scripts/attr.ts \
//       wiki/Research/Harness-Reports/2026-12-02-root-cause-taxonomy/scripts/attr.json
// The other scripts in this folder read attr.json from their own folder.
import { attributeDirectories } from "../../../../../packages/diagnose/src/index.ts"
import { writeFileSync } from "node:fs"
import { relative, resolve } from "node:path"

const B = resolve("packages/benchmarks/benchmark-traces")
const corpora: Array<[string, string]> = [
  ["rh", `${B}/h3-release-head`],
  ["rh14", `${B}/h3-release-head-14b`],
  ["v020", `${B}/h3-v020-head`],
  ["aoa-off", `${B}/aoa-retry-seeded/off`],
  ["aoa-on", `${B}/aoa-retry-seeded/on`],
]
const rows: Array<Record<string, unknown>> = []
for (const [corpus, dir] of corpora) {
  for (const r of await attributeDirectories([dir])) {
    const [tier, , task, run] = r.path.slice(dir.length + 1).split("/")
    rows.push({
      corpus, tier, task, run, runId: r.attribution.runId, verdict: r.attribution.verdict, reason: r.attribution.reason,
      confidence: r.attribution.confidence, evidence: r.attribution.evidence, activity: r.activity,
      // repo-relative, so the row file carries no machine path; scripts run from the repo root
      path: relative(process.cwd(), r.path),
    })
  }
}
writeFileSync(process.argv[2] ?? "attr.json", JSON.stringify(rows, null, 1))
console.log(rows.length)
