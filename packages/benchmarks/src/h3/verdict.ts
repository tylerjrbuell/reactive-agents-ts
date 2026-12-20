// File: src/h3/verdict.ts — one decisive verdict for a targeted H3 rerun.
//
//   bun run src/h3/verdict.ts --before <a.json,...> --after <b.json,...> --reason harness:<r> \
//     [--mechanism <activity key or fragment>] [--json] [--baseline] [--removal [--loc-delta -N]] [--all-tasks] \
//     [--ledger <path> --weakness "<text>" --hypothesis "<text>"]
//
// `--baseline` records a baseline refresh: the after-arm becomes the new
// before-point, decision `baseline` (exit 0), never `rejected`.
//
// Legacy and pilot tasks (`task-sets.ts`: rw-7, h3p-*) are dropped from both
// arms and named on stderr; `--all-tasks` reads them (the pre-2026-12-02 read).
//
// `--removal` declares the fix a REMOVAL (a mechanism or code path deleted).
// The expected outcome is "same or better with less", not "the reason drops",
// and the removed mechanism firing in zero after-runs is the point, not `inert`.
// Decision `removed` (exit 0, ledger `adopted`) when the pass rate holds within
// noise, no harness reason rises (the targeted one included), the mechanism (if
// named) no longer fires, and billed tokens drop or `--loc-delta` is negative.
//
// Compares the SAME (tier, task) cells before and after a fix. `before` is
// restricted to the cells present in `after`, so a targeted rerun of 2 cells is
// compared against those 2 cells of the baseline, not the whole suite.
//
// Success metric (decisive, zero extra tokens): the targeted harness reason's
// run count drops, and no other `harness:*` reason rises (else `shifted`: the
// runs now fail on a different harness defect). Exit 0 only on fixed/improved
// (and removed / baseline in their modes).
// The pass-rate claim is read per tier with the lift gate's own paired-by-task
// estimator (`paired.ts`, on graded accuracy where cells carry it) plus a
// per-task Holm-corrected Fisher exact test: a regression is RESOLVABLE when the
// 95% band on the mean lift is cleared OR one task collapsed significantly.
// Exact McNemar b/c (run-paired) is printed beside it. Pooled Wilson intervals
// (disjoint-only) were the old rule and missed a -24pp gate rejection (audit 03 D1).
// Attribution is recomputed from each cell's trace (`attributeFailure`), so a
// fix to the attribution rules themselves re-scores old traces too.
//
// A cell the grader passed (`solved`) whose trace still names a failure reason
// (`harness:false-veto`: finished work reported as failure) is counted apart, as
// "run status contradicts the grade". It never counts toward the targeted or a
// new harness reason, so a run-status defect cannot flip a pass-rate verdict.
//
// Mechanism activity (`mechanismActivity`, same traces) answers "did the change
// run at all?". The verdict always lists the activity keys whose run count
// changed. With `--mechanism`, it counts the after-runs in which that mechanism
// fired; zero is `inert`: nothing that changed can be credited to it.
//
// Overlap (2026-12-02, release-head ledger entries 88-89): a drop is credited
// to the fix only where the fix acted. `fixed` / `improved` need at least one
// (tier, task) cell where the target reason dropped AND the mechanism fired in
// one of that cell's after-runs. Otherwise the decision is `unattributed-change`
// (the drop happened on tasks the mechanism never touched, or no `--mechanism`
// was named). The rationale prints the drop cells, the fired cells and their
// overlap.
import {
  attributeFailure,
  compareActivity,
  loadTrace,
  mechanismActivity,
  runsWithMechanism,
  type ActivityDelta,
  type MechanismActivity,
} from "@reactive-agents/trace"
import {
  loadLedger,
  recordAttributionOutcome,
  saveLedger,
  type AttributionDecision,
} from "../ledger.js"
import { isMeasured, tracedTokensOf } from "./report.js"
import { describePaired, pairedRead, taskKeyOf, type PairedRead } from "./paired.js"
import type { H3Cell } from "./run-h3.js"
import { readH3Results } from "./results-paths.js"
import { warnMixedSha } from "../bench-checkout.js"
import { computeBtps, wilson } from "./stats.js"
import { liftCells } from "./task-sets.js"

/** Label used for a measured cell with no trace on disk (timeout, pruned trace). */
export const NO_TRACE = "no-trace"

