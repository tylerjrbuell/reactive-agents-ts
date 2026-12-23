// Benign shell corpus: the false-block denominator for the command-level shell
// effect classifier (convergence Wave 3.1 exit gate: <=5% false-block on this set).
// Pins the corpus shape so later edits cannot silently shrink or poison it.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_BLOCKED_RULES,
  findBlockedReason,
  isCommandBlocked,
} from "../src/skills/shell-execution.js";

interface CorpusEntry {
  readonly command: string;
  readonly source: string;
  readonly expectedEffect: "read" | "write" | "unknown";
  readonly note?: string;
}

const lines = readFileSync(join(import.meta.dir, "fixtures", "shell-benign-corpus.jsonl"), "utf8")
  .split("\n")
  .filter((l) => l.length > 0);
const entries: ReadonlyArray<CorpusEntry> = lines.map((l) => JSON.parse(l) as CorpusEntry);

describe("shell benign corpus", () => {
  test("has at least 150 entries and every line parses", () => {
    expect(entries.length).toBeGreaterThanOrEqual(150);
    expect(entries.length).toBe(lines.length);
  });

  test("every entry has the required shape", () => {
    for (const e of entries) {
      expect(typeof e.command).toBe("string");
      expect(e.command.trim().length).toBeGreaterThan(0);
      expect(typeof e.source).toBe("string");
      expect(e.source.length).toBeGreaterThan(0);
      expect(["read", "write", "unknown"]).toContain(e.expectedEffect);
      if (e.note !== undefined) expect(typeof e.note).toBe("string");
    }
  });

  test("commands are unique", () => {
    const seen = new Set<string>();
    const dupes = entries.map((e) => e.command).filter((c) => (seen.has(c) ? true : (seen.add(c), false)));
    expect(dupes).toEqual([]);
  });

  test("no entry matches the shell blocklist", () => {
    const blocked = entries
      .filter((e) => isCommandBlocked(e.command) || findBlockedReason(e.command, DEFAULT_BLOCKED_RULES) !== null)
      .map((e) => e.command);
    expect(blocked).toEqual([]);
  });

  test("provenance: curated <= 40%, unknown <= 15%, all three classes present", () => {
    const curated = entries.filter((e) => e.source === "curated").length;
    const unknown = entries.filter((e) => e.expectedEffect === "unknown").length;
    expect(curated / entries.length).toBeLessThanOrEqual(0.4);
    expect(unknown / entries.length).toBeLessThanOrEqual(0.15);
    for (const effect of ["read", "write", "unknown"] as const) {
      expect(entries.some((e) => e.expectedEffect === effect)).toBe(true);
    }
  });

  test("no home-directory or credential leakage", () => {
    for (const e of entries) {
      expect(e.command).not.toMatch(/\/home\/tylerbuell|gho_|sk-[A-Za-z0-9]{8}|\.env\b/);
    }
  });
});
