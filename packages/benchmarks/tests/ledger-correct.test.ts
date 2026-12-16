import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GateVerdict } from "../src/gate/types.ts";
import { emptyLedger, loadLedger, recordGateOutcome, saveLedger, type ImprovementLedger } from "../src/ledger.ts";
import { correctLedgerFile, formatLedgerCorrection, parseLedgerCorrectArgs } from "../src/ledger-correct.ts";

function verdict(decision: GateVerdict["decision"], liftPp: number): GateVerdict {
  return {
    decision,
    perTier: [],
    aggregate: { liftPp, tokenOverheadPct: 2, billedTokenOverheadPct: 7, tiersCovered: 3 },
    partial: false,
    rationale: `${decision} · ${liftPp}pp`,
    baselineVariantId: "ra-meter-off",
    candidateVariantId: "ra-meter-on",
  };
}

/** One opt-in entry, then an underpowered entry booked as the pre-fix writer did. */
function buggyLedger(): ImprovementLedger {
  const base = {
    createdAt: "2026-12-14T00:00:00.000Z",
    weakness: "w",
    hypothesis: "h",
    metric: "accuracy",
  };
  const l = recordGateOutcome(emptyLedger(), { ...base, id: "keep", verdict: verdict("opt-in", 3) });
  const pinned = recordGateOutcome(emptyLedger(), { ...base, id: "fix", verdict: verdict("opt-in", 1.04) }).entries[0]!;
  return { version: l.version, entries: [...l.entries, { ...pinned, decision: "underpowered", status: "rejected" }] };
}

describe("parseLedgerCorrectArgs", () => {
  it("reads --ledger, --id and --reason", () => {
    expect(parseLedgerCorrectArgs(["--ledger", "l.json", "--id", "abc", "--reason", "why not"])).toEqual({
      ledger: "l.json",
      id: "abc",
      reason: "why not",
    });
  });

  it("leaves a missing flag undefined", () => {
    expect(parseLedgerCorrectArgs(["--ledger", "l.json"])).toEqual({ ledger: "l.json" });
  });
});

describe("correctLedgerFile", () => {
  it("corrects the entry on disk, leaves the other entry byte-equal and prints before/after", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-correct-"));
    const path = join(dir, "improvement-ledger.json");
    const before = buggyLedger();
    await saveLedger(path, before);
    const r = await correctLedgerFile(path, { id: "fix", reason: "writer bug", correctedAt: "2026-12-15T00:00:00.000Z" });
    expect(r.ok).toBe(true);
    expect(formatLedgerCorrection(r)).toBe(
      "corrected fix (decision underpowered): rejected, pin +1.04pp -> inconclusive, no pin",
    );
    const after = await loadLedger(path);
    expect(after.entries.length).toBe(2);
    expect(JSON.stringify(after.entries[0])).toBe(JSON.stringify(before.entries[0]));
    expect(after.entries[1]!.status).toBe("inconclusive");
    expect(after.entries[1]!.regressionBaseline).toBeUndefined();
    expect(after.entries[1]!.correction?.reason).toBe("writer bug");
    await rm(dir, { recursive: true, force: true });
  });

  it("does not write the file when the id is unknown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-correct-miss-"));
    const path = join(dir, "improvement-ledger.json");
    await saveLedger(path, buggyLedger());
    const text = await readFile(path, "utf8");
    const r = await correctLedgerFile(path, { id: "nope", reason: "x", correctedAt: "2026-12-15T00:00:00.000Z" });
    expect(r.ok).toBe(false);
    expect(formatLedgerCorrection(r)).toContain("unknown-id");
    expect(await readFile(path, "utf8")).toBe(text);
    await rm(dir, { recursive: true, force: true });
  });

  it("does not overwrite a malformed ledger file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-correct-bad-"));
    const path = join(dir, "bad.json");
    await writeFile(path, "{not valid json", "utf8");
    const r = await correctLedgerFile(path, { id: "fix", reason: "x", correctedAt: "2026-12-15T00:00:00.000Z" });
    expect(r.ok).toBe(false);
    expect(await readFile(path, "utf8")).toBe("{not valid json");
    await rm(dir, { recursive: true, force: true });
  });
});
