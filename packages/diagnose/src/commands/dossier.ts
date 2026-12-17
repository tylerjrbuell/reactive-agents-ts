// `rax-diagnose dossier [dir] [--real] [--json] [--top=N]` — ranked, evidence-linked
// improvement proposals for the harness, from recorded traces only.
//
// Reads the same cohort as `attribute --all`, keeps the failed runs whose
// attribution verdict is `harness`, groups them by reason and ranks the
// groups. This is the SELECT step of the harness-improvement-loop made
// deterministic and auditable. Zero tokens: no model call, no network, no
// file written (stdout only).
//
// Honest-claims law: the dossier reports counts and trace evidence. It never
// states or implies an expected lift from fixing a reason.

import { existsSync, statSync } from "node:fs";
import {
  tallyAttributions,
  type AttributionReason,
  type CauseConfidence,
  type CauseEvidence,
  type DivergenceTurn,
  type RunSegmentRef,
} from "@reactive-agents/trace";
import { candidateTraceDirs } from "../lib/resolve.js";
import { loadCohort } from "../lib/cohort.js";
import { DiagnoseUsageError, TraceNotFoundError } from "../errors.js";
import { attributeCohort, tallyActivity, type CohortAttribution } from "./attribute.js";

/**
 * Attributability weight per confidence. A decisive attribution is fully
 * trusted; a probable one counts half; an insufficient-trace one counts a
 * quarter (listed, but down-weighted because the trace could not prove it).
 */
export const ATTRIBUTABILITY_WEIGHT: Readonly<Record<CauseConfidence, number>> = {
  decisive: 1,
  probable: 0.5,
  "insufficient-trace": 0.25,
};

/** Default number of evidence links kept per proposal. */
export const DEFAULT_EVIDENCE_LIMIT = 3;

/** The ranking rule, printed in every dossier so the order can be reproduced by hand. */
export const RANKING_RULE =
  "score = sum over the reason's harness-verdict failed runs of weight(confidence), weight: decisive=1, probable=0.5, insufficient-trace=0.25; order: score desc, runs desc, reason asc";

/** Options for {@link buildDossier}. */
export interface DossierBuildOpts {
  /** Keep only the first N proposals (all when absent). */
  readonly top?: number;
  /** Evidence links kept per proposal (default {@link DEFAULT_EVIDENCE_LIMIT}). */
  readonly evidenceLimit?: number;
}

/** Options for {@link dossierCommand}. */
export interface DossierOpts extends DossierBuildOpts {
  readonly json?: boolean;
  /** Exclude synthetic (`test` provider/model) traces. */
  readonly real?: boolean;
}

/** One run's trace evidence behind a proposal. */
export interface DossierEvidenceLink {
  /** The trace file. */
  readonly path: string;
  /** The run's position when the file holds several runs under one runId. */
  readonly runSegment?: RunSegmentRef;
  readonly runId: string;
  readonly confidence: CauseConfidence;
  readonly divergenceTurn?: DivergenceTurn;
  readonly events: readonly CauseEvidence[];
}

/** One mechanism key and the number of this proposal's runs it acted in. */
export interface DossierActivity {
  readonly key: string;
  readonly runs: number;
}

/** One ranked harness improvement proposal. */
export interface DossierProposal {
  /** 1-based position after ranking. */
  readonly rank: number;
  readonly reason: AttributionReason;
  /** Harness-verdict failed runs with this reason. */
  readonly runs: number;
  /** `runs` over all failed runs of the cohort (0..1). */
  readonly shareOfFailed: number;
  /** Sum of the attributability weights of the runs (see {@link RANKING_RULE}). */
  readonly score: number;
  readonly confidence: Readonly<Record<CauseConfidence, number>>;
  /** Up to `evidenceLimit` runs, decisive first. */
  readonly evidence: readonly DossierEvidenceLink[];
  /** Trace signals that would have made these attributions decisive, de-duplicated. */
  readonly missing: readonly string[];
  /** Other reasons whose rule also matched in these runs, de-duplicated. */
  readonly alsoMatched: readonly AttributionReason[];
  /** Mechanisms that acted in these runs, most frequent first. */
  readonly activity: readonly DossierActivity[];
  /** The harness-improvement-loop steps that follow selecting this reason. */
  readonly nextStep: string;
}

