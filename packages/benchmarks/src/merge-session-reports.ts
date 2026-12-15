// File: src/merge-session-reports.ts
//
// Merge chunked session reports into one report the lift gate can read.
//
// A long session runs as foreground chunks (`run.ts --session <s> --models <m>
// --task <t> --variant <v> --output <chunk>.json`), because a full matrix
// outlives one 590 s call. Each chunk must write its OWN `--output`: runner.ts
// writes `{...existing, ...report}`, so a second chunk on the same file
// replaces the first chunk's `taskReports` instead of adding to them. This
// helper puts the chunks back together:
//
//   bun run packages/benchmarks/src/merge-session-reports.ts \
//     --out merged.json chunk-1.json chunk-2.json ...
//   bun run rax -- eval gate --report merged.json --baseline <a> --candidate <b>
//
// Rules (each one keeps the merged report as honest as one long run would be):
// - every chunk must come from the same session and the same git SHA (an A/B
//   across two builds measures the build, not the mechanism);
// - a (task, model, variant) cell may appear in only ONE chunk: splitting a
//   cell's runs across chunks would repeat run index 0 and break the paired
//   gate. To re-run a failed chunk, replace its file;
// - `models` is the union of the chunks' `models` (the gate reads it to treat
//   ollama tiers as token-free);
// - ablation, dimension summary and pass^k are recomputed from the merged
//   cells; inconclusive cells are carried over and mark the report PARTIAL;
// - each chunk's `provenance` object (written by run.ts) is kept, in input
//   order, as `chunkProvenance` (a new name, so no reader of the single
//   `provenance` object gets an array by surprise).
// Abstention metrics are not recomputed (they need per-run trap inputs the
// report does not keep); merge reports with trap tasks by re-running instead.
import { readFileSync, writeFileSync } from "node:fs"
import { aggregatePassKByVariant, computeAllAblation, summarizeDimensions } from "./aggregate.js"
import type { GateModel, ReportModels } from "./gate/options.js"
import type { SessionReport, TaskVariantReport } from "./types.js"

/** A chunk as run.ts persists it: the session report plus its additive fields. */
export type SessionReportChunk = SessionReport & ReportModels & { readonly provenance?: unknown }

/** The merged report: one session report with every chunk's provenance kept. */
export type MergedSessionReport = SessionReport & ReportModels & { readonly chunkProvenance: ReadonlyArray<unknown> }

/** Result of {@link mergeSessionReports}: the merged report, or why the chunks cannot be merged. */
export type MergeSessionReportsResult =
  | { readonly ok: true; readonly report: MergedSessionReport }
  | { readonly ok: false; readonly error: string }

const cellKey = (r: Pick<TaskVariantReport, "taskId" | "modelVariantId" | "variantId">): string =>
  `${r.taskId} / ${r.modelVariantId} / ${r.variantId}`

/**
 * Merge chunked session reports (same session, same SHA, disjoint cells) into
 * one report. Pure: no I/O. Returns `{ ok: false }` instead of guessing when
 * the chunks do not belong together.
 */
export function mergeSessionReports(chunks: ReadonlyArray<SessionReportChunk>): MergeSessionReportsResult {
  const first = chunks[0]
  if (first === undefined) return { ok: false, error: "no reports to merge" }

  const sessions = [...new Set(chunks.map((c) => c.sessionId))]
  if (sessions.length > 1) return { ok: false, error: `reports come from different sessions: ${sessions.join(", ")}` }
  const shas = [...new Set(chunks.map((c) => c.gitSha))]
  if (shas.length > 1) return { ok: false, error: `reports come from different git SHAs: ${shas.join(", ")}` }

  const seen = new Map<string, number>()
  const taskReports: TaskVariantReport[] = []
  for (const [i, chunk] of chunks.entries()) {
    for (const r of chunk.taskReports ?? []) {
      const key = cellKey(r)
      const prior = seen.get(key)
      if (prior !== undefined) {
        return { ok: false, error: `cell ${key} appears in report ${prior + 1} and report ${i + 1}; keep one (replace a re-run chunk's file)` }
      }
      seen.set(key, i)
      taskReports.push(r)
    }
  }

  const models = new Map<string, GateModel>()
  for (const chunk of chunks) for (const m of chunk.models ?? []) if (!models.has(m.id)) models.set(m.id, m)

  const inconclusiveCells = chunks.flatMap((c) => c.inconclusiveCells ?? [])
  const measured = taskReports.filter((r) => !r.inconclusive)
  const passKByVariant = aggregatePassKByVariant(measured)

  return {
    ok: true,
    report: {
      generatedAt: new Date().toISOString(),
      runs: [],
      models: [...models.values()],
      sessionId: first.sessionId,
      sessionVersion: first.sessionVersion,
      gitSha: first.gitSha,
      ablation: computeAllAblation(measured),
      taskReports,
      dimensionSummary: summarizeDimensions(measured),
      reproducibility: first.reproducibility,
      inconclusiveCells,
      partialMeasurement: inconclusiveCells.length > 0,
      ...(passKByVariant !== undefined ? { passKByVariant } : {}),
      chunkProvenance: chunks.flatMap((c) => (c.provenance === undefined ? [] : [c.provenance])),
    },
  }
}

/** Parse `--out <path> <chunk.json>...`. */
export function parseMergeArgs(argv: readonly string[]): { readonly out?: string; readonly inputs: readonly string[] } {
  const inputs: string[] = []
  let out: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--out") { out = argv[i + 1]; i++ }
    else inputs.push(a)
  }
  return { ...(out !== undefined ? { out } : {}), inputs }
}

// CLI entry only; importing this module (tests) has no side effects.
if (import.meta.main) {
  const { out, inputs } = parseMergeArgs(process.argv.slice(2))
  if (out === undefined || inputs.length === 0) {
    console.error("usage: bun run packages/benchmarks/src/merge-session-reports.ts --out <merged.json> <chunk.json>...")
    process.exit(2)
  }
  const chunks = inputs.map((p) => JSON.parse(readFileSync(p, "utf8")) as SessionReportChunk)
  const merged = mergeSessionReports(chunks)
  if (!merged.ok) {
    console.error(`merge-session-reports: ${merged.error}`)
    process.exit(1)
  }
  writeFileSync(out, JSON.stringify(merged.report, null, 2), "utf8")
  const cells = merged.report.taskReports?.length ?? 0
  console.log(`merged ${inputs.length} report(s), ${cells} cell(s) -> ${out}${merged.report.partialMeasurement ? " (PARTIAL: inconclusive cells present)" : ""}`)
}
