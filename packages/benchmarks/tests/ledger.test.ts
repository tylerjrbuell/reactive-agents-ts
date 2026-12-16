import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateVerdict } from "../src/gate/types.ts";
import {
  correctGateEntry,
  emptyLedger,
  formatLedger,
  loadLedger,
  recordGateOutcome,
  saveLedger,
  type ImprovementEntry,
  type ImprovementLedger,
  type RecordGateParams,
} from "../src/ledger.ts";

function verdict(decision: GateVerdict["decision"], liftPp: number): GateVerdict {
  return {
    decision,
    perTier: [],
    aggregate: { liftPp, tokenOverheadPct: 2, billedTokenOverheadPct: 7, tiersCovered: 2 },
    partial: false,
    rationale: `${decision} · ${liftPp}pp`,
    baselineVariantId: "bare-llm",
    candidateVariantId: "ra-full",
  };
}

function params(decision: GateVerdict["decision"], liftPp: number): RecordGateParams {
  return {
    id: "entry-1",
    createdAt: "2026-06-25T00:00:00.000Z",
    weakness: "tool-result truncated",
    hypothesis: "raise ctx-budget on attend",
    metric: "accuracy",
    verdict: verdict(decision, liftPp),
  };
}

describe("recordGateOutcome", () => {
  it("maps default-on → adopted and pins a regression-baseline", () => {
    const l = recordGateOutcome(emptyLedger(), params("default-on", 4.5));
    expect(l.entries.length).toBe(1);
    expect(l.entries[0]!.status).toBe("adopted");
    expect(l.entries[0]!.regressionBaseline).toBeDefined();
    expect(l.entries[0]!.regressionBaseline!.liftPp).toBe(4.5);
    expect(l.entries[0]!.regressionBaseline!.metric).toBe("accuracy");
  });

  it("maps opt-in → opt-in and still pins a baseline (positive lift)", () => {
    const l = recordGateOutcome(emptyLedger(), params("opt-in", 1.5));
    expect(l.entries[0]!.status).toBe("opt-in");
    expect(l.entries[0]!.regressionBaseline).toBeDefined();
  });

  it("maps reject → rejected and pins NO baseline", () => {
    const l = recordGateOutcome(emptyLedger(), params("reject", -3));
    expect(l.entries[0]!.status).toBe("rejected");
    expect(l.entries[0]!.regressionBaseline).toBeUndefined();
  });

  // 2f ablation 2026-11-06: the mechanism fired 0/38, the A/A run gate-rejected.
  it("zero activations books void (not rejected), pins nothing, and says why", () => {
    const rej = recordGateOutcome(emptyLedger(), { ...params("reject", -15), activations: 0 });
    expect(rej.entries[0]!.status).toBe("void");
    expect(rej.entries[0]!.rationale.startsWith("VOID")).toBe(true);
    const lift = recordGateOutcome(emptyLedger(), { ...params("default-on", 5), activations: 0 });
    expect(lift.entries[0]!.status).toBe("void");
    expect(lift.entries[0]!.regressionBaseline).toBeUndefined();
    const fired = recordGateOutcome(emptyLedger(), { ...params("reject", -3), activations: 4 });
    expect(fired.entries[0]!.status).toBe("rejected");
  });

  // 2026-12-01 re-gate: the gate scored billed (+53.5%) while the entry stored
  // raw (+28.8%), so the ledger number disagreed with its own rationale.
  it("records the overhead of the leg the verdict was scored on (billed by default)", () => {
    const billed = recordGateOutcome(emptyLedger(), params("opt-in", 3));
    expect(billed.entries[0]!.tokenOverheadPct).toBe(7);
    expect(billed.entries[0]!.regressionBaseline!.tokenOverheadPct).toBe(7);
    const raw = recordGateOutcome(emptyLedger(), { ...params("opt-in", 3), tokenLeg: "raw" });
    expect(raw.entries[0]!.tokenOverheadPct).toBe(2);
  });

  it("does not pin a baseline when lift is not positive even if non-reject", () => {
    const l = recordGateOutcome(emptyLedger(), params("opt-in", 0));
    expect(l.entries[0]!.regressionBaseline).toBeUndefined();
  });

  it("appends immutably (does not mutate the input ledger)", () => {
    const base = emptyLedger();
    const l = recordGateOutcome(base, params("default-on", 4));
    expect(base.entries.length).toBe(0);
    expect(l.entries.length).toBe(1);
  });

  it("carries the optional weaknessRef cross-reference when provided", () => {
    const l = recordGateOutcome(emptyLedger(), { ...params("default-on", 4), weaknessRef: "w1-text-fc" });
    expect(l.entries[0]!.weaknessRef).toBe("w1-text-fc");
  });

  // GH #329 resource meter (ledger entry 93): an UNDERPOWERED gate was booked
  // "rejected" with a pinned +1.04pp baseline. Underpowered is not evidence of
  // no effect, and a lift the gate could not resolve is not worth protecting.
  it("maps underpowered → inconclusive and pins NO baseline, even with positive lift", () => {
    const l = recordGateOutcome(emptyLedger(), params("underpowered", 1.04));
    expect(l.entries[0]!.status).toBe("inconclusive");
    expect(l.entries[0]!.regressionBaseline).toBeUndefined();
  });

  it("keeps reject → rejected with no pin, and opt-in / default-on pinned (regression guard)", () => {
    const rej = recordGateOutcome(emptyLedger(), params("reject", 2));
    expect(rej.entries[0]!.status).toBe("rejected");
    expect(rej.entries[0]!.regressionBaseline).toBeUndefined();
    const opt = recordGateOutcome(emptyLedger(), params("opt-in", 2));
    expect(opt.entries[0]!.status).toBe("opt-in");
    expect(opt.entries[0]!.regressionBaseline).toBeDefined();
    const on = recordGateOutcome(emptyLedger(), params("default-on", 2));
    expect(on.entries[0]!.status).toBe("adopted");
    expect(on.entries[0]!.regressionBaseline).toBeDefined();
  });

  it("zero activations still books an underpowered decision void", () => {
    const l = recordGateOutcome(emptyLedger(), { ...params("underpowered", 3), activations: 0 });
    expect(l.entries[0]!.status).toBe("void");
    expect(l.entries[0]!.regressionBaseline).toBeUndefined();
  });
});

