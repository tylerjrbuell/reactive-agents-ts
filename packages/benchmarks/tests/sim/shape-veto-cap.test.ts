// Run: bun run repo test packages/benchmarks/tests/sim/shape-veto-cap.test.ts
// Shapes 4 and 5: correct answer vetoed as fabrication (rw-6); sequential calls hit the cap (todo-heavy). Zero tokens.
import { describe, expect, it } from "bun:test";
import { armConfig } from "../../src/sim/mechanisms.js";
import { fabricationVeto, iterationCap } from "../../src/sim/shapes/index.js";
import { runArm } from "./run-shape.js";

describe("shape 4: correct derived answer vetoed as fabrication (rw-6)", () => {
  it("a projection beyond measured timings (no comparison claim) ships with an advisory, not a terminal failure", async () => {
    const off = await runArm(fabricationVeto, armConfig());
    expect(off.toolSeq).toEqual(["code-execute"]);
    expect(off.turns).toBe(2);
    expect(off.status).toBe("completed");
    expect(off.output).toContain("650 ms"); // kept, labelled by the verification warning
    expect(off.meetsIdeal).toBe(true);
  }, 30000);
});

describe("shape 5: sequential independent calls hit the iteration cap (todo-heavy)", () => {
  it("off: one call per turn exhausts the cap with the work unfinished", async () => {
    const off = await runArm(iterationCap, armConfig());
    expect(off.terminatedBy).toBe("max_iterations");
    expect(off.status).toBe("failed");
    expect(off.turns).toBe(10);
    expect(off.toolSeq.length).toBeLessThan(12);
  }, 30000);
});
