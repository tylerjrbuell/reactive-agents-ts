// Cohort loading shared by `cause --all` and `attribute --all`: every trace
// file under a set of directories, plus the trace lines the loader skipped.
// A run whose run-completed line failed its schema still loads (it reads as an
// incomplete trace), so the cohort report must say lines were skipped.

import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, basename } from "node:path";
import { classifyProvenance, loadTrace, sumSkippedLines, type SkippedLineTotals, type Trace, type TraceSkipCounts } from "@reactive-agents/trace";

/** Recursively list `.jsonl` trace files under `dir`, skipping the shared `llm-direct.jsonl` sink. */
export async function listTraceFilesRecursive(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { recursive: true });
  return entries
    .filter((e) => e.endsWith(".jsonl") && basename(e) !== "llm-direct.jsonl")
    .map((e) => join(dir, e))
    .sort();
}

/** One trace file in a cohort that holds at least one run event. */
export interface CohortFile {
  readonly path: string;
  readonly trace: Trace;
}

/** The trace files of a cohort and the lines the loader skipped across them. */
export interface Cohort {
  /** Files with a `run-started` or a terminal run event; stray sinks are left out. */
  readonly files: readonly CohortFile[];
  /** Skipped lines over every file loaded, including files left out for holding no run event. */
  readonly skipped: SkippedLineTotals;
}

/**
 * Load every trace file under `dirs`.
 *
 * @param opts.real Leave out synthetic (`test` provider/model) traces before loading.
 */
export async function loadCohort(dirs: readonly string[], opts: { readonly real?: boolean } = {}): Promise<Cohort> {
  const files: CohortFile[] = [];
  const skips: Trace["skipped"][] = [];
  for (const dir of dirs) {
    for (const path of await listTraceFilesRecursive(dir)) {
      if (opts.real) {
        const first = (await readFile(path, "utf8")).split("\n", 1)[0] ?? "";
        if (classifyProvenance(first) === "synthetic") continue;
      }
      const trace = await loadTrace(path);
      skips.push(trace.skipped);
      const hasRun = trace.events.some((e) => e.kind === "run-started" || e.kind === "run-completed" || e.kind === "run-aborted" || e.kind === "run-paused");
      if (hasRun) files.push({ path, trace });
    }
  }
  return { files, skipped: sumSkippedLines(skips) };
}

/**
 * One line naming the trace lines a report did not see, by reason, or
 * `undefined` when none were missed. Used by single-run and cohort reports.
 * `duplicate-seq` lines are left out: each is a second copy of an event that
 * did load (a re-flushed sink), so nothing is missing from the diagnosis.
 * `--json` keeps the raw counts, duplicates included.
 */
export function renderSkippedLines(skipped: TraceSkipCounts | undefined): string | undefined {
  const entries = Object.entries(skipped ?? {}).filter(([reason, n]) => reason !== "duplicate-seq" && (n ?? 0) > 0);
  if (entries.length === 0) return undefined;
  const total = entries.reduce((sum, [, n]) => sum + (n ?? 0), 0);
  return `  skipped   ${total} trace line(s) not loaded, so not in this diagnosis: ${entries.map(([reason, n]) => `${reason}=${n}`).join(", ")}`;
}
