// H3 benchmark hygiene: deterministic held-out seed rotation (src/h3/task-sets.ts)
// and BTpS — billed tokens per solved task (src/h3/stats.ts, src/h3/verdict.ts).
import { describe, expect, it } from "bun:test"
import { HELD_OUT_SEED_BASE, rotateHeldOutSplit } from "../src/h3/task-sets.js"
import { computeBtps } from "../src/h3/stats.js"
import { compareTargeted } from "../src/h3/verdict.js"
import type { H3Cell } from "../src/h3/run-h3.js"

const cell = (
  tier: string,
  taskId: string,
  run: number,
  solved: boolean,
  reason: string,
  billedTokens: number | null = 100,
  tokens = billedTokens ?? 0,
): H3Cell & { reason: string } => ({
  cellId: `${tier}|${taskId}|${run}`,
  taskId,
  variant: "ra-default",
  tier,
  run,
  accuracy: solved ? 1 : 0,
  solved,
  status: solved ? "success" : "failure",
  inconclusive: false,
  tokens,
  billedTokens,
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

describe("rotateHeldOutSplit", () => {
  const pool = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10"]

  it("same seed produces the exact same disjoint split", () => {
    const a = rotateHeldOutSplit(pool, { seed: HELD_OUT_SEED_BASE, heldOutCount: 3 })
    const b = rotateHeldOutSplit(pool, { seed: HELD_OUT_SEED_BASE, heldOutCount: 3 })
    expect(a).toEqual(b)
    expect(a.seed).toBe(HELD_OUT_SEED_BASE)
    expect(a.heldOut).toHaveLength(3)
    expect(a.dev).toHaveLength(7)
    const heldSet = new Set(a.heldOut)
    for (const id of a.dev) expect(heldSet.has(id)).toBe(false)
    expect([...a.dev, ...a.heldOut].sort()).toEqual([...pool].sort())
  })

  it("different seeds rotate the held-out subset", () => {
    const a = rotateHeldOutSplit(pool, { seed: HELD_OUT_SEED_BASE, heldOutCount: 3 })
    const b = rotateHeldOutSplit(pool, { seed: HELD_OUT_SEED_BASE + 1000, heldOutCount: 3 })
    expect(a.heldOut).not.toEqual(b.heldOut)
    expect([...b.dev, ...b.heldOut].sort()).toEqual([...pool].sort())
  })

  it("does not mutate the input pool", () => {
    const snapshot = [...pool]
    rotateHeldOutSplit(pool, { seed: HELD_OUT_SEED_BASE + 7, heldOutCount: 4 })
    expect(pool).toEqual(snapshot)
  })

  it("preserves default unrotated pool when seed is undefined", () => {
    const split = rotateHeldOutSplit(pool, { heldOutCount: 3 })
    expect(split.seed).toBeUndefined()
    expect(split.dev).toEqual(pool)
    expect(split.heldOut).toEqual([])
  })

  it("supports heldOutFraction and clamps out-of-range counts cleanly", () => {
    const frac = rotateHeldOutSplit(pool, { seed: 9000, heldOutFraction: 0.3 })
    expect(frac.heldOut).toHaveLength(3)
    expect(frac.dev).toHaveLength(7)

    const zero = rotateHeldOutSplit(pool, { seed: 9000, heldOutCount: 0 })
    expect(zero.heldOut).toEqual([])
    expect(zero.dev).toHaveLength(pool.length)

    const all = rotateHeldOutSplit(pool, { seed: 9000, heldOutCount: 999 })
    expect(all.heldOut).toHaveLength(pool.length)
    expect(all.dev).toEqual([])

    const empty = rotateHeldOutSplit([], { seed: 9000, heldOutCount: 3 })
    expect(empty.heldOut).toEqual([])
    expect(empty.dev).toEqual([])
  })
})

describe("computeBtps", () => {
  it("computes totalBilledTokens / solvedCount across solved and unsolved runs", () => {
    const btps = computeBtps([
      { solved: true, billedTokens: 1000 },
      { solved: false, billedTokens: 500 },
      { solved: true, billedTokens: 1500 },
    ])
    expect(btps).toBe(1500)
  })

  it("falls back to positive raw tokens when billedTokens is null or undefined", () => {
    const btps = computeBtps([
      { solved: true, billedTokens: null, tokens: 800 },
      { solved: false, tokens: 400 },
    ])
    expect(btps).toBe(1200)
  })

  it("returns null when solvedCount === 0 (never Infinity or NaN)", () => {
    expect(computeBtps([
      { solved: false, billedTokens: 1000 },
      { solved: false, billedTokens: 2000 },
    ])).toBeNull()
  })

  it("returns null when no billed or positive raw tokens are available", () => {
    expect(computeBtps([
      { solved: true, billedTokens: null, tokens: 0 },
      { solved: true, billedTokens: undefined },
    ])).toBeNull()
  })

  it("returns null on empty input", () => {
    expect(computeBtps([])).toBeNull()
  })
})

describe("compareTargeted — additive BTpS field", () => {
  it("reports honest before/after btps without altering existing verdict decision", () => {
    const before = [
      cell("q", "rw-2", 0, true, "not-failed", 1000),
      cell("q", "rw-2", 1, false, "harness:false-veto", 500),
    ]
    const after = [
      cell("q", "rw-2", 0, true, "not-failed", 800),
      cell("q", "rw-2", 1, true, "not-failed", 800),
    ]
    const v = compareTargeted(before, after, "harness:false-veto", reasonOf, {
      of: () => new Set(["guard:fix_under_test:pass"]),
      mechanism: "fix_under_test",
    })
    expect(v.decision).toBe("fixed")
    expect(v.before.btps).toBe(1500)
    expect(v.after.btps).toBe(800)
    expect(v.rationale).toContain("BTpS 1500→800")
  })

  it("reports null btps when solved === 0 or billed tokens are unavailable", () => {
    const before = [cell("q", "rw-2", 0, false, "harness:false-veto", 1200)]
    const after = [cell("q", "rw-2", 0, true, "not-failed", null, 0)]
    const v = compareTargeted(before, after, "harness:false-veto", reasonOf)
    expect(v.before.btps).toBeNull()
    expect(v.after.btps).toBeNull()
    expect(v.rationale).not.toContain("NaN")
    expect(v.rationale).not.toContain("Infinity")
  })
})
