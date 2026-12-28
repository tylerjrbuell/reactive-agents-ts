// Run: bun test packages/reasoning/tests/kernel/destructive-effect-is-write.test.ts --timeout 15000
// A tool declared `effect: "destructive"` (`ToolEffect` in @reactive-agents/tools) is a write
// to the kernel: never read. RED-ON-CUT: drop the "destructive" arm in toolEffectClass.
import { describe, expect, it } from "bun:test";
import { toolEffectClass } from "../../src/kernel/capabilities/comprehend/requested-write.js";

const destructive = { name: "drop_table", description: "Drop a table.", parameters: [], effect: "destructive" as const };

describe("effect: destructive", () => {
  it("toolEffectClass classes it as write, whatever its name verb says", () => {
    expect(toolEffectClass(destructive)).toBe("write");
    expect(toolEffectClass({ name: "get_thing", effect: "destructive" })).toBe("write");
  });
});