/** Pooled summary of one arm over the targeted cells. */
export interface ArmSummary {
  readonly n: number
  readonly solved: number
  readonly rate: number
  readonly ci: { readonly lo: number; readonly hi: number }
  /** Mean billed tokens over measured cells with a token figure, timed-out cells included (recovered from their trace); null when none has one. */
  readonly meanBilledTokens: number | null
  /** Billed tokens per solved task (`totalBilledTokens / solved`); null when `solved === 0` or no cell has a token figure. */
  readonly btps: number | null
  /** Measured cells that ended in an execution timeout. */
  readonly timeouts: number
  /** Measured cells with no token figure at all (excluded from the mean, so the mean is NOT cost-complete when > 0). */
  readonly tokenUnknown: number
  /**
   * Attribution reason → run count (includes `not-failed` and `no-trace`). A
   * graded-pass cell whose trace still names a failure reason counts here as
   * {@link STATUS_CONTRADICTS_GRADE}, never under that reason.
   */
  readonly reasons: Readonly<Record<string, number>>
  /**
   * Graded-pass (solved) cells whose run status says failure: attribution
   * reason → run count. Kept apart so a run-status defect on work the grader
   * passed (`harness:false-veto`) cannot flip a pass-rate verdict.
   */
  readonly statusContradictsGrade: Readonly<Record<string, number>>
}

/** Reason bucket for a solved cell whose run status says it failed (see {@link ArmSummary.statusContradictsGrade}). */
export const STATUS_CONTRADICTS_GRADE = "status-contradicts-grade"

/** Output of {@link compareTargeted}. */
export interface TargetedVerdict {
  readonly reason: string
  /** Targeted cells, `tier|taskId`. */
  readonly cells: readonly string[]
  readonly before: ArmSummary
  readonly after: ArmSummary
  readonly targetBefore: number
  readonly targetAfter: number
  /** Other `harness:*` reasons whose count rose, with before/after counts. */
  readonly newHarnessReasons: Readonly<Record<string, { readonly before: number; readonly after: number }>>
  /** Pooled solved-rate delta (context only; the decision reads {@link paired}). */
  readonly passRateDeltaPp: number
  /** The paired read resolved a regression or a gain (the gate's paired-by-task estimator + per-task Holm-Fisher). */
  readonly passRateResolvable: boolean
  /** Per-tier paired-by-task read on graded accuracy where available (audit 03 D1). */
  readonly paired: PairedRead
  readonly tokenDeltaPct: number | null
  /** Activity keys whose run count changed between the arms, largest change first. */
  readonly activityChanged: readonly ActivityDelta[]
  /** Present with `--mechanism`: after-runs in which it fired, of `after.n`. */
  readonly mechanism?: { readonly key: string; readonly firedAfter: number; readonly firedBefore: number }
  /** Where the target reason dropped vs where the mechanism acted; see {@link AttributionOverlap}. */
  readonly overlap: AttributionOverlap
  readonly decision: AttributionDecision
  readonly rationale: string
}

/**
 * Per-cell attribution overlap, keys `tier|taskId`. A reason drop is credited
 * to the fix only on {@link shared} cells: the reason dropped there and the
 * mechanism fired in at least one of that cell's after-runs.
 */
export interface AttributionOverlap {
  /** Cells whose target-reason run count fell (before > after). */
  readonly reasonDropped: readonly string[]
  /** Cells with an after-run in which the mechanism fired (empty without `--mechanism`). */
  readonly mechanismFired: readonly string[]
  /** Intersection of the two. */
  readonly shared: readonly string[]
}

/** Activity inputs for {@link compareTargeted}. */
export interface ActivityInput {
  /** Activity of a measured cell (empty when it has no trace). */
  readonly of: (c: H3Cell) => MechanismActivity
  /** The mechanism under test (an activity key or fragment). */
  readonly mechanism?: string
}

const NO_ACTIVITY: ActivityInput = { of: () => new Set() }

/** Declares the fix under test a removal (`--removal`); see the file header. */
export interface RemovalInput {
  /** Net source lines changed by the removal (negative = less code); optional complexity evidence. */
  readonly locDelta?: number
}

const cellKey = (c: H3Cell): string => `${c.tier}|${taskKeyOf(c)}`

/** Billed tokens of a cell; raw tokens when billing was unreported; null when the cell has no figure (never 0). */
const tokensOfCell = (c: H3Cell): number | null => c.billedTokens ?? (c.tokens > 0 ? c.tokens : null)

