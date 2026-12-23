/**
 * Convergence Wave 0, slice 0.2a: how often does harness "chrome" fire in recorded runs?
 *
 *   bun packages/benchmarks/src/convergence-wave0-trace-mining.ts [--root label=path ...] [--out <json>] [--md <file>]
 *
 * Zero tokens: it reads JSONL traces that already exist and counts. Chrome here means
 * text or surface the harness adds around the task: guidance, the standing frame, the
 * harness tail, observation masking, and what the prompt cache returned.
 *
 * Decision rule (fixed before measuring): a metric is reported only where the trace
 * carries the field. A trace that lacks it is NOT counted as "did not fire"; it drops
 * out of that row's denominator (`applicable`). A row no trace can answer is `n/a`
 * with the reason. Rows rank by fire rate over applicable traces, then by volume.
 *
 * Instrument limits, stated up front:
 *  - tool results in a trace are the raw result (may be clipped, see `resultTruncated`);
 *    masking eligibility uses chars as recorded, so a clipped result reads short.
 *  - `kernel-state-snapshot.pendingGuidance` is read per snapshot; a kind that stays
 *    pending across snapshots counts once per snapshot (an upper bound on turns).
 *  - the trace does not distinguish a kernel pass boundary inside one file.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { META_TOOLS } from "@reactive-agents/core";
import { Wave0InstrumentError } from "./convergence-wave0-probe.js";
import { parseTrace,type LLMExchangeEvent, type Trace, type TraceEvent } from "@reactive-agents/trace";

/** Newest executed tool results observation masking keeps verbatim (mirrors `DEFAULT_KEEP_RECENT_TOOL_RESULTS`). */
export const KEEP_RECENT = 4;
/** Older results at or under this many chars stay unmasked (mirrors `DEFAULT_MIN_CHARS_TO_MASK`). */
export const MIN_CHARS = 400;

/** Per-kind guidance volume inside one trace. */
interface KindFacts {
  readonly events: number;
  readonly chars: number;
}

