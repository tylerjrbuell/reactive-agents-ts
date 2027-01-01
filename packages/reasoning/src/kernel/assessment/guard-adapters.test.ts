// File: src/kernel/assessment/guard-adapters.test.ts
//
// E2 — the guard-side assessment adapters. Each predicate is OPT-IN behind the
// long-horizon profile: with `horizonActive = false` EVERY predicate returns the
// neutral `false` (the calling guard keeps its byte-identical legacy path). These
// tests pin BOTH: (a) flag-off is always neutral, and (b) flag-on reads the
// correct assessment field. Exception: `evidenceProgress` and the low_delta
// step are default on every path (2026-12-01).

import { describe, expect, it } from "bun:test";
import type { RunAssessment } from "./assess.js";
import {
  assessmentFailuresAreArgVarying,
  assessmentIsGatheringPhase,
  assessmentIsSynthesizePhase,
  assessmentShowsEvidenceProgress,
  evidenceProgress,
  isMetaOnlyPass,
  nextLowDeltaCount,
  nextStalledCount,
} from "./guard-adapters.js";

function make(overrides: {
  evidenceDelta?: number;
  previousEvidenceDelta?: number;
  phase?: RunAssessment["phase"];
  failureArgVariety?: number;
}): RunAssessment {
  return {
    requirements: { satisfied: [], outstanding: [], blocked: [] },
    deliverables: { produced: [], missing: [] },
    evidenceDelta: overrides.evidenceDelta ?? 0,
    previousEvidenceDelta: overrides.previousEvidenceDelta ?? 0,
    phase: overrides.phase ?? "gather",
    pace: { burnRatio: 0, band: "green" },
    health: {
      recentFailures: 0,
      consecutiveFailures: 0,
      stuckSignals: 0,
      iterationsSinceEvidence: 0,
      failureArgVariety: overrides.failureArgVariety ?? 0,
    },
    requirementProgress: new Map(),
  };
}

describe("guard-adapters — flag OFF is always neutral (byte-identical legacy path)", () => {
  const rich = make({ evidenceDelta: 5, phase: "synthesize", failureArgVariety: 9 });
  it("evidence-progress OFF → false even with evidenceDelta > 0", () => {
    expect(assessmentShowsEvidenceProgress(false, rich)).toBe(false);
  });
  it("gathering-phase OFF → false", () => {
    expect(assessmentIsGatheringPhase(false, make({ phase: "gather" }))).toBe(false);
  });
  it("synthesize-phase OFF → false", () => {
    expect(assessmentIsSynthesizePhase(false, rich)).toBe(false);
  });
  it("arg-varying OFF → false", () => {
    expect(assessmentFailuresAreArgVarying(false, rich)).toBe(false);
  });
  it("undefined assessment (no contract) OFF → false everywhere", () => {
    expect(assessmentShowsEvidenceProgress(false, undefined)).toBe(false);
    expect(assessmentIsGatheringPhase(false, undefined)).toBe(false);
    expect(assessmentIsSynthesizePhase(false, undefined)).toBe(false);
    expect(assessmentFailuresAreArgVarying(false, undefined)).toBe(false);
  });
});

describe("guard-adapters — flag ON reads the correct field", () => {
  it("evidence-progress: true iff evidenceDelta > 0", () => {
    expect(assessmentShowsEvidenceProgress(true, make({ evidenceDelta: 1 }))).toBe(true);
    expect(assessmentShowsEvidenceProgress(true, make({ evidenceDelta: 0 }))).toBe(false);
  });
  it("gathering-phase: true iff phase === gather", () => {
    expect(assessmentIsGatheringPhase(true, make({ phase: "gather" }))).toBe(true);
    expect(assessmentIsGatheringPhase(true, make({ phase: "execute" }))).toBe(false);
    expect(assessmentIsGatheringPhase(true, make({ phase: "synthesize" }))).toBe(false);
  });
  it("synthesize-phase: true iff phase === synthesize", () => {
    expect(assessmentIsSynthesizePhase(true, make({ phase: "synthesize" }))).toBe(true);
    expect(assessmentIsSynthesizePhase(true, make({ phase: "gather" }))).toBe(false);
  });
  it("arg-varying: true iff failureArgVariety > 1", () => {
    expect(assessmentFailuresAreArgVarying(true, make({ failureArgVariety: 2 }))).toBe(true);
    expect(assessmentFailuresAreArgVarying(true, make({ failureArgVariety: 1 }))).toBe(false);
    expect(assessmentFailuresAreArgVarying(true, make({ failureArgVariety: 0 }))).toBe(false);
  });
  it("ON with undefined assessment → false (defensive; no contract compiled)", () => {
    expect(assessmentShowsEvidenceProgress(true, undefined)).toBe(false);
    expect(assessmentIsSynthesizePhase(true, undefined)).toBe(false);
  });
});

