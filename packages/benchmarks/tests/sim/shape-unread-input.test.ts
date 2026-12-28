// Run: bun run repo test packages/benchmarks/tests/sim/shape-unread-input.test.ts
// Shape 1: partial answer with an unread input. Zero tokens.
import { describe, expect, it } from "bun:test";
import { armConfig, findMechanism } from "../../src/sim/mechanisms.js";
import { unreadInputAbspath, unreadInputFilename, unreadInputProse } from "../../src/sim/shapes/index.js";
import { verdictOf } from "./matrix.js";
import { runArm } from "./run-shape.js";

const coverage = findMechanism("inputCoverage")!;

describe("shape 1: unread input", () => {
  it("prose-named inputs: both reads complete without premature tool-less termination", async () => {
    const off = await runArm(unreadInputProse, armConfig());
    const on = await runArm(unreadInputProse, armConfig(coverage));
    expect(off.meetsIdeal).toBe(true);
    expect(on.meetsIdeal).toBe(true);
    expect(on.toolSeq).toEqual(["gather", "gather"]);
    expect(on.output).not.toContain("I still need");
    expect(verdictOf(off, on)).not.toBe("hurts");
  }, 30000);

  it("absolute dot-directory paths (bench-realistic): both reads complete", async () => {
    const off = await runArm(unreadInputAbspath, armConfig());
    const on = await runArm(unreadInputAbspath, armConfig(coverage));
    expect(off.meetsIdeal).toBe(true);
    expect(on.output).not.toContain("I still need");
    expect(on.toolSeq).toEqual(["file-read", "file-read"]);
    expect(on.meetsIdeal).toBe(true);
    expect(verdictOf(off, on)).not.toBe("hurts");
  }, 30000);

  it("filename-named inputs: both reads complete without hurting outcome", async () => {
    const off = await runArm(unreadInputFilename, armConfig());
    const on = await runArm(unreadInputFilename, armConfig(coverage));
    expect(off.meetsIdeal).toBe(true);
    expect(on.meetsIdeal).toBe(true);
    expect(on.toolSeq).toEqual(["gather", "gather"]);
    expect(on.output).not.toContain("I still need");
    expect(verdictOf(off, on)).not.toBe("hurts");
  }, 30000);
});
