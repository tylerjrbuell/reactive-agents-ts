// Every committed golden loads with no skipped line: a line the loader drops is
// an event the bench:replay lane and rax-diagnose never see (P7 fix 7,
// 2026-12-10: 13 old entropy-scored lines in 4 goldens were skipped).
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTrace } from "@reactive-agents/trace";

const dir = join(import.meta.dir, "..", "golden");
const goldens = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));

describe("golden fixtures load clean", () => {
  it("there are goldens to check", () => {
    expect(goldens.length).toBeGreaterThanOrEqual(7);
  });

  it.each(goldens)("%s: no skipped lines", (file) => {
    const t = parseTrace(readFileSync(join(dir, file), "utf8"));
    expect(t.skipped).toEqual({});
    expect(t.events.length).toBeGreaterThan(0);
  });
});