// ── Named regression #3: terse-model tax (low_delta, audit 02-#3) ───────────
//
// A terse model emits few tokens per iteration → tokenDelta < threshold EVERY
// iteration → the low-delta counter climbs and the guard exits the run early,
// even though the model keeps calling tools successfully (real gather progress).
//
// Default on every path since 2026-12-01 (forced-finish census: 8 of 17 fires
// landed during evidence progress, 7 harmful). No profile, no env var.
describe("nextLowDeltaCount — terse-model tax (default path)", () => {
  const step = (a: RunAssessment): number => {
    let count = 0;
    for (let i = 0; i < 3; i++) count = nextLowDeltaCount(count, /*lowDelta*/ true, evidenceProgress({ meta: { assessment: a } }));
    return count;
  };
  it("a new gather this iteration (evidenceDelta > 0) resets the counter → no premature exit", () => {
    expect(step(make({ evidenceDelta: 3 }))).toBe(0);
  });
  it("evidence in the PREVIOUS iteration, none yet in this one, still resets (think-before-act window)", () => {
    expect(step(make({ evidenceDelta: 0, previousEvidenceDelta: 2 }))).toBe(0);
  });
  it("still exits when low delta AND no evidence in either iteration (a real stall)", () => {
    expect(step(make({ evidenceDelta: 0, previousEvidenceDelta: 0 }))).toBe(3);
  });
  it("a high-delta pass resets whatever the evidence", () => {
    expect(nextLowDeltaCount(4, false, false)).toBe(0);
  });
});

// The shared soft-stop progress predicate (forced-finish census 2026-12-01).
// RED-ON-CUT: drop `previousEvidenceDelta` from `evidenceProgress` and the
// previous-iteration case fails.
describe("evidenceProgress — 2-iteration window over the arbiter's evidenceDelta", () => {
  const of = (a: RunAssessment | undefined): boolean => evidenceProgress({ meta: a === undefined ? {} : { assessment: a } });
  it("current-iteration evidence → true", () => {
    expect(of(make({ evidenceDelta: 1 }))).toBe(true);
  });
  it("previous-iteration evidence only → true", () => {
    expect(of(make({ previousEvidenceDelta: 1 }))).toBe(true);
  });
  it("neither → false (a true stall)", () => {
    expect(of(make({}))).toBe(false);
  });
  it("no assessment (no compiled contract) → false", () => {
    expect(of(undefined)).toBe(false);
  });
});

// ── Named regression #2: harness-takeover (stall staleness, audit 02-#3) ────
//
// The stall counter tracked new deliverable ARTIFACTS only. A long research run
// gathers evidence for many iterations before writing any file → artifactDelta
// stays 0 → consecutiveStalled climbs → the harness "takes over" and ships a
// partial deliverable while the model was legitimately still gathering.
describe("nextStalledCount — harness-takeover", () => {
  it("OLD (flag off) MISFIRES: no new artifact ⇒ stall climbs during gathering", () => {
    const gathering = make({ evidenceDelta: 2 });
    let count = 0;
    for (let i = 0; i < 4; i++) count = nextStalledCount(count, /*artifactDelta*/ 0, false, gathering);
    expect(count).toBe(4); // crosses the stall threshold → harness takes over
  });
  it("NEW (flag on): new evidence resets the stall counter → harness stays out", () => {
    const gathering = make({ evidenceDelta: 2 });
    let count = 0;
    for (let i = 0; i < 4; i++) count = nextStalledCount(count, /*artifactDelta*/ 0, true, gathering);
    expect(count).toBe(0);
  });
  it("NEW still stalls when neither an artifact NOR new evidence appears", () => {
    const idle = make({ evidenceDelta: 0 });
    let count = 0;
    for (let i = 0; i < 4; i++) count = nextStalledCount(count, /*artifactDelta*/ 0, true, idle);
    expect(count).toBe(4);
  });
  it("healthy ok:true tool turn with new evidence resets stall to 0; distinct-arg retry holds count", () => {
    const idle = make({ evidenceDelta: 0 });
    expect(nextStalledCount(3, 0, false, idle, false, false, 0, true, false)).toBe(0);
    expect(nextStalledCount(3, 0, false, idle, false, false, 0, false, true)).toBe(3);
  });
});