/** Everything one trace says about harness chrome. Pure function of the trace. */
export interface TraceFacts {
  readonly runs: number;
  readonly thinkExchanges: number;
  /** Exchanges carrying `context` (kernel think calls recorded after context attribution existed). */
  readonly attributedExchanges: number;
  readonly standingFrameExchanges: number;
  readonly standingFrameChars: number;
  readonly harnessTailExchanges: number;
  readonly harnessTailChars: number;
  readonly guidanceSectionExchanges: number;
  readonly guidanceSectionChars: number;
  readonly snapshots: number;
  /** Guidance kinds pending at snapshots (`kernel-state-snapshot.pendingGuidance`). */
  readonly snapshotKinds: Readonly<Record<string, KindFacts>>;
  /** Harness signals opened, by `signalKind`. */
  readonly signalKinds: Readonly<Record<string, KindFacts>>;
  readonly executedToolResults: number;
  readonly resultsOverMin: number;
  /** `>= KEEP_RECENT + 1` executed results with at least one older unmasked-eligible result (> MIN_CHARS, non-meta, ok). */
  readonly maskingEligible: boolean;
  /** The brief's loose test: more than KEEP_RECENT executed results over MIN_CHARS. */
  readonly looseMaskingEligible: boolean;
  /** Exchanges whose response carries a `cacheReadTokensIn` figure (the provider reported caching, even if 0). */
  readonly cacheReportingExchanges: number;
  /** `tokensIn` summed over those exchanges. */
  readonly tokensInOfCacheReporting: number;
  readonly cacheReadExchanges: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

const resultChars = (result: unknown): number => {
  if (typeof result === "string") return result.length;
  if (result === undefined) return 0;
  try {
    return JSON.stringify(result)?.length ?? 0;
  } catch {
    return 0;
  }
};

/** Add one occurrence of `kind` with `chars` to a mutable kind tally. */
const bump = (tally: Record<string, { events: number; chars: number }>, kind: string, chars: number): void => {
  const t = (tally[kind] ??= { events: 0, chars: 0 });
  t.events += 1;
  t.chars += chars;
};

/** A guidance field's size on the wire when it is text; `0` for flags and lists (no text to size). */
const guidanceChars = (v: unknown): number => {
  if (typeof v === "string") return v.length;
  if (typeof v === "object" && v !== null && "text" in v && typeof (v as { text: unknown }).text === "string") {
    return (v as { text: string }).text.length;
  }
  return 0;
};

const isPresent = (v: unknown): boolean =>
  v === true || (typeof v === "string" && v.trim() !== "") || (Array.isArray(v) && v.length > 0) || (typeof v === "object" && v !== null && !Array.isArray(v));

/** Read one trace's chrome facts. */
export const factsOf = (trace: Trace): TraceFacts => {
  const ev: readonly TraceEvent[] = trace.events;
  const snapshotKinds: Record<string, { events: number; chars: number }> = {};
  const signalKinds: Record<string, { events: number; chars: number }> = {};
  let thinkExchanges = 0;
  let attributed = 0;
  let sfEx = 0;
  let sfChars = 0;
  let tailEx = 0;
  let tailChars = 0;
  let gEx = 0;
  let gChars = 0;
  let snapshots = 0;
  let tokenEx = 0;
  let tokensIn = 0;
  let cacheReported = 0;
  let tokensInOfCacheReporting = 0;
  let crEx = 0;
  let crTok = 0;
  let ccTok = 0;
  const results: { readonly chars: number; readonly meta: boolean }[] = [];

  for (const e of ev) {
    if (e.kind === "llm-exchange") {
      const x: LLMExchangeEvent = e;
      if (x.purpose === "think") thinkExchanges += 1;
      if (x.context !== undefined) {
        attributed += 1;
        for (const s of x.context.sections) {
          if (s.section === "standing-frame") {
            sfEx += 1;
            sfChars += s.chars;
          } else if (s.section === "guidance") {
            gEx += 1;
            gChars += s.chars;
          }
        }
        if (x.context.harnessTail !== undefined) {
          tailEx += 1;
          tailChars += x.context.harnessTail.length;
        }
      }
      if (typeof x.response.tokensIn === "number") {
        tokenEx += 1;
        tokensIn += x.response.tokensIn;
      }
      if (typeof x.response.cacheReadTokensIn === "number") {
        cacheReported += 1;
        tokensInOfCacheReporting += x.response.tokensIn ?? 0;
      }
      if ((x.response.cacheReadTokensIn ?? 0) > 0) {
        crEx += 1;
        crTok += x.response.cacheReadTokensIn ?? 0;
      }
      ccTok += x.response.cacheCreationTokensIn ?? 0;
    } else if (e.kind === "kernel-state-snapshot") {
      snapshots += 1;
      for (const [k, v] of Object.entries(e.pendingGuidance ?? {})) if (isPresent(v)) bump(snapshotKinds, k, guidanceChars(v));
    } else if (e.kind === "harness-signal-injected") {
      bump(signalKinds, e.signalKind, e.contentLen);
    } else if (e.kind === "tool-call-end" && e.notExecuted !== true && e.ok !== false) {
      results.push({ chars: resultChars(e.result), meta: META_TOOLS.has(e.toolName) });
    }
  }

  const older = results.slice(0, Math.max(0, results.length - KEEP_RECENT));
  return {
    runs: new Set(ev.map((e) => e.runId)).size,
    thinkExchanges,
    attributedExchanges: attributed,
    standingFrameExchanges: sfEx,
    standingFrameChars: sfChars,
    harnessTailExchanges: tailEx,
    harnessTailChars: tailChars,
    guidanceSectionExchanges: gEx,
    guidanceSectionChars: gChars,
    snapshots,
    snapshotKinds,
    signalKinds,
    executedToolResults: results.length,
    resultsOverMin: results.filter((r) => r.chars > MIN_CHARS).length,
    maskingEligible: older.some((r) => !r.meta && r.chars > MIN_CHARS),
    looseMaskingEligible: results.filter((r) => r.chars > MIN_CHARS).length > KEEP_RECENT,
    cacheReportingExchanges: cacheReported,
    tokensInOfCacheReporting,
    cacheReadExchanges: crEx,
    cacheReadTokens: crTok,
    cacheCreationTokens: ccTok,
  };
};

/** A directory to scan, with the label its traces are counted under. */
export interface ScanRoot {
  readonly label: string;
  readonly path: string;
}

/** Scan counts for one root. */
export interface SourceCount {
  readonly label: string;
  readonly path: string;
  readonly present: boolean;
  readonly jsonlFiles: number;
  readonly traces: number;
  readonly notTrace: number;
  readonly unreadable: number;
  readonly runs: number;
}

const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "dist"]);

