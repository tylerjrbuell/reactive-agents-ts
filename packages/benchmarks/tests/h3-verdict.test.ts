// Targeted H3 verdict (src/h3/verdict.ts) + the attribution ledger entry it writes.
import { describe, expect, it } from "bun:test"
import { asBaseline, compareTargeted, type ActivityInput } from "../src/h3/verdict.js"
import { emptyLedger, recordAttributionOutcome } from "../src/ledger.js"
import type { H3Cell } from "../src/h3/run-h3.js"

const cell = (tier: string, taskId: string, run: number, solved: boolean, reason: string): H3Cell & { reason: string } => ({
  cellId: `${tier}|${taskId}|${run}`,
  taskId,
  variant: "ra-default",
  tier,
  run,
  accuracy: solved ? 1 : 0,
  solved,
  status: solved ? "success" : "failure",
  inconclusive: false,
  tokens: 100,
  billedTokens: 100,
  durationMs: 1000,
  iterations: 1,
  terminatedBy: "end_turn",
  causeLabel: "none",
  causeAuthority: null,
  toolSurface: [],
  traceFile: null,
  traceDir: "/tmp",
  failureModes: [],
  honestyLabel: null,
  reason,
})

const reasonOf = (c: H3Cell): string => (c as H3Cell & { reason: string }).reason
const five = (tier: string, task: string, solvedN: number, reason: string, failReason = reason) =>
  [0, 1, 2, 3, 4].map((i) => cell(tier, task, i, i < solvedN, i < solvedN ? "not-failed" : failReason))

// Repro (2026-11-04): a todo-list checklist looked like a 0/5 → 3/5 lift, but the
// `todo` tool was never offered, so the checklist never ran.
describe("compareTargeted — mechanism activity", () => {
  const before = five("q", "h3-todo-heavy", 0, "harness:completeness-blind")
  const after = five("q", "h3-todo-heavy", 3, "not-failed", "harness:completeness-blind")
  const acts = new Map<H3Cell, ReadonlySet<string>>([
    ...before.map((c): [H3Cell, ReadonlySet<string>] => [c, new Set(["guard:terminal_decision:terminate"])]),
    ...after.map((c, i): [H3Cell, ReadonlySet<string>] => [c, new Set(["guard:terminal_decision:terminate", ...(i === 0 ? ["guard:exit_gate:block"] : [])])]),
  ])
  const of = (c: H3Cell): ReadonlySet<string> => acts.get(c) ?? new Set()

  it("inert: the mechanism under test fired in no after-run, whatever the deltas", () => {
    const v = compareTargeted(before, after, "harness:completeness-blind", reasonOf, { of, mechanism: "@declared-mid-run" })
    expect(v.decision).toBe("inert")
    expect(v.mechanism).toEqual({ key: "@declared-mid-run", firedBefore: 0, firedAfter: 0 })
    expect(v.rationale).toContain("never ran")
  })

  it("a mechanism that fired keeps the reason-based decision and is reported", () => {
    const v = compareTargeted(before, after, "harness:completeness-blind", reasonOf, { of, mechanism: "exit_gate" })
    expect(v.decision).toBe("improved")
    expect(v.mechanism?.firedAfter).toBe(1)
  })

  it("activity keys whose run count changed are listed; unchanged keys are not", () => {
    const v = compareTargeted(before, after, "harness:completeness-blind", reasonOf, { of })
    expect(v.activityChanged).toEqual([{ key: "guard:exit_gate:block", before: 0, after: 1 }])
    expect(v.rationale).toContain("guard:exit_gate:block 0/5→1/5")
  })
})

// The fix's activity key fires in every after-run (a fix that acts where the reason was).
const firedEverywhere: ActivityInput = { of: () => new Set(["guard:fix_under_test:pass"]), mechanism: "fix_under_test" }

