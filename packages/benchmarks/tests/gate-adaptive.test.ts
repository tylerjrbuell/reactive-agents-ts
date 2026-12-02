// Run: bun run repo test packages/benchmarks/tests/gate-adaptive.test.ts
//
// Adaptive lift gate (decision 2026-12-02, adaptive default-on): one test per
// verdict path, on synthetic H3 cells. Activity is injected per cell (no traces).
import { describe, expect, it } from "bun:test"
import { evaluateAdaptiveGate, parseForkPairs, type ForkPair } from "../src/gate/adaptive.js"
import { withModelFacts } from "../src/gate/adaptive-cli.js"
import { emptyLedger, recordGateOutcome } from "../src/ledger.js"
import type { H3Cell } from "../src/h3/run-h3.js"

const KEY = "guard:stall_deliverable:redirect"

interface CellSpec {
  readonly tier: string
  readonly task: string
  readonly run: number
  readonly solved: boolean
  readonly seed?: number
  readonly modelCalls?: number
  readonly billed?: number
  readonly wallMs?: number
  readonly endStatus?: string
}

const cell = (s: CellSpec): H3Cell => ({
  cellId: `${s.tier}|${s.task}|${s.run}`,
  taskId: s.task,
  variant: "ra-default",
  tier: s.tier,
  run: s.run,
  accuracy: s.solved ? 1 : 0,
  solved: s.solved,
  status: "completed",
  inconclusive: false,
  tokens: s.billed ?? 1000,
  billedTokens: s.billed ?? 1000,
  durationMs: 10_000,
  iterations: 3,
  terminatedBy: "end_turn",
  causeLabel: "none",
  causeAuthority: null,
  toolSurface: [],
  traceFile: null,
  traceDir: "/tmp/x",
  failureModes: [],
  honestyLabel: null,
  modelCalls: s.modelCalls ?? 6,
  modelWallMs: s.wallMs ?? 8_000,
  ...(s.seed !== undefined ? { seed: s.seed } : {}),
  ...(s.endStatus !== undefined ? { endStatus: s.endStatus } : {}),
})

/** k seeded runs of one (tier, task), each solved per `solved(run)`. */
const runs = (tier: string, task: string, k: number, solved: (r: number) => boolean, extra: Partial<CellSpec> = {}): H3Cell[] =>
  Array.from({ length: k }, (_, r) => cell({ tier, task, run: r, solved: solved(r), seed: 1000 + r, ...extra }))

/** Arm builder: candidate cells listed in `fired` carry the activity key. */
function gate(baseline: H3Cell[], candidate: H3Cell[], fired: readonly H3Cell[], forkPairs?: ForkPair[], reviewedHarmCells?: string[]) {
  const on = new Set(fired)
  return evaluateAdaptiveGate({
    baseline,
    candidate,
    mechanism: "stall_deliverable",
    activityOf: (c) => (on.has(c) ? new Set([KEY]) : new Set<string>()),
    ...(forkPairs ? { forkPairs } : {}),
    ...(reviewedHarmCells ? { reviewedHarmCells } : {}),
  })
}

const all = (_r: number): boolean => true
const none = (_r: number): boolean => false

/** An inactive tier where both arms are seeded and identical. */
const untouchedTier = (): { base: H3Cell[]; cand: H3Cell[] } => ({
  base: [...runs("big", "t1", 5, all), ...runs("big", "t2", 5, (r) => r % 2 === 0)],
  cand: [...runs("big", "t1", 5, all), ...runs("big", "t2", 5, (r) => r % 2 === 0)],
})

const fork = (tier: string, verdict: ForkPair["verdict"], i: number): ForkPair => ({
  cellId: `${tier}|t1|${i}`,
  tier,
  activation: KEY,
  mech: "stall_deliverable",
  strict: true,
  lenient: true,
  verdict,
})