function summarize(cells: readonly H3Cell[], reasonOf: (c: H3Cell) => string): ArmSummary {
  const measured = cells.filter(isMeasured)
  const solved = measured.filter((c) => c.solved).length
  const reasons: Record<string, number> = {}
  const statusContradictsGrade: Record<string, number> = {}
  for (const c of measured) {
    const r = reasonOf(c)
    // The grader passed the work, the trace says the run failed: that is a run-status
    // defect, not a failed cell (H3 v0.20 HEAD report 2026-12-02: cogito false-veto 1→2
    // on graded-pass cells read as a REGRESSED fix).
    const contradicts = c.solved && r !== "not-failed" && r !== NO_TRACE
    if (contradicts) statusContradictsGrade[r] = (statusContradictsGrade[r] ?? 0) + 1
    const bucket = contradicts ? STATUS_CONTRADICTS_GRADE : r
    reasons[bucket] = (reasons[bucket] ?? 0) + 1
  }
  // Timed-out cells stay in the token mean (their spend is real; dropping them made an arm
  // with more timeouts look cheaper). Cells with no recoverable figure are counted, not zeroed.
  const billed = measured.flatMap((c) => {
    const t = tokensOfCell(c)
    return t === null ? [] : [t]
  })
  return {
    n: measured.length,
    solved,
    rate: measured.length ? solved / measured.length : 0,
    ci: wilson(solved, measured.length),
    meanBilledTokens: billed.length ? billed.reduce((a, b) => a + b, 0) / billed.length : null,
    btps: computeBtps(measured),
    timeouts: measured.filter((c) => c.error === "execution-timeout").length,
    tokenUnknown: measured.length - billed.length,
    reasons,
    statusContradictsGrade,
  }
}

/** Runs per cell key that carry `reason` (graded-pass cells excluded, as in {@link summarize}). */
function reasonRunsByCell(cells: readonly H3Cell[], reason: string, reasonOf: (c: H3Cell) => string): Map<string, number> {
  const out = new Map<string, number>()
  for (const c of cells.filter(isMeasured)) {
    if (c.solved || reasonOf(c) !== reason) continue
    out.set(cellKey(c), (out.get(cellKey(c)) ?? 0) + 1)
  }
  return out
}

/** Where the target reason dropped, where the mechanism fired (after-runs), and the overlap. */
export function attributionOverlap(
  before: readonly H3Cell[],
  after: readonly H3Cell[],
  reason: string,
  reasonOf: (c: H3Cell) => string,
  activity: ActivityInput,
): AttributionOverlap {
  const b = reasonRunsByCell(before, reason, reasonOf)
  const a = reasonRunsByCell(after, reason, reasonOf)
  const reasonDropped = [...b.keys()].filter((k) => (a.get(k) ?? 0) < (b.get(k) ?? 0)).sort()
  const mech = activity.mechanism
  const mechanismFired =
    mech === undefined
      ? []
      : [...new Set(after.filter(isMeasured).filter((c) => runsWithMechanism([activity.of(c)], mech) > 0).map(cellKey))].sort()
  const fired = new Set(mechanismFired)
  return { reasonDropped, mechanismFired, shared: reasonDropped.filter((k) => fired.has(k)) }
}

const sumOf = (r: Readonly<Record<string, number>>): number => Object.values(r).reduce((x, y) => x + y, 0)

/** `; run status contradicts the grade on 1→2 graded-pass cells (harness:false-veto 1→2)`, or "" when none. */
function contradictionNote(b: ArmSummary, a: ArmSummary): string {
  const before = sumOf(b.statusContradictsGrade)
  const after = sumOf(a.statusContradictsGrade)
  if (before + after === 0) return ""
  const byReason = [...new Set([...Object.keys(b.statusContradictsGrade), ...Object.keys(a.statusContradictsGrade)])]
    .sort()
    .map((r) => `${r} ${b.statusContradictsGrade[r] ?? 0}→${a.statusContradictsGrade[r] ?? 0}`)
  return `; run status contradicts the grade on ${before}→${after} graded-pass cells (${byReason.join(", ")})`
}

/**
 * Pure verdict over two cell sets. `reasonOf` returns the attribution reason of
 * a measured cell (or {@link NO_TRACE}); the CLI computes it from the traces.
 */