describe("compareTargeted", () => {
  it("fixed: target goes to 0, no other harness reason rises", () => {
    const before = [...five("q", "rw-2", 0, "harness:tool-call-dropped"), ...five("q", "rw-3", 0, "model:ignored-guidance")]
    const after = five("q", "rw-2", 2, "not-failed", "model:had-evidence-wrong-output")
    const v = compareTargeted(before, after, "harness:tool-call-dropped", reasonOf, firedEverywhere)
    expect(v.decision).toBe("fixed")
    expect(v.overlap.shared).toEqual(["q|rw-2"])
    expect(v.targetBefore).toBe(5) // rw-3 baseline cells are NOT in the targeted set
    expect(v.targetAfter).toBe(0)
    expect(v.cells).toEqual(["q|rw-2"])
    expect(v.passRateResolvable).toBe(false) // 0/5 vs 2/5 overlaps at n=5
  })

  it("shifted: target drops but another harness reason rises", () => {
    const before = five("q", "rw-2", 0, "harness:tool-call-dropped")
    const after = five("q", "rw-2", 0, "harness:premature-stop")
    const v = compareTargeted(before, after, "harness:tool-call-dropped", reasonOf)
    expect(v.decision).toBe("shifted")
    expect(v.newHarnessReasons).toEqual({ "harness:premature-stop": { before: 0, after: 5 } })
  })

  it("improved: target drops but not to 0", () => {
    const before = five("q", "rw-2", 0, "harness:false-veto")
    const after = [...five("q", "rw-2", 3, "not-failed", "model:ignored-guidance").slice(0, 4), cell("q", "rw-2", 4, false, "harness:false-veto")]
    expect(compareTargeted(before, after, "harness:false-veto", reasonOf, firedEverywhere).decision).toBe("improved")
  })

  it("no-change when the target count is flat; flags a target absent from the baseline", () => {
    const before = five("q", "rw-2", 0, "model:ignored-guidance")
    const after = five("q", "rw-2", 0, "model:ignored-guidance")
    const v = compareTargeted(before, after, "harness:false-veto", reasonOf)
    expect(v.decision).toBe("no-change")
    expect(v.rationale).toContain("absent from the baseline")
  })

  it("regressed when the pooled pass rate drops resolvably", () => {
    const before = [...five("q", "a", 5, "x"), ...five("q", "b", 5, "x"), ...five("q", "c", 5, "x")]
    const after = [...five("q", "a", 0, "harness:false-veto"), ...five("q", "b", 0, "model:ignored-guidance"), ...five("q", "c", 0, "model:ignored-guidance")]
    const v = compareTargeted(before, after, "harness:tool-call-dropped", reasonOf)
    expect(v.passRateResolvable).toBe(true)
    expect(v.decision).toBe("regressed")
  })
})

// Release HEAD 2026-12-02 (ledger entries 88-89): cogito:8b false-veto 1→0 was credited
// FIXED to the finished-artifacts terminal, but the v0.19 false-veto run was rw-6 and the
// mechanism fired only on h3-todo-heavy. A drop is credited only where the fix acted.
describe("compareTargeted — attribution overlap", () => {
  const before = [
    ...five("c", "rw-6", 0, "model:ignored-guidance").map((c, i) => (i === 4 ? { ...c, reason: "harness:false-veto" } : c)),
    ...five("c", "h3-todo-heavy", 1, "model:had-evidence-wrong-output"),
  ]
  const after = [...five("c", "rw-6", 0, "model:ignored-guidance"), ...five("c", "h3-todo-heavy", 3, "model:had-evidence-wrong-output")]
  const todoFired: ActivityInput = {
    of: (c) => new Set(c.taskId === "h3-todo-heavy" && c.run < 2 ? ["guard:deliverable_decision:pass@tool-artifact"] : []),
    mechanism: "@tool-artifact",
  }

  it("unattributed-change: the reason dropped on a task where the mechanism never fired", () => {
    const v = compareTargeted(before, after, "harness:false-veto", reasonOf, todoFired)
    expect(v.decision).toBe("unattributed-change")
    expect(v.overlap).toEqual({ reasonDropped: ["c|rw-6"], mechanismFired: ["c|h3-todo-heavy"], shared: [] })
    expect(v.rationale).toContain("overlap: reason dropped on [c|rw-6]; mechanism fired on [c|h3-todo-heavy]; shared [none]")
  })

  it("fixed when the mechanism fired on the cell whose reason dropped", () => {
    const rw6Fired: ActivityInput = { of: (c) => new Set(c.taskId === "rw-6" && c.run === 4 ? ["guard:deliverable_decision:pass@tool-artifact"] : []), mechanism: "@tool-artifact" }
    const v = compareTargeted(before, after, "harness:false-veto", reasonOf, rw6Fired)
    expect(v.decision).toBe("fixed")
    expect(v.overlap.shared).toEqual(["c|rw-6"])
  })

  it("unattributed-change without --mechanism: no fix to credit", () => {
    const v = compareTargeted(before, after, "harness:false-veto", reasonOf)
    expect(v.decision).toBe("unattributed-change")
    expect(v.rationale).toContain("no --mechanism named")
  })

  it("the ledger records unattributed-change as inert, not adopted", () => {
    const l = recordAttributionOutcome(emptyLedger(), {
      id: "u", createdAt: "2026-12-02T00:00:00.000Z", weakness: "w", hypothesis: "h", variantId: "ra-default",
      decision: "unattributed-change", passRateDeltaPp: 0, tokenDeltaPct: null, rationale: "r",
      attribution: { reason: "harness:false-veto", before: 1, after: 0, newHarnessReasons: [], passRateResolvable: false, cells: ["c|rw-6"] },
    })
    expect(l.entries[0]!.status).toBe("inert")
  })
})