/** What the dossier left out, and why. */
export interface DossierSummary {
  /** Runs in the cohort. */
  readonly runs: number;
  readonly notFailed: number;
  readonly failed: number;
  /** Failed runs with a harness verdict: the dossier's input. */
  readonly harnessFailed: number;
  /** Failed runs the dossier excluded, by verdict. */
  readonly excluded: { readonly model: number; readonly environment: number; readonly unattributed: number };
}

/** Output of {@link buildDossier}. */
export interface Dossier {
  readonly summary: DossierSummary;
  /** The ranking rule, so the order is reproducible. */
  readonly ranking: string;
  readonly proposals: readonly DossierProposal[];
  /** Proposals dropped by `top`. */
  readonly omittedProposals: number;
  /** Fixed honesty note: the dossier claims no lift. */
  readonly note: string;
}

const NOTE = "Counts and trace evidence only. No lift is claimed or implied; verify any fix with the before/after probe.";
const CONFIDENCE_ORDER: readonly CauseConfidence[] = ["decisive", "probable", "insufficient-trace"];

/** The loop steps that follow selecting `reason`. */
function nextStepFor(reason: AttributionReason): string {
  return `harness-improvement-loop: pin ${reason} with a scripted test, find the owner of the evidence anchor with \`bun run repo scope <file>\` and fix via that warden, then verify with packages/benchmarks/src/h3/verdict.ts`;
}

const uniqueSorted = <T extends string>(xs: readonly T[]): readonly T[] => [...new Set(xs)].sort((a, b) => a.localeCompare(b));

function proposalFor(reason: AttributionReason, runs: readonly CohortAttribution[], failed: number, evidenceLimit: number): Omit<DossierProposal, "rank"> {
  const confidence: Record<CauseConfidence, number> = { decisive: 0, probable: 0, "insufficient-trace": 0 };
  let score = 0;
  for (const r of runs) {
    confidence[r.attribution.confidence] += 1;
    score += ATTRIBUTABILITY_WEIGHT[r.attribution.confidence];
  }
  const evidence = [...runs]
    .sort(
      (a, b) =>
        CONFIDENCE_ORDER.indexOf(a.attribution.confidence) - CONFIDENCE_ORDER.indexOf(b.attribution.confidence) ||
        a.path.localeCompare(b.path) ||
        (a.runSegment?.index ?? 0) - (b.runSegment?.index ?? 0),
    )
    .slice(0, evidenceLimit)
    .map((r): DossierEvidenceLink => ({
      path: r.path,
      ...(r.runSegment !== undefined ? { runSegment: r.runSegment } : {}),
      runId: r.attribution.runId,
      confidence: r.attribution.confidence,
      ...(r.attribution.divergenceTurn !== undefined ? { divergenceTurn: r.attribution.divergenceTurn } : {}),
      events: r.attribution.evidence,
    }));
  return {
    reason,
    runs: runs.length,
    shareOfFailed: failed === 0 ? 0 : runs.length / failed,
    score,
    confidence,
    evidence,
    missing: uniqueSorted(runs.flatMap((r) => r.attribution.missing)),
    alsoMatched: uniqueSorted(runs.flatMap((r) => r.attribution.alsoMatched)),
    activity: tallyActivity(runs.map((r) => r.activity)).map(([key, n]) => ({ key, runs: n })),
    nextStep: nextStepFor(reason),
  };
}

/**
 * Build the dossier from an attributed cohort. Pure: no I/O.
 *
 * Only failed runs with verdict `harness` become proposals; model,
 * environment and unattributed failures are counted in `summary.excluded`.
 * Ranking: {@link RANKING_RULE}.
 */
export function buildDossier(cohort: readonly CohortAttribution[], opts: DossierBuildOpts = {}): Dossier {
  const evidenceLimit = opts.evidenceLimit ?? DEFAULT_EVIDENCE_LIMIT;
  const tally = tallyAttributions(cohort.map((c) => c.attribution));
  const failed = tally.total - tally.byVerdict["not-failed"];
  const byReason = new Map<AttributionReason, CohortAttribution[]>();
  for (const c of cohort) {
    if (c.attribution.verdict !== "harness") continue;
    byReason.set(c.attribution.reason, [...(byReason.get(c.attribution.reason) ?? []), c]);
  }
  const ranked = [...byReason.entries()]
    .map(([reason, runs]) => proposalFor(reason, runs, failed, evidenceLimit))
    .sort((a, b) => b.score - a.score || b.runs - a.runs || a.reason.localeCompare(b.reason));
  const kept = opts.top !== undefined ? ranked.slice(0, opts.top) : ranked;
  return {
    summary: {
      runs: tally.total,
      notFailed: tally.byVerdict["not-failed"],
      failed,
      harnessFailed: tally.byVerdict.harness,
      excluded: { model: tally.byVerdict.model, environment: tally.byVerdict.environment, unattributed: tally.byVerdict.unattributed },
    },
    ranking: RANKING_RULE,
    proposals: kept.map((p, i) => ({ rank: i + 1, ...p })),
    omittedProposals: ranked.length - kept.length,
    note: NOTE,
  };
}

