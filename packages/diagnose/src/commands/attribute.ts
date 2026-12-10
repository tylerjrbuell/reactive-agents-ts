// `rax-diagnose attribute <runId|path>` — is it my harness config or the model?
//
// Single-run mode prints the attribution of a failed run: the verdict
// (harness / model / unattributed / not-failed), the reason, the divergence
// turn, the evidence events and the signals that would have made it decisive.
// `--all [dir]` tallies attributions across a directory of traces.
// Both modes also list which harness mechanisms acted (`mechanismActivity`):
// guards that did not pass, injected signals, strategy switches and
// requirements by source, so a change under test can be seen to have run.
// Zero tokens: reads the recorded trace only.

import {
  attributeFailure,
  renderAttribution,
  tallyAttributions,
  loadTrace,
  mechanismActivity,
  runSegmentNote,
  cachedShareByToolSurfaceChange,
  type CachedShareBucket,
  type SurfaceChangeBucket,
  type Attribution,
  type AttributionTally,
  type MechanismActivity,
  type RunSegmentRef,
  type TraceSkipCounts,
} from "@reactive-agents/trace";
import { candidateTraceDirs, resolveTracePath } from "../lib/resolve.js";
import { pickRuns, type SegmentSelector } from "../lib/segments.js";
import { loadCohort, renderSkippedLines, type CohortFile } from "../lib/cohort.js";

/** Options for {@link attributeCommand}. */
export interface AttributeOpts {
  readonly json?: boolean;
  /** Cohort mode: tally attributions across every trace under the target directory. */
  readonly all?: boolean;
  /** Cohort mode only: exclude synthetic (`test` provider/model) traces. */
  readonly real?: boolean;
  /** Single mode: which run of a file that holds several (default the last; `all` reports each). */
  readonly segment?: SegmentSelector;
}

/** One attributed run in a cohort. */
export interface CohortAttribution {
  readonly path: string;
  /** The run's position when its file holds several runs under one runId. */
  readonly runSegment?: RunSegmentRef;
  readonly attribution: Attribution;
  readonly activity: MechanismActivity;
  /** The run's cached input share split by tool-surface-change trigger; empty when it had no llm-exchange. */
  readonly surfaceCache: readonly CachedShareBucket[];
  /** Lines of this run's file the loader skipped, by reason; absent when none were. */
  readonly skippedLines?: TraceSkipCounts;
}

/**
 * Sum per-run {@link CachedShareBucket}s across a cohort (exported for tests).
 * Buckets keep the trace package's order; a bucket with no measured input has
 * `share` undefined, which renders as `n/a`, never 0%.
 */
export function mergeSurfaceCache(runs: readonly (readonly CachedShareBucket[])[]): readonly CachedShareBucket[] {
  const order: readonly SurfaceChangeBucket[] = ["none", "discover-tools", "mcp-load", "mcp-drop", "allocator", "unknown"];
  const acc = new Map<SurfaceChangeBucket, { calls: number; measuredCalls: number; cachedTokens: number; tokensIn: number }>();
  for (const buckets of runs) {
    for (const b of buckets) {
      const a = acc.get(b.bucket) ?? { calls: 0, measuredCalls: 0, cachedTokens: 0, tokensIn: 0 };
      acc.set(b.bucket, {
        calls: a.calls + b.calls,
        measuredCalls: a.measuredCalls + b.measuredCalls,
        cachedTokens: a.cachedTokens + b.cachedTokens,
        tokensIn: a.tokensIn + b.tokensIn,
      });
    }
  }
  return order.flatMap((bucket) => {
    const a = acc.get(bucket);
    return a === undefined ? [] : [{ bucket, ...a, share: a.tokensIn > 0 ? a.cachedTokens / a.tokensIn : undefined }];
  });
}

/**
 * Render the cached-share-by-surface-change section. Producer limits apply:
 * trigger `allocator` is never emitted (reads `unknown`), and `discover-tools`
 * can be misattributed when a previously discovered tool is re-added.
 */
export function renderSurfaceCache(buckets: readonly CachedShareBucket[]): string[] {
  if (buckets.length === 0) return ["  cached share by tool-surface change: no llm-exchange events"];
  const L = ["  cached share by tool-surface change (calls, measured, cached/in tokens):"];
  for (const b of buckets) {
    const share = b.share === undefined ? "n/a" : `${(100 * b.share).toFixed(0)}%`;
    L.push(`    ${b.bucket.padEnd(15)} ${String(b.calls).padStart(5)} calls ${String(b.measuredCalls).padStart(5)} measured  ${String(b.cachedTokens)}/${String(b.tokensIn)}  ${share}`);
  }
  return L;
}