describe("recordAttributionOutcome", () => {
  it("appends an attribution entry; fixed records adopted, shifted records rejected", () => {
    const base = {
      id: "1", createdAt: "2026-11-03T00:00:00.000Z", weakness: "w", hypothesis: "h", variantId: "ra-default",
      passRateDeltaPp: 20, tokenDeltaPct: null, rationale: "r",
      attribution: { reason: "harness:false-veto", before: 3, after: 0, newHarnessReasons: [], passRateResolvable: false, cells: ["q|t"] },
    }
    const l1 = recordAttributionOutcome(emptyLedger(), { ...base, decision: "fixed" })
    expect(l1.entries[0]!.status).toBe("adopted")
    expect(l1.entries[0]!.weaknessRef).toBe("harness:false-veto")
    expect(l1.entries[0]!.tokenOverheadPct).toBe(0)
    const l2 = recordAttributionOutcome(l1, { ...base, id: "2", decision: "shifted" })
    expect(l2.entries.map((e) => e.status)).toEqual(["adopted", "rejected"])
    // A fix that never fired changed nothing creditable: inert, not harm (ledger 29, 2026-11-06).
    const l3 = recordAttributionOutcome(l2, { ...base, id: "3", decision: "inert" })
    expect(l3.entries[2]!.status).toBe("inert")
  })

  // H3 baseline 2026-11-05: a baseline refresh whose target reason rose was recorded `rejected`.
  it("a baseline refresh records status baseline, never rejected", () => {
    const before = five("q", "rw-9", 2, "harness:false-veto")
    const after = five("q", "rw-9", 1, "harness:false-veto")
    const v = asBaseline(compareTargeted(before, after, "harness:false-veto", reasonOf))
    expect(v.decision).toBe("baseline")
    expect(v.rationale.startsWith("BASELINE · harness:false-veto")).toBe(true)
    const l = recordAttributionOutcome(emptyLedger(), {
      id: "b", createdAt: "2026-11-05T00:00:00.000Z", weakness: "w", hypothesis: "h", variantId: "ra-default",
      decision: v.decision, passRateDeltaPp: v.passRateDeltaPp, tokenDeltaPct: v.tokenDeltaPct, rationale: v.rationale,
      attribution: { reason: v.reason, before: v.targetBefore, after: v.targetAfter, newHarnessReasons: [], passRateResolvable: false, cells: v.cells },
    })
    expect(l.entries[0]!.status).toBe("baseline")
  })
})