/** Render a {@link Dossier} as markdown. */
export function renderDossierMarkdown(d: Dossier, label = "Harness improvement dossier"): string {
  const { summary: s } = d;
  const L: string[] = [
    `# ${label}`,
    "",
    `${s.runs} run(s), ${s.failed} failed: harness=${s.harnessFailed}, excluded model=${s.excluded.model} environment=${s.excluded.environment} unattributed=${s.excluded.unattributed}.`,
    `Ranking: ${d.ranking}.`,
    d.note,
    "",
  ];
  if (d.proposals.length === 0) {
    L.push("No harness-attributable failures.");
    return L.join("\n");
  }
  for (const p of d.proposals) {
    L.push(`## ${p.rank}. ${p.reason}`);
    L.push("");
    L.push(`- runs: ${p.runs} (${(100 * p.shareOfFailed).toFixed(0)}% of failed runs), score ${p.score}`);
    L.push(`- confidence: decisive=${p.confidence.decisive} probable=${p.confidence.probable} insufficient-trace=${p.confidence["insufficient-trace"]}`);
    if (p.alsoMatched.length > 0) L.push(`- also matched: ${p.alsoMatched.join(", ")}`);
    if (p.missing.length > 0) L.push(`- missing signals: ${p.missing.join(", ")}`);
    if (p.activity.length > 0) L.push(`- mechanisms that acted: ${p.activity.map((a) => `${a.key} (${a.runs})`).join(", ")}`);
    L.push("- evidence:");
    for (const e of p.evidence) {
      const seg = e.runSegment !== undefined ? ` segment ${e.runSegment.index}/${e.runSegment.count}` : "";
      const div = e.divergenceTurn !== undefined ? ` divergence iter=${e.divergenceTurn.iter} seq=${e.divergenceTurn.seq}` : "";
      L.push(`  - ${e.path}${seg} runId=${e.runId} [${e.confidence}]${div}`);
      for (const ev of e.events) L.push(`    - ${ev.eventKind}#${ev.seq}: ${ev.detail}`);
    }
    L.push(`- next step: ${p.nextStep}`);
    L.push("");
  }
  if (d.omittedProposals > 0) L.push(`(${d.omittedProposals} further proposal(s) omitted by --top)`);
  return L.join("\n").trimEnd();
}

/**
 * Run the `dossier` command.
 *
 * @param target A directory of traces; absent searches the default trace directories.
 * @throws TraceNotFoundError when `target` is not an existing directory.
 * @throws DiagnoseUsageError when `top` or `evidenceLimit` is not a positive integer.
 */
export async function dossierCommand(target: string | undefined, opts: DossierOpts = {}): Promise<void> {
  for (const [name, v] of [["top", opts.top], ["evidence-limit", opts.evidenceLimit]] as const) {
    if (v !== undefined && (!Number.isInteger(v) || v < 1)) {
      throw new DiagnoseUsageError({ message: `--${name} must be a positive integer, got ${String(v)}` });
    }
  }
  if (target !== undefined && !(existsSync(target) && statSync(target).isDirectory())) {
    throw new TraceNotFoundError({ message: `dossier needs a trace directory; not found or not a directory: ${target}` });
  }
  const dirs = target !== undefined ? [target] : candidateTraceDirs();
  const { files } = await loadCohort(dirs, { real: opts.real });
  const dossier = buildDossier(attributeCohort(files), opts);
  console.log(
    opts.json
      ? JSON.stringify({ dirs, ...(opts.real ? { real: true } : {}), ...dossier }, null, 2)
      : renderDossierMarkdown(dossier, `Harness improvement dossier: ${dirs.join(", ")}${opts.real ? " (real traces only)" : ""}`),
  );
}