// ── Plan 9 Phase 2a (audit F-E): meta churn never accrues the stall counter ──
//
// Long runs spent 61% of their tool calls on `todo`; every meta-only pass
// counted as a stall and stall_deliverable ended productive runs mid-work. A
// meta-only pass HOLDS the count (no increment, no reset) on every path.
describe("nextStalledCount — meta-only passes hold (default AND horizon)", () => {
  const idle = make({ evidenceDelta: 0 });
  for (const horizonActive of [false, true]) {
    const path = horizonActive ? "horizon" : "default";
    it(`${path}: a meta-only pass holds the count (no increment, no reset)`, () => {
      expect(nextStalledCount(3, 0, horizonActive, idle, true)).toBe(3);
      expect(nextStalledCount(0, 0, horizonActive, idle, true)).toBe(0);
    });
    it(`${path}: a non-meta no-artifact pass still increments`, () => {
      expect(nextStalledCount(3, 0, horizonActive, idle, false)).toBe(4);
      expect(nextStalledCount(3, 0, horizonActive, idle)).toBe(4);
    });
    it(`${path}: artifactDelta > 0 still resets, meta-only or not`, () => {
      expect(nextStalledCount(3, 1, horizonActive, idle, false)).toBe(0);
      expect(nextStalledCount(3, 1, horizonActive, idle, true)).toBe(0);
    });
  }
});

describe("isMetaOnlyPass — derived from the pass's own tool calls", () => {
  it("executed bookkeeping meta calls only → true", () => {
    expect(isMetaOnlyPass(["todo"], undefined)).toBe(true);
    expect(isMetaOnlyPass(["todo", "brief", "pulse", "checkpoint", "recall", "find"], undefined)).toBe(true);
  });
  it("a think pass that QUEUED only meta calls → true (executed list empty)", () => {
    expect(isMetaOnlyPass([], [{ name: "todo" }, { name: "pulse" }])).toBe(true);
  });
  it("any substantive call in the pass → false", () => {
    expect(isMetaOnlyPass(["todo", "web-search"], undefined)).toBe(false);
    expect(isMetaOnlyPass([], [{ name: "todo" }, { name: "file-write" }])).toBe(false);
  });
  it("no tool call at all (idle prose) → false", () => {
    expect(isMetaOnlyPass([], undefined)).toBe(false);
    expect(isMetaOnlyPass([], [])).toBe(false);
  });
  it("a terminal attempt (final-answer / task-complete) is a completion proposal, not churn → false", () => {
    expect(isMetaOnlyPass(["final-answer"], undefined)).toBe(false);
    expect(isMetaOnlyPass(["todo", "task-complete"], undefined)).toBe(false);
  });
  it("executed calls win over a stale queued list", () => {
    expect(isMetaOnlyPass(["web-search"], [{ name: "todo" }])).toBe(false);
  });
});

// The ablation seam (2026-07-26). `REACTIVE_AGENTS_EVIDENCE_DELTA_RESET=1` is
// how the bench builds a candidate arm — a HarnessVariant sets it via
// `config.env` and runSession applies/restores it per arm. It must behave
// exactly like the long-horizon profile, and must be inert when unset. Since
// 2026-12-01 it gates the STALL reset only (low_delta's reset is default).
describe("evidence-delta reset — the ablation env seam (stall)", () => {
  const ENV = "REACTIVE_AGENTS_EVIDENCE_DELTA_RESET";
  const gathering = make({ evidenceDelta: 2 });

  it("CONTROL: unset → profile-off counts up exactly as before", () => {
    delete process.env[ENV];
    let count = 0;
    for (let i = 0; i < 3; i++) count = nextStalledCount(count, 0, false, gathering);
    expect(count).toBe(3);
  });

  it("set → a new-evidence iteration resets the counter", () => {
    process.env[ENV] = "1";
    try {
      let count = 0;
      for (let i = 0; i < 3; i++) count = nextStalledCount(count, 0, false, gathering);
      expect(count).toBe(0);
    } finally {
      delete process.env[ENV];
    }
  });

  it("set but NO new evidence → still counts up (it is not a blanket disable)", () => {
    process.env[ENV] = "1";
    try {
      let count = 0;
      for (let i = 0; i < 3; i++) count = nextStalledCount(count, 0, false, make({ evidenceDelta: 0 }));
      expect(count).toBe(3);
    } finally {
      delete process.env[ENV];
    }
  });
});
