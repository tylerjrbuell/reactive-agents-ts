// Pins the committed improvement ledger after GH #359: an underpowered gate
// verdict books `inconclusive` and never pins a regression baseline. Seven
// entries were booked `rejected` / `opt-in` by the old writer and corrected
// through ledger-correct.ts (positions are 1-based in file order).
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { loadLedger } from "../src/ledger.ts";

const LEDGER = join(import.meta.dir, "../../../wiki/Research/Harness-Reports/improvement-ledger.json");

/** Position -> id of the seven corrected entries. */
const CORRECTED: Readonly<Record<number, string>> = {
  4: "ede44805-d39a-5b43-9750-2ee02c381f96",
  6: "c6161a07-234e-4770-b0d3-e5c63b2bac01",
  20: "35d20e8a-7bb6-47d5-be09-df9723c2c7ee",
  37: "1c6e2956-3c61-4cc5-a9cb-c652c3dc47cb",
  52: "a07bedf8-38df-4205-abc8-4e9aab22f4dc",
  57: "cf437872-d96f-4a5b-9212-78c0338bed59",
  58: "5b17e546-0d6a-4b0b-8ce5-d502aa1a95e8",
};

/** sha256 of JSON.stringify of the 86 entries outside the seven, in file order, before any correction. */
const OTHERS_SHA256 = "7429505c09bb53e3b51190e8bc5105454919db0ca53ebc7948881ac380b9c3f5";

describe("real improvement ledger", () => {
  it("loads clean with at least the 93 historical entries", async () => {
    const ledger = await loadLedger(LEDGER);
    expect(ledger.entries.length).toBeGreaterThanOrEqual(93);
  });

  it("books the seven underpowered entries inconclusive with a correction record", async () => {
    const { entries } = await loadLedger(LEDGER);
    for (const [pos, id] of Object.entries(CORRECTED)) {
      const e = entries[Number(pos) - 1]!;
      expect(e.id).toBe(id);
      expect(e.decision).toBe("underpowered");
      expect(e.status).toBe("inconclusive");
      expect(e.correction).toBeDefined();
      expect(e.correction!.reason).toContain("#359");
      expect(["rejected", "opt-in"]).toContain(e.correction!.previousStatus);
    }
  });

  it("pins no regression baseline on any underpowered entry", async () => {
    const { entries } = await loadLedger(LEDGER);
    const pinned = entries.filter((e) => e.decision === "underpowered" && e.regressionBaseline !== undefined);
    expect(pinned.map((e) => e.id)).toEqual([]);
    const e52 = entries[51]!;
    expect(e52.correction!.baselineUnpinned).toBe(true);
  });

  it("leaves the original 86 entries byte-identical", async () => {
    const { entries } = await loadLedger(LEDGER);
    const ids = new Set(Object.values(CORRECTED));
    const others = entries.slice(0, 93).filter((e) => !ids.has(e.id));
    expect(others.length).toBe(86);
    expect(createHash("sha256").update(JSON.stringify(others)).digest("hex")).toBe(OTHERS_SHA256);
  });
});
