// Run: bun test packages/reasoning/tests/kernel/destructive-effect-is-write.test.ts --timeout 15000
// A tool declared `effect: "destructive"` (`ToolEffect` in @reactive-agents/tools) is a write
// to the kernel: never read, never plan-recon eligible. RED-ON-CUT: drop the "destructive"
// arm in toolEffectClass, isWorkspaceWriteTool or the recon `effect === "read"` filter.
import { describe, expect, it } from "bun:test";
import { toolEffectClass } from "../../src/kernel/capabilities/comprehend/requested-write.js";
import { reconEligibleSchemas, type PlanReconInput } from "../../src/kernel/policy/plan-recon.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";

const destructive = { name: "drop_table", description: "Drop a table.", parameters: [], effect: "destructive" as const };
const read = { name: "list_tables", description: "List tables.", parameters: [], effect: "read" as const };

describe("effect: destructive", () => {
  it("toolEffectClass classes it as write, whatever its name verb says", () => {
    expect(toolEffectClass(destructive)).toBe("write");
    expect(toolEffectClass({ name: "get_thing", effect: "destructive" })).toBe("write");
  });

  it("is not plan-recon eligible; read tools still are", () => {
    const input: PlanReconInput = {
      posture: "plan",
      harness: resolveHarnessConfig({ planRecon: true }),
      allToolSchemas: [destructive, read],
      availableToolSchemas: [destructive, read],
    };
    expect(reconEligibleSchemas(input).map((t) => t.name)).toEqual(["list_tables"]);
  });
});
