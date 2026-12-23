// Run: bun run repo test packages/eval/tests/gate-ledger.test.ts
//
// GH #359: loadGateLedger used to decode the committed ledger to an empty ledger on
// any failure, and the CLI then saved it, replacing 93 entries with 1. These tests
// pin the strict loader, the tolerant schema and the underpowered booking rule.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import {
  ImprovementEntrySchema,
  emptyGateLedger,
  loadGateLedger,
  recordGateOutcome,
  saveGateLedger,
  type GateVerdict,
} from "../src/index.js";

const COMMITTED_LEDGER = resolve(
  import.meta.dir,
  "../../../wiki/Research/Harness-Reports/improvement-ledger.json",
);

/** Entries that failed to decode before the schema became tolerant, keyed by id. */
const PREVIOUSLY_FAILING: ReadonlyArray<readonly [number, string]> = [
  [71, "49f47727-9286-4e34-8e93-888f697950fc"],
  [72, "333e01d3-9c5d-4ea5-9842-eb20f63bfa33"],
  [73, "6d1f5c0e-3a7b-4e52-9c18-a6b0d2e47f31"],
  [74, "b7a3e9c2-5d14-4f6b-8a21-7c0e3d9f1a54"],
  [75, "c8d4f0a3-6e25-4a7c-9b32-8d1f4e0a2b65"],
  [76, "5d1e7b82-4c93-4f0a-a6d5-2b9c8e1f3a47"],
  [77, "bf26c167-8de5-4709-bec8-8f1d4dc2e96e"],
  [89, "eca02469-ebba-43e5-aff7-b73404c0715e"],
  [90, "4a370156-5b2d-4a82-b74a-3cb85d3a3b6b"],
  [93, "6ef3899d-16e0-4fdf-a512-51bc14b5fd89"],
];

const tmpDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ra-gate-ledger-test-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

interface RawLedger {
  readonly version: number;
  readonly entries: ReadonlyArray<Record<string, unknown> & { readonly id: string }>;
}
const committedText = (): string => readFileSync(COMMITTED_LEDGER, "utf8");
const committedRaw = (): RawLedger => JSON.parse(committedText()) as RawLedger;

function underpoweredVerdict(liftPp: number): Pick<
  GateVerdict,
  "decision" | "aggregate" | "rationale" | "baselineVariantId" | "candidateVariantId"
> {
  return {
    decision: "underpowered",
    aggregate: { liftPp, tokenOverheadPct: 2, billedTokenOverheadPct: 7, tiersCovered: 1 },
    rationale: "too few runs",
    baselineVariantId: "base",
    candidateVariantId: "cand",
  };
}

describe("gate ledger: tolerant schema decodes the committed entries", () => {
  for (const [n, id] of PREVIOUSLY_FAILING) {
    it(`decodes entry ${n} (${id})`, () => {
      const raw = committedRaw().entries.find((e) => e.id === id);
      expect(raw).toBeDefined();
      expect(() => Schema.decodeUnknownSync(ImprovementEntrySchema)(raw)).not.toThrow();
    });
  }
});

describe("gate ledger: strict loader", () => {
  it("loads the committed ledger and a load then save is byte-equal", async () => {
    const text = committedText();
    expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2));
    const ledger = await Effect.runPromise(loadGateLedger(COMMITTED_LEDGER));
    expect(ledger.entries.length).toBeGreaterThanOrEqual(93);

    const out = join(makeTempDir(), "round-trip.json");
    await Effect.runPromise(saveGateLedger(out, ledger));
    expect(readFileSync(out, "utf8")).toBe(text);
  });

  it("preserves correction and attribution through load and save", async () => {
    const dir = makeTempDir();
    const out = join(dir, "copy.json");
    const ledger = await Effect.runPromise(loadGateLedger(COMMITTED_LEDGER));
    await Effect.runPromise(saveGateLedger(out, ledger));
    const reloaded = await Effect.runPromise(loadGateLedger(out));

    const raw = committedRaw();
    const withCorrection = raw.entries.filter((e) => e.correction !== undefined);
    const withAttribution = raw.entries.filter((e) => e.attribution !== undefined);
    expect(withCorrection.length).toBeGreaterThan(0);
    expect(withAttribution.length).toBeGreaterThan(0);
    for (const e of withCorrection) {
      expect(reloaded.entries.find((r) => r.id === e.id)?.correction).toEqual(e.correction as never);
    }
    for (const e of withAttribution) {
      expect(reloaded.entries.find((r) => r.id === e.id)?.attribution).toEqual(e.attribution as never);
    }
    const nulls = raw.entries.filter((e) => e.tokenOverheadPct === null);
    expect(nulls.length).toBeGreaterThan(0);
    for (const e of nulls) {
      expect(reloaded.entries.find((r) => r.id === e.id)?.tokenOverheadPct).toBeNull();
    }
  });

  it("returns an empty ledger when the file does not exist", async () => {
    const ledger = await Effect.runPromise(loadGateLedger(join(makeTempDir(), "missing.json")));
    expect(ledger).toEqual(emptyGateLedger());
  });

  it("fails with a typed error naming the path on corrupt JSON", async () => {
    const path = join(makeTempDir(), "corrupt.json");
    writeFileSync(path, "{ not json", "utf8");
    const err = await Effect.runPromise(Effect.flip(loadGateLedger(path)));
    expect(err._tag).toBe("GateLedgerLoadError");
    expect(err.path).toBe(path);
    expect(err.message).toContain(path);
  });

  it("fails with a typed error naming the path on a wrong-shape file", async () => {
    const path = join(makeTempDir(), "wrong-shape.json");
    writeFileSync(path, JSON.stringify({ version: 1, entries: [{ id: 7 }] }), "utf8");
    const err = await Effect.runPromise(Effect.flip(loadGateLedger(path)));
    expect(err._tag).toBe("GateLedgerLoadError");
    expect(err.path).toBe(path);
    expect(err.message).toContain(path);
  });

  it("fails with a typed error when the path is unreadable for a reason other than ENOENT", async () => {
    // A directory exists but cannot be read as a file: EISDIR, not ENOENT.
    const dir = makeTempDir();
    const err = await Effect.runPromise(Effect.flip(loadGateLedger(dir)));
    expect(err._tag).toBe("GateLedgerLoadError");
    expect(err.path).toBe(dir);
  });
});

describe("gate ledger: underpowered is inconclusive and never pins", () => {
  it("books status inconclusive with no regression baseline on positive lift", () => {
    const next = recordGateOutcome(emptyGateLedger(), {
      id: "u-1",
      createdAt: "2026-12-16T00:00:00.000Z",
      weakness: "w",
      hypothesis: "h",
      metric: "pass-rate",
      verdict: underpoweredVerdict(1.04),
    });
    const entry = next.entries[0]!;
    expect(entry.decision).toBe("underpowered");
    expect(entry.status).toBe("inconclusive");
    expect(entry.regressionBaseline).toBeUndefined();
  });
});