const jsonlFilesUnder = (dir: string): readonly string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d): readonly string[] => {
    if (d.isDirectory()) return SKIP_DIRS.has(d.name) ? [] : jsonlFilesUnder(join(dir, d.name));
    return d.isFile() && d.name.endsWith(".jsonl") ? [join(dir, d.name)] : [];
  });

/** A JSONL file is a trace when its first non-empty line is an object with string `kind` and `runId`. */
export const looksLikeTrace = (text: string): boolean => {
  const first = text.split("\n").find((l) => l.trim() !== "");
  if (first === undefined) return false;
  try {
    const o: unknown = JSON.parse(first);
    return typeof o === "object" && o !== null && typeof (o as { kind?: unknown }).kind === "string" && typeof (o as { runId?: unknown }).runId === "string";
  } catch {
    return false;
  }
};

/** Default roots: the benchmarks package, the wiki, and the user trace directory (each skipped when absent). */
export const defaultRoots = (repoRoot: string): readonly ScanRoot[] => [
  { label: "benchmarks", path: join(repoRoot, "packages/benchmarks") },
  { label: "wiki", path: join(repoRoot, "wiki") },
  { label: "home-traces", path: join(homedir(), ".reactive-agents", "traces") },
];

/** Scan roots; returns per-trace facts tagged with their source label plus per-root counts. */
export const scan = (
  roots: readonly ScanRoot[],
): { readonly facts: readonly { readonly source: string; readonly facts: TraceFacts }[]; readonly sources: readonly SourceCount[] } => {
  const facts: { source: string; facts: TraceFacts }[] = [];
  const sources: SourceCount[] = [];
  for (const root of roots) {
    if (!existsSync(root.path)) {
      sources.push({ ...root, present: false, jsonlFiles: 0, traces: 0, notTrace: 0, unreadable: 0, runs: 0 });
      continue;
    }
    let traces = 0;
    let notTrace = 0;
    let unreadable = 0;
    let runs = 0;
    const files = jsonlFilesUnder(root.path);
    for (const f of files) {
      try {
        const text = readFileSync(f, "utf8");
        if (!looksLikeTrace(text)) {
          notTrace += 1;
          continue;
        }
        const t = factsOf(parseTrace(text));
        traces += 1;
        runs += t.runs;
        facts.push({ source: root.label, facts: t });
      } catch {
        unreadable += 1;
      }
    }
    sources.push({ ...root, present: true, jsonlFiles: files.length, traces, notTrace, unreadable, runs });
  }
  return { facts, sources };
};

/** One row of the ranked table. `applicable === 0` means n/a (see `note`). */
export interface ChromeRow {
  readonly group: string;
  readonly metric: string;
  /** Traces whose recorded fields let this metric be measured. */
  readonly applicable: number;
  /** Applicable traces in which it fired. */
  readonly firing: number;
  readonly rate: number | undefined;
  /** Event count (exchanges, snapshots, signals or results, per `unit`). */
  readonly events: number;
  readonly unit: string;
  /** Chars (or tokens for the cache row) it accounted for; undefined when not sizable. */
  readonly volume: number | undefined;
  readonly volumeUnit: string;
  readonly note: string;
}

const row = (r: Omit<ChromeRow, "rate">): ChromeRow => ({ ...r, rate: r.applicable === 0 ? undefined : r.firing / r.applicable });