/** Run counts per activity key across a cohort, most frequent first (exported for tests). */
export function tallyActivity(runs: readonly MechanismActivity[]): readonly (readonly [string, number])[] {
  const counts = new Map<string, number>();
  for (const run of runs) for (const k of run) counts.set(k, (counts.get(k) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Attribute the runs of loaded cohort files, one entry per run (a file whose runId was reused holds several). */
export function attributeCohort(files: readonly CohortFile[]): readonly CohortAttribution[] {
  return files.flatMap(({ path, trace }) => {
    const skippedLines = Object.keys(trace.skipped ?? {}).length > 0 ? { skippedLines: trace.skipped } : {};
    return pickRuns(trace, "all").map((run) => ({
      path,
      ...(run.ref !== undefined ? { runSegment: run.ref } : {}),
      attribution: attributeFailure(run.trace),
      activity: mechanismActivity(run.trace),
      surfaceCache: cachedShareByToolSurfaceChange(run.trace.events),
      ...skippedLines,
    }));
  });
}

/**
 * Attribute every trace under `dirs` ({@link attributeCohort} over
 * {@link loadCohort}). Files with no run events (stray sinks) are left out,
 * as in `cause --all`.
 */
export async function attributeDirectories(
  dirs: readonly string[],
  opts: { readonly real?: boolean } = {},
): Promise<readonly CohortAttribution[]> {
  return attributeCohort((await loadCohort(dirs, opts)).files);
}

/** Render an {@link AttributionTally} as a table (exported for tests). */
export function renderAttributionTally(t: AttributionTally, label: string): string {
  const failed = t.total - t.byVerdict["not-failed"];
  const pct = (n: number): string => (failed === 0 ? "0%" : `${((100 * n) / failed).toFixed(0)}%`);
  const L: string[] = [];
  L.push(`${label}: ${t.total} run(s), ${failed} failed`);
  L.push(`  failed runs by verdict: harness=${t.byVerdict.harness} (${pct(t.byVerdict.harness)}) model=${t.byVerdict.model} (${pct(t.byVerdict.model)}) environment=${t.byVerdict.environment} (${pct(t.byVerdict.environment)}) unattributed=${t.byVerdict.unattributed} (${pct(t.byVerdict.unattributed)})`);
  L.push(`  confidence: decisive=${t.byConfidence.decisive} probable=${t.byConfidence.probable} insufficient-trace=${t.byConfidence["insufficient-trace"]}`);
  L.push(`  by reason:`);
  for (const [reason, n] of Object.entries(t.byReason).sort((a, b) => b[1] - a[1])) {
    L.push(`    ${String(n).padStart(5)}  ${reason}`);
  }
  return L.join("\n");
}

/**
 * Run the `attribute` command.
 *
 * @param target A runId, `.jsonl` path or `latest` (single mode); a directory (cohort mode, optional).
 */
export async function attributeCommand(target: string | undefined, opts: AttributeOpts = {}): Promise<void> {
  if (opts.all) {
    const dirs = target !== undefined ? [target] : candidateTraceDirs();
    const { files, skipped } = await loadCohort(dirs, { real: opts.real });
    const cohort = attributeCohort(files);
    const tally = tallyAttributions(cohort.map((c) => c.attribution));
    const activity = tallyActivity(cohort.map((c) => c.activity));
    const surfaceCache = mergeSurfaceCache(cohort.map((c) => c.surfaceCache));
    const skippedLine = renderSkippedLines(skipped.byReason);
    console.log(
      opts.json
        ? JSON.stringify({
            dirs,
            tally,
            skippedLines: skipped,
            activity: Object.fromEntries(activity),
            surfaceCache,
            runs: cohort.map((c) => ({
              path: c.path,
              ...(c.runSegment ? { runSegment: c.runSegment } : {}),
              verdict: c.attribution.verdict,
              reason: c.attribution.reason,
              confidence: c.attribution.confidence,
              ...(c.attribution.divergenceTurn ? { divergenceTurn: c.attribution.divergenceTurn } : {}),
              activity: [...c.activity].sort(),
              ...(c.skippedLines ? { skippedLines: c.skippedLines } : {}),
            })),
          }, null, 2)
        : [
            renderAttributionTally(tally, `Attribution across ${dirs.join(", ")}${opts.real ? " (real traces only)" : ""}`),
            `  mechanisms that acted (runs):`,
            ...(activity.length > 0 ? activity.map(([k, n]) => `    ${String(n).padStart(5)}  ${k}`) : ["        none"]),
            ...renderSurfaceCache(surfaceCache),
            ...(skippedLine !== undefined ? [skippedLine] : []),
          ].join("\n"),
    );
    return;
  }
  if (target === undefined) {
    console.error("Error: attribute requires a runId or path. Try: rax-diagnose attribute latest (or: attribute --all [dir])");
    process.exit(2);
  }
  const trace = await loadTrace(await resolveTracePath(target));
  const reports = pickRuns(trace, opts.segment).map((run) => ({
    run,
    attribution: attributeFailure(run.trace),
    activity: [...mechanismActivity(run.trace)].sort(),
  }));
  // Lines the loader did not trust: the attribution never saw them, so say so (as `cause` does).
  const skipped = renderSkippedLines(trace.skipped);
  const json = reports.map(({ run, attribution, activity }) => ({
    ...attribution, ...(run.ref ? { runSegment: run.ref } : {}), activity,
    ...(skipped !== undefined ? { skippedLines: trace.skipped } : {}),
  }));
  console.log(
    opts.json
      ? JSON.stringify(opts.segment === "all" ? json : json[0], null, 2)
      : reports
          .map(({ run, attribution, activity }) => {
            const [head, ...rest] = renderAttribution(attribution).split("\n");
            return [head, ...(run.ref ? [`  note      ${runSegmentNote(run.ref)}`] : []), ...rest, `  activity  ${activity.length > 0 ? activity.join(", ") : "none"}`].join("\n");
          })
          .join("\n\n") + (skipped !== undefined ? `\n${skipped}` : ""),
  );
}
