/**
 * The tracked counts snapshot, `apps/docs/src/data/metrics-cache.json`.
 *
 * `metrics.json` is gitignored and written by the docs site's `prebuild`, so a
 * fresh checkout does not have it. Tools that may read only tracked files (the
 * docs MCP package build) resolve `{metrics.<key>}` from this snapshot instead.
 *
 * `tests` is a hand-maintained floor of the last full-suite run.
 * `testFiles` and `grandTotal` are counted from the working tree by
 * `generate-metrics.ts` into `metrics.json`; the release sync
 * (`sync-readme-metrics.ts` without `--check`) copies them here. Between
 * syncs the snapshot may be a few files behind the tree. `generate-metrics.ts`
 * (`metrics`, `predev`, `prebuild`) never writes this file, and
 * `metrics:check` does not compare it.
 *
 * This module has no side effects; `sync-readme-metrics.ts` does the file I/O.
 */

/** The count keys the snapshot carries, named as in `metrics.json`. */
export const TRACKED_COUNT_KEYS = ["tests", "testFiles", "grandTotal"] as const;

/** The counts `generate-metrics.ts` computes from the working tree; the release sync copies them into the snapshot. */
export interface GeneratedCounts {
  readonly testFiles: number;
  readonly grandTotal: number;
}

/**
 * The snapshot with the generated counts set. Every other key (`tests`,
 * `updated`, `_note`) keeps its value. The two counts sit directly after
 * `tests` when they are new, and keep their position when already present.
 *
 * @param cache - The parsed snapshot as it is on disk.
 * @param counts - The values `generate-metrics.ts` puts in `metrics.json`.
 */
export function withGeneratedCounts(
  cache: Readonly<Record<string, unknown>>,
  counts: GeneratedCounts,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cache)) {
    if (key === "testFiles" || key === "grandTotal") continue;
    next[key] = value;
    if (key === "tests") {
      next.testFiles = counts.testFiles;
      next.grandTotal = counts.grandTotal;
    }
  }
  // A snapshot without `tests` still gets the two counts.
  next.testFiles = counts.testFiles;
  next.grandTotal = counts.grandTotal;
  return next;
}

/** The snapshot's file text: two-space JSON with a trailing newline. */
export function renderMetricsCache(cache: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(cache, null, 2) + "\n";
}