/** Aggregate per-trace facts into the ranked table. */
export const rank = (all: readonly TraceFacts[]): readonly ChromeRow[] => {
  const rows: ChromeRow[] = [];
  const attributed = all.filter((t) => t.attributedExchanges > 0);
  const sum = (xs: readonly TraceFacts[], f: (t: TraceFacts) => number): number => xs.reduce((a, t) => a + f(t), 0);

  rows.push(
    row({
      group: "context",
      metric: "standing-frame section present",
      applicable: attributed.length,
      firing: attributed.filter((t) => t.standingFrameExchanges > 0).length,
      events: sum(attributed, (t) => t.standingFrameExchanges),
      unit: "exchanges",
      volume: sum(attributed, (t) => t.standingFrameChars),
      volumeUnit: "chars",
      note: `of ${sum(attributed, (t) => t.attributedExchanges)} attributed exchanges; only traces recorded after context attribution carry sections`,
    }),
    row({
      group: "context",
      metric: "guidance section present",
      applicable: attributed.length,
      firing: attributed.filter((t) => t.guidanceSectionExchanges > 0).length,
      events: sum(attributed, (t) => t.guidanceSectionExchanges),
      unit: "exchanges",
      volume: sum(attributed, (t) => t.guidanceSectionChars),
      volumeUnit: "chars",
      note: "kind split is not on the exchange; see guidance-kind rows (snapshots) and signal rows",
    }),
    row({
      group: "context",
      metric: "harness tail recorded",
      applicable: attributed.length,
      firing: attributed.filter((t) => t.harnessTailExchanges > 0).length,
      events: sum(attributed, (t) => t.harnessTailExchanges),
      unit: "exchanges",
      volume: sum(attributed, (t) => t.harnessTailChars),
      volumeUnit: "chars",
      note: "standing frame + remaining steps + resource meter",
    }),
  );

  const withSnapshots = all.filter((t) => t.snapshots > 0);
  const kinds = new Set(withSnapshots.flatMap((t) => Object.keys(t.snapshotKinds)));
  for (const k of kinds) {
    const firing = withSnapshots.filter((t) => t.snapshotKinds[k] !== undefined);
    rows.push(
      row({
        group: "guidance-kind",
        metric: k,
        applicable: withSnapshots.length,
        firing: firing.length,
        events: sum(firing, (t) => t.snapshotKinds[k]?.events ?? 0),
        unit: "snapshots",
        volume: sum(firing, (t) => t.snapshotKinds[k]?.chars ?? 0),
        volumeUnit: "chars (text kinds only; flags and lists count 0)",
        note: "pending at a kernel-state-snapshot; upper bound on turns",
      }),
    );
  }

  const signalKindNames = new Set(all.flatMap((t) => Object.keys(t.signalKinds)));
  for (const k of signalKindNames) {
    const firing = all.filter((t) => t.signalKinds[k] !== undefined);
    rows.push(
      row({
        group: "signal-kind",
        metric: k,
        applicable: all.length,
        firing: firing.length,
        events: sum(firing, (t) => t.signalKinds[k]?.events ?? 0),
        unit: "signals",
        volume: sum(firing, (t) => t.signalKinds[k]?.chars ?? 0),
        volumeUnit: "chars",
        note: "harness-signal-injected; every trace is applicable (absence of the event reads as not fired)",
      }),
    );
  }

  const withResults = all.filter((t) => t.executedToolResults > 0);
  rows.push(
    row({
      group: "observation-masking",
      metric: `eligible (> ${KEEP_RECENT} executed results, an older one > ${MIN_CHARS} chars)`,
      applicable: withResults.length,
      firing: withResults.filter((t) => t.maskingEligible).length,
      events: sum(withResults, (t) => t.executedToolResults),
      unit: "executed tool results",
      volume: undefined,
      volumeUnit: "",
      note: "raw trace result chars (clipped results read short); default switch is OFF, so eligibility is potential not activation",
    }),
    row({
      group: "observation-masking",
      metric: `loose test (> ${KEEP_RECENT} results over ${MIN_CHARS} chars)`,
      applicable: withResults.length,
      firing: withResults.filter((t) => t.looseMaskingEligible).length,
      events: sum(withResults, (t) => t.resultsOverMin),
      unit: `results over ${MIN_CHARS} chars`,
      volume: undefined,
      volumeUnit: "",
      note: "the brief's wording; ignores order and meta tools",
    }),
  );

  const reporting = all.filter((t) => t.cacheReportingExchanges > 0);
  rows.push(
    row({
      group: "cache",
      metric: "cache_read tokens > 0",
      applicable: reporting.length,
      firing: reporting.filter((t) => t.cacheReadExchanges > 0).length,
      events: sum(reporting, (t) => t.cacheReadExchanges),
      unit: "exchanges",
      volume: sum(reporting, (t) => t.cacheReadTokens),
      volumeUnit: `cache-read tokens of ${sum(reporting, (t) => t.tokensInOfCacheReporting)} tokens in (cache-creation ${sum(reporting, (t) => t.cacheCreationTokens)})`,
      note: "applicable = traces whose exchanges report a cache_read figure (even 0); traces from providers with no cache figure are excluded",
    }),
    row({
      group: "cache",
      metric: "stableMessageCount vs cache_read",
      applicable: 0,
      firing: 0,
      events: 0,
      unit: "",
      volume: undefined,
      volumeUnit: "",
      note: "n/a: stableMessageCount is set on the provider request only; no trace event or exchange field carries it, so it cannot be joined to cache_read",
    }),
  );

  const measurable = rows.filter((r) => r.rate !== undefined).sort((a, b) => (b.rate ?? 0) - (a.rate ?? 0) || (b.volume ?? 0) - (a.volume ?? 0));
  return [...measurable, ...rows.filter((r) => r.rate === undefined)];
};

