/**
 * Telemetry extraction, pooled summary statistics, and Markdown scorecard rendering
 * for the Path C Wave 8b Dual-Surface Gauntlet.
 */
import type {
  LLMExchangeEvent,
  RunStartedEvent,
  ToolSurfaceResolvedEvent,
  TraceEvent,
  TraceLintClusterSummary,
  TraceLintReport,
} from "@reactive-agents/trace";
import { computeBtps } from "../h3/stats.js";
import { computeSps, type CellFacts } from "../spikes/catalyst-reality/reality-metrics.js";
import type { LeakReport } from "../spikes/catalyst-reality/trace-lint-io.js";
import type {
  GauntletCellResult,
  GauntletCellTelemetry,
  GauntletReport,
  GauntletSliceStats,
  GauntletSummary,
} from "./types.js";

const MAIN_PURPOSES: ReadonlySet<string> = new Set(["think", "main", "reason"]);
const UTILITY_PURPOSES: readonly string[] = [
  "extract",
  "classify",
  "verify",
  "title",
  "summarize",
  "compression",
  "judgment",
];

function isMainExchange(e: LLMExchangeEvent): boolean {
  const p = e.purpose;
  return p === undefined || MAIN_PURPOSES.has(p.toLowerCase());
}

function isUtilityExchange(e: LLMExchangeEvent): boolean {
  const p = e.purpose;
  if (p === undefined) return false;
  const lower = p.toLowerCase();
  return UTILITY_PURPOSES.some((u) => lower === u || lower.includes(u));
}

/**
 * Extract per-cell telemetry from trace events and a {@link TraceLintReport}.
 * Every metric is derived deterministically from recorded events (never fabricated).
 */
export function extractCellTelemetry(args: {
  readonly acc: number;
  readonly events: readonly TraceEvent[];
  readonly lintReport: TraceLintReport;
  readonly tokens: number;
  readonly billedTokens: number | null;
  readonly durationMs: number;
}): GauntletCellTelemetry {
  const exchanges = args.events.filter((e): e is LLMExchangeEvent => e.kind === "llm-exchange");
  const mainExchanges = exchanges.filter(isMainExchange);
  const utilityCalls = exchanges.filter(isUtilityExchange).length;

  const isRootEvent = (e: TraceEvent): boolean => e.depth === undefined || e.depth === 0;
  const rootStart =
    args.events.find((e): e is RunStartedEvent => e.kind === "run-started" && isRootEvent(e)) ??
    args.events.find((e): e is RunStartedEvent => e.kind === "run-started");
  const rootRunId =
    rootStart?.runId ??
    mainExchanges.find((e) => isRootEvent(e))?.runId ??
    mainExchanges[0]?.runId;

  const parentMainExchanges =
    rootRunId !== undefined
      ? mainExchanges.filter((e) => e.runId === rootRunId)
      : mainExchanges;
  const childMainExchanges =
    rootRunId !== undefined
      ? mainExchanges.filter((e) => e.runId !== rootRunId)
      : [];

  const surfaceEvents = args.events.filter(
    (e): e is ToolSurfaceResolvedEvent =>
      e.kind === "tool-surface-resolved" && (rootRunId === undefined || e.runId === rootRunId),
  );
  const firstSurface = surfaceEvents[0];
  const firstMain = parentMainExchanges[0] ?? mainExchanges[0];

  let turn0Tools: number | null = null;
  if (firstMain) {
    turn0Tools = firstMain.toolSchemas?.tools.length ?? firstMain.toolSchemaNames.length;
  } else if (firstSurface) {
    turn0Tools = firstSurface.visible.length;
  }

  let turn0PromptTokens: number | null = null;
  if (firstMain) {
    const tIn = firstMain.response.tokensIn ?? firstMain.response.usage?.inputTokens;
    if (typeof tIn === "number" && Number.isFinite(tIn)) {
      turn0PromptTokens = tIn;
    }
  }

  const prefixHashes: string[] = [];
  for (const ex of parentMainExchanges) {
    if (typeof ex.promptPrefixHash === "string" && ex.promptPrefixHash.length > 0) {
      if (!prefixHashes.includes(ex.promptPrefixHash)) {
        prefixHashes.push(ex.promptPrefixHash);
      }
    }
  }

  const childPrefixHashes: string[] = [];
  for (const ex of childMainExchanges) {
    if (typeof ex.promptPrefixHash === "string" && ex.promptPrefixHash.length > 0) {
      if (!childPrefixHashes.includes(ex.promptPrefixHash)) {
        childPrefixHashes.push(ex.promptPrefixHash);
      }
    }
  }

  return {
    acc: args.acc,
    clean: args.lintReport.clean,
    lintErrors: args.lintReport.errorCount,
    lintWarns: args.lintReport.warnCount,
    turn0Tools,
    turn0PromptTokens,
    prefixHashes,
    ...(childPrefixHashes.length > 0 ? { childPrefixHashes } : {}),
    utilityCalls,
    tokens: args.tokens,
    billedTokens: args.billedTokens,
    durationMs: args.durationMs,
  };
}

