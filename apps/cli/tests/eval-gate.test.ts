import { describe, expect, it } from "bun:test";
import { DEFAULT_LIFT_POLICY, emptyLedger, recordGateOutcome, type LiftPolicy } from "@reactive-agents/benchmarks";
import { decideExitCode, gateLedgerParams } from "../src/commands/eval-gate.js";

function verdict(decision: "default-on" | "opt-in" | "reject", tiersCovered: number) {
  return {
    decision,
    perTier: [],
    aggregate: { liftPp: 0, tokenOverheadPct: 0, billedTokenOverheadPct: 0, tiersCovered },
    partial: false,
    rationale: "",
    baselineVariantId: "b",
    candidateVariantId: "c",
  };
}

describe("gateLedgerParams: ledger records the scored token leg", () => {
  // raw +10% vs billed +50%: the two legs must be distinguishable in the entry.
  const v = {
    ...verdict("opt-in", 2),
    aggregate: { liftPp: 5, tokenOverheadPct: 10, billedTokenOverheadPct: 50, tiersCovered: 2 },
  };
  const params = (policy: LiftPolicy) =>
    gateLedgerParams({ id: "e1", createdAt: "2026-12-01T00:00:00.000Z", weakness: "w", hypothesis: "h", policy, verdict: v });

  it("--token-leg raw --ledger records the raw overhead", () => {
    const ledger = recordGateOutcome(emptyLedger(), params({ ...DEFAULT_LIFT_POLICY, tokenLeg: "raw" }));
    expect(ledger.entries[0]?.tokenOverheadPct).toBe(10);
  });
  it("default policy records the billed overhead", () => {
    const ledger = recordGateOutcome(emptyLedger(), params(DEFAULT_LIFT_POLICY));
    expect(ledger.entries[0]?.tokenOverheadPct).toBe(50);
  });
});

describe("decideExitCode", () => {
  it("exits 1 on reject", () => {
    expect(decideExitCode(verdict("reject", 2))).toBe(1);
  });
  it("exits 0 on default-on", () => {
    expect(decideExitCode(verdict("default-on", 2))).toBe(0);
  });
  it("exits 0 on opt-in", () => {
    expect(decideExitCode(verdict("opt-in", 2))).toBe(0);
  });
  it("exits 2 when no tiers were comparable (bad variant ids / empty report)", () => {
    expect(decideExitCode(verdict("opt-in", 0))).toBe(2);
  });
  it("exits 2 (not 1) when the mechanism never fired: an A/A reject measures nothing", () => {
    expect(decideExitCode(verdict("reject", 2), 0)).toBe(2);
    expect(decideExitCode(verdict("reject", 2), 3)).toBe(1);
  });
});