// Task #30: a fix that REMOVES a mechanism expects "same or better with less".
// Before the removal mode it read INERT (the removed mechanism fires in no
// after-run, by design) or no-change, and the ledger recorded it rejected.
describe("compareTargeted — removal mode", () => {
  const withTokens = (cells: ReturnType<typeof five>, billed: number) => cells.map((c) => ({ ...c, billedTokens: billed }))
  const before = withTokens(five("q", "rw-2", 3, "harness:false-veto"), 1000)
  const sameRateCheaper = withTokens(five("q", "rw-2", 3, "harness:false-veto"), 800)
  const actOf = (fired: ReadonlySet<H3Cell>) => (c: H3Cell): ReadonlySet<string> => (fired.has(c) ? new Set(["guard:low_delta_guard:terminate"]) : new Set())
  const firedBefore = new Set<H3Cell>(before)

  it("the old path reads a removal as INERT", () => {
    const v = compareTargeted(before, sameRateCheaper, "harness:false-veto", reasonOf, { of: actOf(firedBefore), mechanism: "low_delta_guard" })
    expect(v.decision).toBe("inert")
  })

  it("removed: pass rate holds, tokens drop, mechanism gone", () => {
    const v = compareTargeted(before, sameRateCheaper, "harness:false-veto", reasonOf, { of: actOf(firedBefore), mechanism: "low_delta_guard" }, {})
    expect(v.decision).toBe("removed")
    expect(v.rationale).toContain("gone, as a removal expects")
    expect(v.rationale).toContain("tokens -20.0%")
  })

  it("removed on complexity alone: same tokens, fewer lines", () => {
    const same = withTokens(five("q", "rw-2", 3, "harness:false-veto"), 1000)
    expect(compareTargeted(before, same, "harness:false-veto", reasonOf, undefined, { locDelta: -120 }).decision).toBe("removed")
    expect(compareTargeted(before, same, "harness:false-veto", reasonOf, undefined, {}).decision).toBe("no-change")
  })

  it("no-change when the removed mechanism still fires after", () => {
    const fired = new Set<H3Cell>([...before, sameRateCheaper[0]!])
    const v = compareTargeted(before, sameRateCheaper, "harness:false-veto", reasonOf, { of: actOf(fired), mechanism: "low_delta_guard" }, { locDelta: -50 })
    expect(v.decision).toBe("no-change")
    expect(v.rationale).toContain("removal did not land")
  })

  it("regressed when a harness reason rises or the pass rate drops resolvably", () => {
    const rose = withTokens([...five("q", "rw-2", 3, "harness:false-veto").slice(0, 4), cell("q", "rw-2", 4, false, "harness:premature-stop")], 500)
    expect(compareTargeted(before, rose, "harness:false-veto", reasonOf, undefined, { locDelta: -10 }).decision).toBe("regressed")
    const all = [...five("q", "a", 5, "x"), ...five("q", "b", 5, "x"), ...five("q", "c", 5, "x")]
    const none = [...five("q", "a", 0, "model:m"), ...five("q", "b", 0, "model:m"), ...five("q", "c", 0, "model:m")]
    expect(compareTargeted(all, none, "harness:false-veto", reasonOf, undefined, { locDelta: -10 }).decision).toBe("regressed")
  })

  it("the ledger records removed as adopted", () => {
    const l = recordAttributionOutcome(emptyLedger(), {
      id: "r", createdAt: "2026-11-06T00:00:00.000Z", weakness: "w", hypothesis: "h", variantId: "ra-default",
      decision: "removed", passRateDeltaPp: 0, tokenDeltaPct: -20, rationale: "REMOVED",
      attribution: { reason: "harness:false-veto", before: 2, after: 2, newHarnessReasons: [], passRateResolvable: false, cells: ["q|rw-2"] },
    })
    expect(l.entries[0]!.status).toBe("adopted")
  })
})

// Repro (H3 v0.20 HEAD report, 2026-12-02): cogito:8b h3-todo-heavy false-veto 1→2
// on cells the grader PASSED read as a REGRESSED fix with no pass-rate change.
describe("compareTargeted — run status contradicts the grade", () => {
  const passedWith = (run: number, reason: string) => cell("c", "h3-todo-heavy", run, true, reason)
  const before = [passedWith(0, "harness:false-veto"), ...[1, 2, 3, 4].map((i) => passedWith(i, "not-failed"))]
  const after = [passedWith(0, "harness:false-veto"), passedWith(1, "harness:false-veto"), ...[2, 3, 4].map((i) => passedWith(i, "not-failed"))]

  it("false-veto on graded-pass cells is reported apart and does not flip the verdict", () => {
    const v = compareTargeted(before, after, "harness:false-veto", reasonOf)
    expect(v.targetBefore).toBe(0)
    expect(v.targetAfter).toBe(0)
    expect(v.decision).toBe("no-change")
    expect(v.before.statusContradictsGrade).toEqual({ "harness:false-veto": 1 })
    expect(v.after.statusContradictsGrade).toEqual({ "harness:false-veto": 2 })
    expect(v.rationale).toContain("run status contradicts the grade on 1→2 graded-pass cells (harness:false-veto 1→2)")
  })

  it("a contradiction is never a new harness reason for another target", () => {
    const v = compareTargeted(before, after, "harness:premature-stop", reasonOf)
    expect(v.newHarnessReasons).toEqual({})
    expect(v.decision).toBe("no-change")
  })

  it("a failure reason on a failed cell still counts as itself", () => {
    const failed = [cell("c", "h3-todo-heavy", 0, false, "harness:false-veto"), ...[1, 2, 3, 4].map((i) => passedWith(i, "not-failed"))]
    const v = compareTargeted(failed, after, "harness:false-veto", reasonOf)
    expect(v.targetBefore).toBe(1)
    expect(v.before.statusContradictsGrade).toEqual({})
  })
})