export function compareTargeted(
  beforeAll: readonly H3Cell[],
  after: readonly H3Cell[],
  reason: string,
  reasonOf: (c: H3Cell) => string,
  activity: ActivityInput = NO_ACTIVITY,
  removal?: RemovalInput,
): TargetedVerdict {
  const keys = new Set(after.map(cellKey))
  const before = beforeAll.filter((c) => keys.has(cellKey(c)))
  const actBefore = before.filter(isMeasured).map(activity.of)
  const actAfter = after.filter(isMeasured).map(activity.of)
  const activityChanged = compareActivity(actBefore, actAfter).changed
  const mechanism =
    activity.mechanism === undefined
      ? undefined
      : {
          key: activity.mechanism,
          firedBefore: runsWithMechanism(actBefore, activity.mechanism),
          firedAfter: runsWithMechanism(actAfter, activity.mechanism),
        }
  const b = summarize(before, reasonOf)
  const a = summarize(after, reasonOf)
  const targetBefore = b.reasons[reason] ?? 0
  const targetAfter = a.reasons[reason] ?? 0

  const newHarnessReasons: Record<string, { before: number; after: number }> = {}
  for (const [r, n] of Object.entries(a.reasons)) {
    if (r === reason || !r.startsWith("harness:")) continue
    const was = b.reasons[r] ?? 0
    if (n > was) newHarnessReasons[r] = { before: was, after: n }
  }

  const passRateDeltaPp = (a.rate - b.rate) * 100
  // The decision reads the gate's paired-by-task estimator (plus per-task Holm-Fisher),
  // NOT disjoint pooled Wilson intervals, which needed ~22-25pp and called a lever the
  // gate rejected "within noise" (audit 03 D1).
  const paired = pairedRead(before, after)
  const passRateResolvable = paired.resolvable
  const tokenDeltaPct =
    a.meanBilledTokens != null && b.meanBilledTokens != null && b.meanBilledTokens > 0
      ? ((a.meanBilledTokens - b.meanBilledTokens) / b.meanBilledTokens) * 100
      : null

  const regressedNew = Object.keys(newHarnessReasons).length > 0
  const regressedRate = paired.resolvableDown
  const dropped = targetAfter < targetBefore
  const inert = removal === undefined && mechanism !== undefined && mechanism.firedAfter === 0
  // Removal: "less" is billed tokens down or fewer source lines; the removed mechanism must be gone.
  const stillFires = removal !== undefined && mechanism !== undefined && mechanism.firedAfter > 0
  const less =
    (tokenDeltaPct !== null && tokenDeltaPct < 0) || (removal?.locDelta !== undefined && removal.locDelta < 0)
  const overlap = attributionOverlap(before, after, reason, reasonOf, activity)
  const reasonDecision: AttributionDecision =
    removal !== undefined
      ? regressedRate || regressedNew || targetAfter > targetBefore
        ? "regressed"
        : !stillFires && less
          ? "removed"
          : "no-change"
      : inert
        ? "inert"
        : regressedRate || targetAfter > targetBefore
          ? "regressed"
          : dropped && regressedNew
            ? "shifted"
            : dropped && targetAfter === 0
              ? "fixed"
              : dropped
                ? "improved"
                : "no-change"
  // Credit a drop only where the fix acted (release-head ledger entries 88-89 credited
  // drops on tasks the mechanism never touched).
  const unattributed = (reasonDecision === "fixed" || reasonDecision === "improved") && overlap.shared.length === 0
  const decision: AttributionDecision = unattributed ? "unattributed-change" : reasonDecision

  const timeoutNote = a.timeouts + b.timeouts > 0 ? `; timeouts ${b.timeouts}→${a.timeouts}` : ""
  const unknownNote = a.tokenUnknown + b.tokenUnknown > 0 ? `; tokens unknown for ${b.tokenUnknown}+${a.tokenUnknown} cells (mean not cost-complete)` : ""
  const fmtBtps = (x: number | null): string => (x === null ? "n/a" : String(Math.round(x)))
  const btpsNote = b.btps !== null || a.btps !== null ? `; BTpS ${fmtBtps(b.btps)}→${fmtBtps(a.btps)}` : ""
  const rate = `pass ${b.solved}/${b.n} → ${a.solved}/${a.n} (pooled ${passRateDeltaPp >= 0 ? "+" : ""}${passRateDeltaPp.toFixed(0)}pp; ${describePaired(paired)})${btpsNote}${timeoutNote}${unknownNote}`
  const extra = regressedNew
    ? `; new harness reasons: ${Object.entries(newHarnessReasons).map(([r, v]) => `${r} ${v.before}→${v.after}`).join(", ")}`
    : ""
  const onPassedOnly = (b.statusContradictsGrade[reason] ?? 0) + (a.statusContradictsGrade[reason] ?? 0) > 0
  const missing =
    targetBefore === 0
      ? onPassedOnly
        ? `; ${reason} absent from the baseline's failed cells (it occurs on graded-pass cells: see run status contradicts the grade)`
        : `; ${reason} absent from the baseline cells (wrong target?)`
      : ""
  const contradiction = contradictionNote(b, a)
  const firedNote = inert
    ? " (never ran: no delta is creditable to it)"
    : stillFires
      ? " (still fires: the removal did not land)"
      : removal !== undefined && mechanism !== undefined
        ? " (gone, as a removal expects)"
        : ""
  const fired = mechanism
    ? ` · mechanism ${mechanism.key} fired ${mechanism.firedBefore}/${b.n} → ${mechanism.firedAfter}/${a.n}${firedNote}`
    : ""
  const removalNote =
    removal === undefined
      ? ""
      : ` · removal: tokens ${tokenDeltaPct === null ? "unbilled" : `${tokenDeltaPct >= 0 ? "+" : ""}${tokenDeltaPct.toFixed(1)}%`}, loc ${removal.locDelta ?? "n/a"}${less ? "" : " (nothing got smaller)"}`
  const changedKeys = activityChanged.slice(0, 6).map((d) => `${d.key} ${d.before}/${b.n}→${d.after}/${a.n}`)
  const act = changedKeys.length > 0 ? `\n  activity changed: ${changedKeys.join("; ")}` : "\n  activity changed: none"
  // A removal does not need its reason in the baseline: the claim is "same or better with less".
  const missingNote = removal === undefined ? missing : ""
  const list = (ks: readonly string[]): string => (ks.length === 0 ? "none" : ks.join(", "))
  const overlapNote =
    removal !== undefined || !dropped
      ? ""
      : mechanism === undefined
        ? `\n  overlap: reason dropped on [${list(overlap.reasonDropped)}]; no --mechanism named, so the drop is not credited to a fix`
        : `\n  overlap: reason dropped on [${list(overlap.reasonDropped)}]; mechanism fired on [${list(overlap.mechanismFired)}]; shared [${list(overlap.shared)}]${unattributed ? " (no shared cell: the drop is not credited to the fix)" : ""}`
  const rationale = `${decision.toUpperCase()} · ${reason} ${targetBefore}→${targetAfter} · ${rate}${fired}${removalNote}${extra}${missingNote}${contradiction}${overlapNote}${act}`

  return {
    reason,
    cells: [...keys].sort(),
    before: b,
    after: a,
    targetBefore,
    targetAfter,
    newHarnessReasons,
    passRateDeltaPp,
    passRateResolvable,
    paired,
    tokenDeltaPct,
    activityChanged,
    ...(mechanism ? { mechanism } : {}),
    overlap,
    decision,
    rationale,
  }
}