describe("adaptive lift gate", () => {
  it("INERT: no tier activates; seeded arms identical, every tier reported untouched", () => {
    const { base, cand } = untouchedTier()
    const v = gate(base, cand, [])
    expect(v.decision).toBe("inert")
    expect(v.perTier.every((t) => t.state === "inactive" && t.equivalence?.equivalent === true)).toBe(true)
    expect(v.rationale).toContain("untouched")
  })

  it("DEFAULT-ON-ADAPTIVE: accuracy lift on the active tier, the other tier untouched", () => {
    const u = untouchedTier()
    const baseSmall = [...runs("small", "t1", 5, none), ...runs("small", "t2", 5, none)]
    const candSmall = [...runs("small", "t1", 5, all), ...runs("small", "t2", 5, all)]
    const v = gate([...baseSmall, ...u.base], [...candSmall, ...u.cand], candSmall)
    expect(v.decision).toBe("default-on-adaptive")
    const small = v.perTier.find((t) => t.tier === "small")
    expect(small?.state).toBe("active")
    expect(small?.wins).toBe(true)
    expect(v.perTier.find((t) => t.tier === "big")?.state).toBe("inactive")
  })

  it("DEFAULT-ON-ADAPTIVE: efficiency gain (fewer model calls per solved task) with no accuracy loss", () => {
    const base = [...runs("small", "t1", 5, all, { modelCalls: 10 }), ...runs("small", "t2", 5, all, { modelCalls: 10 })]
    const cand = [...runs("small", "t1", 5, all, { modelCalls: 6 }), ...runs("small", "t2", 5, all, { modelCalls: 6 })]
    const v = gate(base, cand, cand)
    expect(v.decision).toBe("default-on-adaptive")
    const calls = v.perTier[0]?.efficiency?.find((e) => e.metric === "model-calls")
    expect(calls?.gain).toBe(true)
    expect(calls?.gainPct).toBeCloseTo(40, 5)
    expect(v.rationale).toContain("efficiency gain")
  })

  it("OPT-IN: an efficiency gain does not count when another metric gets significantly worse", () => {
    const base = [...runs("small", "t1", 5, all, { modelCalls: 10, billed: 1000 }), ...runs("small", "t2", 5, all, { modelCalls: 10, billed: 1000 })]
    const cand = [...runs("small", "t1", 5, all, { modelCalls: 6, billed: 2000 }), ...runs("small", "t2", 5, all, { modelCalls: 6, billed: 2000 })]
    const v = gate(base, cand, cand)
    expect(v.decision).toBe("opt-in")
    expect(v.perTier[0]?.wins).toBe(false)
  })

  it("DEFAULT-ON-ADAPTIVE: fork rescues outnumber harms (sign test) where the A/B is flat", () => {
    const base = runs("small", "t1", 3, all)
    const cand = runs("small", "t1", 3, all)
    const forks = Array.from({ length: 6 }, (_, i) => fork("small", "rescue", i))
    const v = gate(base, cand, cand, forks)
    expect(v.decision).toBe("default-on-adaptive")
    expect(v.perTier[0]?.forks?.rescue).toBe(6)
  })

  it("NARROW-PREDICATE: resolvable accuracy loss on an activated task names the tier and the cell", () => {
    const u = untouchedTier()
    const baseSmall = [...runs("small", "t1", 5, all), ...runs("small", "t2", 5, all)]
    const candSmall = [...runs("small", "t1", 5, none), ...runs("small", "t2", 5, all)]
    const v = gate([...baseSmall, ...u.base], [...candSmall, ...u.cand], candSmall.filter((c) => c.taskId === "t1"))
    expect(v.decision).toBe("narrow-predicate")
    const small = v.perTier.find((t) => t.tier === "small")
    expect(small?.harms).toBe(true)
    expect(small?.harmCells).toContain("t1")
    expect(v.rationale).toContain("small ACTIVE")
  })

  describe("fork harm bar (minForkHarms 2)", () => {
    const baseSmall = [...runs("small", "t1", 5, none), ...runs("small", "t2", 5, none)]
    const candSmall = [...runs("small", "t1", 5, all), ...runs("small", "t2", 5, all)]
    const harmWithOutcomes: ForkPair = {
      ...fork("small", "harm", 0),
      on: { solved: false, accuracy: 0.5 },
      off: { solved: true, accuracy: 1 },
    }
    const oneHarm = [harmWithOutcomes, fork("small", "neutral", 1), fork("small", "neutral", 2)]

    it("1 harm pair: a review flag with its cell and both outcomes; blocks default-on (OPT-IN), not narrow-predicate", () => {
      const v = gate(baseSmall, candSmall, candSmall, oneHarm)
      expect(v.decision).toBe("opt-in")
      const t = v.perTier[0]
      expect(t?.harms).toBe(false)
      expect(t?.wins).toBe(true)
      expect(t?.review).toEqual([{ cellId: "small|t1|0", on: { solved: false, accuracy: 0.5 }, off: { solved: true, accuracy: 1 }, reviewed: false }])
      expect(v.rationale).toContain("REVIEW: fork harm pair small|t1|0 (on unsolved acc 0.50, off solved acc 1.00)")
      expect(v.rationale).toContain("awaiting review")
    })

    it("1 harm pair accepted with reviewedHarmCells (--reviewed-harm): proceeds to DEFAULT-ON-ADAPTIVE", () => {
      const v = gate(baseSmall, candSmall, candSmall, oneHarm, ["small|t1|0"])
      expect(v.decision).toBe("default-on-adaptive")
      expect(v.perTier[0]?.review[0]?.reviewed).toBe(true)
    })

    it("2 harm pairs (Wilson interval excludes 0): NARROW-PREDICATE, even when the A/B wins", () => {
      const forks = [fork("small", "harm", 0), fork("small", "harm", 1), fork("small", "neutral", 2)]
      const v = gate(baseSmall, candSmall, candSmall, forks)
      expect(v.decision).toBe("narrow-predicate")
      expect(v.perTier[0]?.harmCells).toEqual(["small|t1|0", "small|t1|1"])
      expect(v.perTier[0]?.review).toEqual([])
    })
  })

  describe("run-status guard (status vs grade, the whole-run gate's rule)", () => {
    it("active tier: graded passes that end non-success rise -> NARROW-PREDICATE", () => {
      const base = [...runs("small", "t1", 5, none, { endStatus: "failure" }), ...runs("small", "t2", 5, none, { endStatus: "failure" })]
      const cand = [...runs("small", "t1", 5, all, { endStatus: "failure" }), ...runs("small", "t2", 5, all, { endStatus: "failure" })]
      const v = gate(base, cand, cand)
      expect(v.decision).toBe("narrow-predicate")
      const s = v.perTier[0]?.status.find((x) => x.kind === "pass-ended-non-success")
      expect(s?.regresses).toBe(true)
      expect(v.perTier[0]?.harmCells).toEqual(["t1", "t2"])
    })

    it("active tier: graded fails that end success (false success) rise -> NARROW-PREDICATE", () => {
      const base = [...runs("small", "t1", 5, none, { endStatus: "failure" }), ...runs("small", "t2", 5, all, { endStatus: "success" })]
      const cand = [...runs("small", "t1", 5, none, { endStatus: "success" }), ...runs("small", "t2", 5, all, { endStatus: "success" })]
      const v = gate(base, cand, cand)
      expect(v.decision).toBe("narrow-predicate")
      expect(v.perTier[0]?.status.find((x) => x.kind === "false-success")?.tasks).toEqual(["t1"])
    })

    const winningSmall = () => ({
      base: [...runs("small", "t1", 5, none), ...runs("small", "t2", 5, none)],
      cand: [...runs("small", "t1", 5, all), ...runs("small", "t2", 5, all)],
    })

    it("inactive tier: graded passes that end non-success rise -> LEAK, blocks a winning tier (OPT-IN)", () => {
      const s = winningSmall()
      const base = runs("big", "t1", 5, all, { endStatus: "success" })
      const cand = runs("big", "t1", 5, all, { endStatus: "failure" })
      const v = gate([...s.base, ...base], [...s.cand, ...cand], s.cand)
      expect(v.decision).toBe("opt-in")
      const big = v.perTier.find((t) => t.tier === "big")
      expect(big?.equivalence?.equivalent).toBe(true)
      expect(big?.leaks).toBe(true)
      expect(v.rationale).toContain("LEAK: run status pass-ended-non-success")
    })

    it("inactive tier: false successes rise -> LEAK (OPT-IN)", () => {
      const s = winningSmall()
      const base = runs("big", "t3", 5, none, { endStatus: "failure" })
      const cand = runs("big", "t3", 5, none, { endStatus: "success" })
      const v = gate([...s.base, ...base], [...s.cand, ...cand], s.cand)
      expect(v.decision).toBe("opt-in")
      expect(v.perTier.find((t) => t.tier === "big")?.leaks).toBe(true)
      expect(v.rationale).toContain("LEAK: run status false-success")
    })
  })

  it("fork pairs that are not strict are ignored by default", () => {
    const base = runs("small", "t1", 3, all)
    const cand = runs("small", "t1", 3, all)
    const loose: ForkPair = { ...fork("small", "harm", 0), strict: false }
    expect(gate(base, cand, cand, [loose]).decision).toBe("opt-in")
  })

  it("OPT-IN: the mechanism activates but nothing resolves either way", () => {
    const base = [...runs("small", "t1", 5, (r) => r < 3), ...runs("small", "t2", 5, (r) => r < 2)]
    const cand = [...runs("small", "t1", 5, (r) => r < 3), ...runs("small", "t2", 5, (r) => r < 2)]
    const v = gate(base, cand, cand.slice(0, 2))
    expect(v.decision).toBe("opt-in")
    expect(v.perTier[0]?.state).toBe("active")
    expect(v.rationale).toContain("no resolvable lift or efficiency gain")
  })

  it("OPT-IN: a winning tier does not promote when an inactive tier is not untouched (leak)", () => {
    const baseSmall = [...runs("small", "t1", 5, none), ...runs("small", "t2", 5, none)]
    const candSmall = [...runs("small", "t1", 5, all), ...runs("small", "t2", 5, all)]
    const u = untouchedTier()
    const leaked = u.cand.map((c, i) => (i === 0 ? { ...c, solved: false, accuracy: 0 } : c))
    const v = gate([...baseSmall, ...u.base], [...candSmall, ...leaked], candSmall)
    expect(v.decision).toBe("opt-in")
    expect(v.perTier.find((t) => t.tier === "big")?.equivalence?.equivalent).toBe(false)
    expect(v.rationale).toContain("not untouched")
  })
})