/** Compute pooled accuracy, Clean %, Lint-free %, BTpS, and SpS for a slice of cells. */
export function computeSliceStats(cells: readonly GauntletCellResult[]): GauntletSliceStats {
  const totalCells = cells.length;
  if (totalCells === 0) {
    return {
      totalCells: 0,
      solvedCells: 0,
      accMean: null,
      cleanPct: null,
      lintFreePct: null,
      btps: null,
      sps: null,
    };
  }
  const solvedCells = cells.filter((c) => c.solved).length;
  const accMean = cells.reduce((sum, c) => sum + c.telemetry.acc, 0) / totalCells;
  const cleanCount = cells.filter((c) => c.solved && c.telemetry.clean).length;
  const lintFreeCount = cells.filter((c) => c.telemetry.clean).length;
  const facts: CellFacts[] = cells.map((c) => ({
    solved: c.solved,
    billedTokens: c.telemetry.billedTokens,
    tokens: c.telemetry.tokens,
    durationMs: c.telemetry.durationMs,
  }));

  return {
    totalCells,
    solvedCells,
    accMean,
    cleanPct: (cleanCount / totalCells) * 100,
    lintFreePct: (lintFreeCount / totalCells) * 100,
    btps: computeBtps(facts),
    sps: computeSps(facts),
  };
}

/** Aggregate cohort-wide Gauntlet summary from cells, leak audit, and trace-lint clusters. */
export function buildGauntletSummary(
  cells: readonly GauntletCellResult[],
  leaks: LeakReport,
  clusterSummary: TraceLintClusterSummary,
): GauntletSummary {
  const overall = computeSliceStats(cells);

  const bySurface: Record<string, GauntletSliceStats> = {};
  for (const surface of ["sdk", "cortex"] as const) {
    const slice = cells.filter((c) => c.surface === surface);
    if (slice.length > 0) bySurface[surface] = computeSliceStats(slice);
  }

  const byModel: Record<string, GauntletSliceStats> = {};
  const modelKeys = [...new Set(cells.map((c) => `${c.provider}/${c.model}`))];
  for (const key of modelKeys) {
    const slice = cells.filter((c) => `${c.provider}/${c.model}` === key);
    byModel[key] = computeSliceStats(slice);
  }

  return {
    ...overall,
    leakedTraces: leaks.leaked.length,
    leakedFiles: leaks.leaked,
    foreignTraceFiles: leaks.foreign,
    topClusters: clusterSummary.topClusters,
    clusterSummary,
    bySurface,
    byModel,
  };
}

const fmtPct = (v: number | null): string => (v === null ? "n/a" : `${v.toFixed(1)}%`);
const fmtNum = (v: number | null, digits = 1): string => (v === null ? "n/a" : v.toFixed(digits));
const fmtInt = (v: number | null): string => (v === null ? "n/a" : String(Math.round(v)));