describe("correctGateEntry", () => {
  const CORRECTED_AT = "2026-12-15T00:00:00.000Z";

  /** A ledger as the pre-fix writer booked it: underpowered → rejected + pin. */
  function buggyLedger(): ImprovementLedger {
    const opt = recordGateOutcome(emptyLedger(), { ...params("opt-in", 3), id: "opt" });
    const under = recordGateOutcome(emptyLedger(), { ...params("opt-in", 1.04), id: "under" }).entries[0]!;
    const booked: ImprovementEntry = { ...under, decision: "underpowered", status: "rejected" };
    const attribution: ImprovementEntry = {
      ...opt.entries[0]!,
      id: "attr",
      decision: "fixed",
      status: "adopted",
      attribution: { reason: "harness:x", before: 2, after: 0, newHarnessReasons: [], passRateResolvable: false, cells: [] },
    };
    return { version: opt.version, entries: [opt.entries[0]!, booked, attribution] };
  }

  it("re-derives an underpowered entry's status, unpins its baseline and records the correction", () => {
    const before = buggyLedger();
    expect(before.entries[1]!.regressionBaseline).toBeDefined();
    const r = correctGateEntry(before, { id: "under", correctedAt: CORRECTED_AT, reason: "writer bug" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const e = r.ledger.entries[1]!;
    expect(e.status).toBe("inconclusive");
    expect(e.regressionBaseline).toBeUndefined();
    expect(e.correction).toEqual({
      correctedAt: CORRECTED_AT,
      reason: "writer bug",
      previousStatus: "rejected",
      baselineUnpinned: true,
    });
    expect(r.before.status).toBe("rejected");
    expect(r.after.status).toBe("inconclusive");
  });

  it("leaves every other entry JSON-equal and does not mutate the input", () => {
    const before = buggyLedger();
    const snapshot = JSON.stringify(before);
    const r = correctGateEntry(before, { id: "under", correctedAt: CORRECTED_AT, reason: "writer bug" });
    expect(JSON.stringify(before)).toBe(snapshot);
    if (!r.ok) throw new Error(r.error);
    expect(r.ledger.entries.length).toBe(before.entries.length);
    for (const i of [0, 2]) expect(JSON.stringify(r.ledger.entries[i])).toBe(JSON.stringify(before.entries[i]));
    expect(r.ledger.version).toBe(before.version);
  });

  it("is idempotent: a second correction changes only the reason and date", () => {
    const once = correctGateEntry(buggyLedger(), { id: "under", correctedAt: CORRECTED_AT, reason: "first" });
    if (!once.ok) throw new Error(once.error);
    const twice = correctGateEntry(once.ledger, { id: "under", correctedAt: "2026-12-16T00:00:00.000Z", reason: "second" });
    if (!twice.ok) throw new Error(twice.error);
    const e = twice.ledger.entries[1]!;
    expect(e.status).toBe("inconclusive");
    expect(e.regressionBaseline).toBeUndefined();
    expect(e.correction).toEqual({
      correctedAt: "2026-12-16T00:00:00.000Z",
      reason: "second",
      previousStatus: "rejected",
      baselineUnpinned: true,
    });
    const { correction: _a, ...restOnce } = once.ledger.entries[1]!;
    const { correction: _b, ...restTwice } = e;
    expect(JSON.stringify(restTwice)).toBe(JSON.stringify(restOnce));
  });

  it("keeps a pin-eligible entry's baseline and status", () => {
    const r = correctGateEntry(buggyLedger(), { id: "opt", correctedAt: CORRECTED_AT, reason: "check" });
    if (!r.ok) throw new Error(r.error);
    expect(r.ledger.entries[0]!.status).toBe("opt-in");
    expect(r.ledger.entries[0]!.regressionBaseline).toBeDefined();
    expect(r.ledger.entries[0]!.correction!.baselineUnpinned).toBe(false);
  });

  it("keeps a void entry void", () => {
    const v = recordGateOutcome(emptyLedger(), { ...params("underpowered", 3), id: "v", activations: 0 });
    const r = correctGateEntry(v, { id: "v", correctedAt: CORRECTED_AT, reason: "check" });
    if (!r.ok) throw new Error(r.error);
    expect(r.ledger.entries[0]!.status).toBe("void");
  });

  it("returns a typed error and the ledger unchanged for an unknown id", () => {
    const before = buggyLedger();
    const r = correctGateEntry(before, { id: "nope", correctedAt: CORRECTED_AT, reason: "x" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe("unknown-id");
    expect(r.ledger).toBe(before);
  });

  it("refuses an attribution entry", () => {
    const before = buggyLedger();
    const r = correctGateEntry(before, { id: "attr", correctedAt: CORRECTED_AT, reason: "x" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe("not-a-gate-entry");
    expect(r.ledger).toBe(before);
  });

  // Historical entries on disk carry decisions outside the gate's set
  // (improvement-ledger.json entries 71-75 store decision "inconclusive").
  it("refuses an entry whose stored decision is not a gate decision", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-legacy-"));
    const path = join(dir, "improvement-ledger.json");
    const entry = recordGateOutcome(emptyLedger(), { ...params("opt-in", 3), id: "legacy" }).entries[0]!;
    await writeFile(
      path,
      JSON.stringify({ version: 1, entries: [{ ...entry, decision: "inconclusive", status: "inconclusive" }] }),
      "utf8",
    );
    const before = await loadLedger(path);
    const r = correctGateEntry(before, { id: "legacy", correctedAt: CORRECTED_AT, reason: "x" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe("not-a-gate-entry");
      expect(r.ledger).toBe(before);
    }
    await rm(dir, { recursive: true, force: true });
  });
});

describe("formatLedger", () => {
  it("renders entry status, decision, lift, and ids", () => {
    const l = recordGateOutcome(emptyLedger(), params("default-on", 4.5));
    const out = formatLedger(l);
    expect(out).toContain("adopted");
    expect(out).toContain("ra-full");
    expect(out).toContain("4.5");
  });

  it("renders an empty-ledger message", () => {
    expect(formatLedger(emptyLedger())).toContain("no entries");
  });
});

describe("loadLedger / saveLedger", () => {
  it("returns an empty ledger when the file is missing", async () => {
    const l = await loadLedger(join(tmpdir(), "no-such-ledger-xyz-123.json"));
    expect(l.entries.length).toBe(0);
    expect(l.version).toBeGreaterThan(0);
  });

  it("round-trips a saved ledger", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-"));
    const path = join(dir, "improvement-ledger.json");
    const saved = recordGateOutcome(emptyLedger(), params("default-on", 4.5));
    await saveLedger(path, saved);
    const loaded = await loadLedger(path);
    expect(loaded.entries.length).toBe(1);
    expect(loaded.entries[0]!.status).toBe("adopted");
    await rm(dir, { recursive: true, force: true });
  });

  it("returns an empty ledger on malformed JSON (never throws)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-bad-"));
    const path = join(dir, "bad.json");
    await writeFile(path, "{not valid json", "utf8");
    const l = await loadLedger(path);
    expect(l.entries.length).toBe(0);
    expect(l.version).toBeGreaterThan(0);
    await rm(dir, { recursive: true, force: true });
  });

  it("creates the parent directory if it does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-deep-"));
    const path = join(dir, "nested", "sub", "improvement-ledger.json");
    await saveLedger(path, recordGateOutcome(emptyLedger(), params("default-on", 4)));
    const loaded = await loadLedger(path);
    expect(loaded.entries.length).toBe(1);
    await rm(dir, { recursive: true, force: true });
  });
});