describe("parseForkPairs", () => {
  it("reads the fork-replay pairs.json shape and counts malformed entries", () => {
    const parsed = parseForkPairs({
      pairs: [
        { cellId: "cogito:8b|rw-7|0", activation: KEY, mech: "stall_deliverable", strict: true, lenient: true, verdict: "rescue" },
        { cellId: "x", verdict: "maybe" },
      ],
    })
    expect(parsed.pairs).toHaveLength(1)
    expect(parsed.pairs[0]?.tier).toBe("cogito:8b")
    expect(parsed.dropped).toBe(1)
  })
})

describe("withModelFacts", () => {
  it("fills model calls and wall time from the trace only when the results file lacks them", () => {
    const { modelCalls: _c, modelWallMs: _w, ...old } = cell({ tier: "s", task: "t", run: 0, solved: true })
    const [filled, kept] = withModelFacts([old, cell({ tier: "s", task: "t", run: 1, solved: true, modelCalls: 2 })], () => ({ modelCalls: 9, modelWallMs: 123 }))
    expect(filled?.modelCalls).toBe(9)
    expect(filled?.modelWallMs).toBe(123)
    expect(kept?.modelCalls).toBe(2)
  })
})

describe("recordGateOutcome (adaptive)", () => {
  const record = (decision: "default-on-adaptive" | "narrow-predicate" | "inert" | "opt-in") => {
    const { base, cand } = untouchedTier()
    const v = { ...gate(base, cand, []), decision }
    return recordGateOutcome(emptyLedger(), {
      id: "a",
      createdAt: "2026-12-02T00:00:00.000Z",
      weakness: "stall",
      hypothesis: "act-or-answer",
      metric: "accuracy",
      verdict: v,
    }).entries[0]
  }
  it("books default-on-adaptive as adopted, narrow-predicate as its own status, inert as inert", () => {
    expect(record("default-on-adaptive")?.status).toBe("adopted")
    expect(record("narrow-predicate")?.status).toBe("narrow-predicate")
    expect(record("inert")?.status).toBe("inert")
    expect(record("opt-in")?.status).toBe("opt-in")
    expect(record("narrow-predicate")?.regressionBaseline).toBeUndefined()
  })
})