/** Render a scannable Markdown scorecard from a {@link GauntletReport}. */
export function renderGauntletMarkdown(report: GauntletReport): string {
  const s = report.summary;
  const lines: string[] = [
    "# Dual-Surface Chaos & Cortex Gauntlet Scorecard",
    "",
    `- **Started:** ${report.startedAt}`,
    `- **Finished:** ${report.finishedAt}`,
    `- **Dry Run:** ${report.dryRun ? "yes" : "no"}`,
    `- **Surfaces:** ${report.surfaces.join(", ")}`,
    `- **Models:** ${report.models.map((m) => `${m.provider}/${m.model}`).join(", ")}`,
    `- **Tasks:** ${report.tasks.map((t) => t.id).join(", ")}`,
    "",
    "## Headline Summary",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Total Cells | ${s.totalCells} |`,
    `| Solved Cells | ${s.solvedCells} |`,
    `| Mean Accuracy | ${s.accMean === null ? "n/a" : `${(s.accMean * 100).toFixed(1)}%`} |`,
    `| Clean % (Solved & Lint-Free) | ${fmtPct(s.cleanPct)} |`,
    `| Lint-Free % | ${fmtPct(s.lintFreePct)} |`,
    `| Pooled BTpS | ${fmtNum(s.btps, 1)} |`,
    `| Pooled SpS | ${fmtNum(s.sps, 2)}s |`,
    `| Leaked Host Traces | ${s.leakedTraces} |`,
    "",
  ];

  const surfaceEntries = Object.entries(s.bySurface);
  if (surfaceEntries.length > 0) {
    lines.push("## Breakdown by Surface", "");
    lines.push("| Surface | Cells | Solved | Mean Acc | Clean % | Lint-Free % | BTpS | SpS |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const [surface, st] of surfaceEntries) {
      lines.push(
        `| ${surface} | ${st.totalCells} | ${st.solvedCells} | ${st.accMean === null ? "n/a" : `${(st.accMean * 100).toFixed(1)}%`} | ${fmtPct(st.cleanPct)} | ${fmtPct(st.lintFreePct)} | ${fmtNum(st.btps, 1)} | ${fmtNum(st.sps, 2)}s |`,
      );
    }
    lines.push("");
  }

  const modelEntries = Object.entries(s.byModel);
  if (modelEntries.length > 0) {
    lines.push("## Breakdown by Model", "");
    lines.push("| Model | Cells | Solved | Mean Acc | Clean % | Lint-Free % | BTpS | SpS |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const [model, st] of modelEntries) {
      lines.push(
        `| ${model} | ${st.totalCells} | ${st.solvedCells} | ${st.accMean === null ? "n/a" : `${(st.accMean * 100).toFixed(1)}%`} | ${fmtPct(st.cleanPct)} | ${fmtPct(st.lintFreePct)} | ${fmtNum(st.btps, 1)} | ${fmtNum(st.sps, 2)}s |`,
      );
    }
    lines.push("");
  }

  lines.push("## Per-Cell Telemetry", "");
  lines.push(
    "| Surface | Model | Task | Acc | Clean | Lint E/W | Turn0 Tools | Turn0 Prompt Tok | Prefix Hashes | Utility Calls | Tokens | Duration |",
  );
  lines.push("| --- | --- | --- | ---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const c of report.cells) {
    const t = c.telemetry;
    const prefixCell =
      t.childPrefixHashes && t.childPrefixHashes.length > 0
        ? `${t.prefixHashes.length} (+${t.childPrefixHashes.length} child)`
        : String(t.prefixHashes.length);
    lines.push(
      `| ${c.surface} | ${c.provider}/${c.model} | ${c.taskId} | ${(t.acc * 100).toFixed(0)}% | ${t.clean ? "yes" : "no"} | ${t.lintErrors}/${t.lintWarns} | ${fmtInt(t.turn0Tools)} | ${fmtInt(t.turn0PromptTokens)} | ${prefixCell} | ${t.utilityCalls} | ${t.tokens} | ${t.durationMs}ms |`,
    );
  }
  lines.push("");

  lines.push("## Top Trace-Lint Clusters", "");
  if (s.topClusters.length === 0) {
    lines.push("No trace-lint violations detected.");
  } else {
    lines.push("| Rank | Rule | Model | Severity | Affected Runs | Impact | Sample Runs |");
    lines.push("| ---: | --- | --- | :---: | ---: | ---: | --- |");
    s.topClusters.forEach((cl, idx) => {
      lines.push(
        `| ${idx + 1} | ${cl.ruleId} | ${cl.model} | ${cl.severity} | ${cl.affectedRuns} | ${cl.impact} | ${cl.sampleRunIds.join(", ")} |`,
      );
    });
  }
  lines.push("");

  return lines.join("\n");
}