/**
 * Re-label a comparison as a baseline refresh (`--baseline`): the counts and
 * rationale are kept for the record, the decision is `baseline`, so the
 * ledger records a new before-point instead of a rejected fix.
 */
export function asBaseline(v: TargetedVerdict): TargetedVerdict {
  return { ...v, decision: "baseline", rationale: `BASELINE · ${v.rationale.slice(v.rationale.indexOf("·") + 2)}` }
}

/** Mechanism activity per cell, read from its trace (zero tokens; empty without a trace). */
export async function activityFromTraces(cells: readonly H3Cell[]): Promise<Map<H3Cell, MechanismActivity>> {
  const out = new Map<H3Cell, MechanismActivity>()
  for (const c of cells) {
    const act: MechanismActivity = c.traceFile
      ? await loadTrace(c.traceFile).then(mechanismActivity, () => new Set<string>())
      : new Set<string>()
    out.set(c, act)
  }
  return out
}

/** Attribution reason per cell, read from its trace (zero tokens). */
export async function reasonsFromTraces(cells: readonly H3Cell[]): Promise<Map<H3Cell, string>> {
  const out = new Map<H3Cell, string>()
  for (const c of cells) {
    if (!c.traceFile) {
      out.set(c, NO_TRACE)
      continue
    }
    const r: string = await loadTrace(c.traceFile).then(
      (t) => attributeFailure(t).reason,
      () => NO_TRACE,
    )
    out.set(c, r)
  }
  return out
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/**
 * Results recorded before 2026-11-18 carry tokens=0 / billed=null for timed-out
 * cells (the run never returned). Fill them from the cell's partial trace so the
 * token mean includes the spend; a cell with a figure, or no trace, is untouched.
 */
export function withRecoveredTokens(cells: readonly H3Cell[], traced: (file: string | null) => { tokens: number; billed: number } | null = tracedTokensOf): H3Cell[] {
  return cells.map((c) => {
    if (c.billedTokens != null || c.tokens > 0 || !isMeasured(c)) return c
    const t = traced(c.traceFile)
    return t ? { ...c, tokens: t.tokens, billedTokens: t.billed } : c
  })
}

/** Cells of the results files; legacy and pilot tasks dropped unless `--all-tasks` (task-sets.ts). */
const cellsOf = (files: string): H3Cell[] => {
  const all = files
    .split(",")
    .filter((f) => f.length > 0)
    .flatMap((f) => readH3Results(f).cells)
  if (process.argv.includes("--all-tasks")) return withRecoveredTokens(all)
  const { kept, dropped } = liftCells(all)
  if (dropped.length > 0) console.error(`[verdict] outside the lift math (legacy/pilot, task-sets.ts), not read: ${dropped.join(", ")}; --all-tasks reads them`)
  return withRecoveredTokens(kept)
}

if (import.meta.main) {
  const beforeArg = arg("before")
  const afterArg = arg("after")
  const reason = arg("reason")
  if (!beforeArg || !afterArg || !reason) {
    console.error(
      "usage: --before <results.json,...> --after <results.json,...> --reason harness:<r> [--mechanism <key>] [--json] [--baseline] [--removal [--loc-delta -N]] [--all-tasks] [--ledger <path> --weakness <t> --hypothesis <t>]",
    )
    process.exit(2)
  }
  // Cells from more than one commit: name them and say whether the behavior code differs.
  warnMixedSha([...beforeArg.split(","), ...afterArg.split(",")], "verdict", readH3Results)
  const before = cellsOf(beforeArg)
  const after = cellsOf(afterArg)
  const reasons = await reasonsFromTraces([...before, ...after])
  const activity = await activityFromTraces([...before, ...after])
  const mechanismArg = arg("mechanism")
  const locArg = arg("loc-delta")
  const removal: RemovalInput | undefined = process.argv.includes("--removal")
    ? locArg !== undefined && Number.isFinite(Number(locArg)) ? { locDelta: Number(locArg) } : {}
    : undefined
  const compared = compareTargeted(
    before,
    after,
    reason,
    (c) => reasons.get(c) ?? NO_TRACE,
    {
      of: (c) => activity.get(c) ?? new Set<string>(),
      ...(mechanismArg ? { mechanism: mechanismArg } : {}),
    },
    removal,
  )
  // A baseline refresh measures the new before-point; it is never a fix under test.
  const v: TargetedVerdict = process.argv.includes("--baseline") ? asBaseline(compared) : compared
  console.log(process.argv.includes("--json") ? JSON.stringify(v, null, 2) : v.rationale)

  const ledgerPath = arg("ledger")
  if (ledgerPath) {
    const ledger = await loadLedger(ledgerPath)
    const updated = recordAttributionOutcome(ledger, {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      weakness: arg("weakness") ?? reason,
      hypothesis: arg("hypothesis") ?? "(not given)",
      variantId: after[0]?.variant ?? "ra-default",
      decision: v.decision,
      passRateDeltaPp: v.passRateDeltaPp,
      tokenDeltaPct: v.tokenDeltaPct,
      rationale: v.rationale,
      attribution: {
        reason,
        before: v.targetBefore,
        after: v.targetAfter,
        newHarnessReasons: Object.keys(v.newHarnessReasons),
        passRateResolvable: v.passRateResolvable,
        cells: v.cells,
      },
    })
    await saveLedger(ledgerPath, updated)
    console.error(`[verdict] recorded to ${ledgerPath} (${updated.entries.length} entries)`)
  }
  // 0 = success (fixed / improved / removed / baseline recorded); 1 = anything else, so a script can gate on it.
  const ok: readonly AttributionDecision[] = ["fixed", "improved", "removed", "baseline"]
  process.exit(ok.includes(v.decision) ? 0 : 1)
}
