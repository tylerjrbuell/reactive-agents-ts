// Run: bun test apps/cortex/server/tests/docs-ontology-wording.test.ts
//
// The Cortex guides use the ontology's terms (wiki/Architecture/Design-Specs/2026-12-01-reactive-agents-ontology.md).
// This pins the retired synonyms out of apps/cortex/AGENTS.md and README.md prose.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const RETIRED: readonly (readonly [RegExp, string])[] = [
  [/agentic os/i, "agentic OS"],
  [/reasoning harness/i, "reasoning harness"],
  [/meta-loop/i, "meta-loop"],
  [/react kernel/i, "ReAct kernel"],
  [/capability tools/i, "capability tools (say built-in tools)"],
  [/terminal (verify )?gate/i, "terminal gate (say exit gate)"],
  [/terminal decision/i, "terminal decision (say exit gate)"],
  [/\bRI dispatcher\b/i, "RI dispatcher"],
  [/\bactuators?\b/i, "actuators"],
  [/reasoning pass/i, "reasoning pass"],
  [/model turn/i, "model turn (say iteration)"],
];

const cortexRoot = join(import.meta.dir, "..", "..");

describe("Cortex guides use the ontology's words", () => {
  for (const file of ["AGENTS.md", "README.md"]) {
    it(`${file} has no retired term`, () => {
      const text = readFileSync(join(cortexRoot, file), "utf8");
      const found = RETIRED.filter(([re]) => re.test(text)).map(([, label]) => label);
      expect(found).toEqual([]);
    });
  }
});