/** Mining output: counts plus the ranked table. */
export interface MiningResult {
  readonly sources: readonly SourceCount[];
  readonly tracesScanned: number;
  readonly bySource: Readonly<Record<string, number>>;
  readonly rows: readonly ChromeRow[];
}

/** Scan roots and rank. */
export const mine = (roots: readonly ScanRoot[]): MiningResult => {
  const { facts, sources } = scan(roots);
  const bySource: Record<string, number> = {};
  for (const f of facts) bySource[f.source] = (bySource[f.source] ?? 0) + 1;
  return { sources, tracesScanned: facts.length, bySource, rows: rank(facts.map((f) => f.facts)) };
};

const pct = (r: number | undefined): string => (r === undefined ? "n/a" : `${(r * 100).toFixed(1)}%`);

/** Markdown: source counts, then the ranked table. */
export const renderMarkdown = (m: MiningResult): string => {
  const out: string[] = ["| source | path present | jsonl files | traces | not a trace | unreadable | runs |", "|---|---|---|---|---|---|---|"];
  for (const s of m.sources) out.push(`| ${s.label} | ${s.present ? "yes" : "no"} | ${s.jsonlFiles} | ${s.traces} | ${s.notTrace} | ${s.unreadable} | ${s.runs} |`);
  out.push("", `Traces scanned: ${m.tracesScanned}.`, "");
  out.push("| rank | group | metric | applicable traces | firing | rate | events | volume | note |", "|---|---|---|---|---|---|---|---|---|");
  m.rows.forEach((r, i) => {
    const volume = r.volume === undefined ? "n/a" : `${r.volume} ${r.volumeUnit}`.trim();
    out.push(
      `| ${r.rate === undefined ? "-" : i + 1} | ${r.group} | ${r.metric} | ${r.applicable} | ${r.firing} | ${pct(r.rate)} | ${r.events} ${r.unit} | ${volume} | ${r.note} |`,
    );
  });
  return out.join("\n") + "\n";
};

const flags = (argv: readonly string[], name: string): readonly string[] =>
  argv.flatMap((a, i) => (a === name && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));

/** CLI entry. */
export const main = (argv: readonly string[]): void => {
  const given = flags(argv, "--root").map((r): ScanRoot => {
    const at = r.indexOf("=");
    if (at <= 0) throw new Wave0InstrumentError({ message: `--root expects label=path, got "${r}"` });
    return { label: r.slice(0, at), path: resolve(r.slice(at + 1)) };
  });
  const roots = given.length > 0 ? given : defaultRoots(resolve(import.meta.dir, "../../.."));
  const result = mine(roots);
  const out = flags(argv, "--out")[0];
  if (out !== undefined) writeFileSync(out, JSON.stringify(result, null, 2) + "\n");
  const md = renderMarkdown(result);
  const mdPath = flags(argv, "--md")[0];
  if (mdPath !== undefined) writeFileSync(mdPath, md);
  process.stdout.write(md);
};

if (import.meta.main) main(process.argv.slice(2));
