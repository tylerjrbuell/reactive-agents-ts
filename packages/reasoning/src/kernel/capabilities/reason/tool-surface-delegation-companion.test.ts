// Run: bun run repo test packages/reasoning/src/kernel/capabilities/reason/tool-surface-delegation-companion.test.ts
//
// Delegation companion: `manage-agents` is on the model's surface iff a spawn
// or agent-* tool is, in every prune path. The spawn tool descriptions tell
// the model to call `manage-agents` to await a background child; live reports
// (2026-12-08): "I can't call manage-agents (not in tool list)".
//
// RED-ON-CUT: delete the `delegationCompanion(...)` call in `resolveToolSurface`
// (tool-surface.ts) -> every "offered with a spawn tool" cell fails.
import { describe, it, expect } from "bun:test";
import { resolveToolSurface, delegationCompanion } from "./tool-surface.js";
import { isDelegationTool } from "../../state/kernel-constants.js";
import type { ToolSchema } from "../attend/tool-formatting.js";
import { resolveHarnessConfig } from "../../../harness-config.js";

const mk = (name: string, description: string): ToolSchema =>
  ({ name, description, parameters: [] }) as ToolSchema;

const SPAWN = mk("spawn-agent", "Delegate a sub-task to a child agent");
const MANAGE = mk("manage-agents", "List, steer, stop or await this run's sub-agents");
const META = [
  mk("recall", "Recall a stored value"),
  mk("discover-tools", "List tools available beyond the current surface"),
];
const filler = (n: number): ToolSchema[] =>
  Array.from({ length: n }, (_, i) => mk(`filler-${i}`, `zzq${i}`));

const base = {
  finalAnswerSchema: mk("final-answer", "Emit the final answer"),
  lazyMode: true,
  pressureCritical: false,
  hasClassification: false,
  requiredTools: [] as readonly string[],
  relevantTools: [] as readonly string[],
  allowedTools: [] as readonly string[],
  toolsUsed: [] as readonly string[],
  discovered: [] as readonly string[],
  gateBlockedTools: [] as readonly string[],
  missingRequiredTools: [] as readonly string[],
  pruneMinTools: 15,
  harness: resolveHarnessConfig({ toolIndex: false }),
  // Permitted but not offered (the caller narrowed the offered set): the one way
  // a non-MCP tool is missing from the surface, so the rule has work to do.
  catalog: [MANAGE] as readonly ToolSchema[],
};

const names = (r: { visible: readonly ToolSchema[] }) => r.visible.map((t) => t.name);
// A large surface so the within-budget rule does not short-circuit the prune.
const BIG = [SPAWN, ...filler(20), ...META];

describe("isDelegationTool", () => {
  it("matches spawn-agent, spawn-agents and agent-*, not manage-agents", () => {
    expect(isDelegationTool("spawn-agent")).toBe(true);
    expect(isDelegationTool("spawn-agents")).toBe(true);
    expect(isDelegationTool("agent-researcher")).toBe(true);
    expect(isDelegationTool("manage-agents")).toBe(false);
  });
});

describe("delegation companion per prune path", () => {
  it("lazy + classifier: spawn-agent classified relevant, manage-agents is offered", () => {
    const r = resolveToolSurface({ ...base, augmented: BIG, hasClassification: true, relevantTools: ["spawn-agent"] });
    expect(names(r)).toContain("spawn-agent");
    expect(names(r)).toContain("manage-agents");
    expect(r.reasons.get("manage-agents")).toContain("delegation companion");
  });

  it("non-lazy classifier prune: manage-agents is offered", () => {
    const r = resolveToolSurface({ ...base, augmented: BIG, lazyMode: false, hasClassification: true, relevantTools: ["spawn-agent"] });
    expect(names(r)).toContain("spawn-agent");
    expect(names(r)).toContain("manage-agents");
  });

  it("lazy keyword heuristic (no classification): task names spawn-agent, manage-agents is offered", () => {
    const r = resolveToolSurface({ ...base, augmented: BIG, taskText: "delegate the work" });
    expect(names(r)).toContain("spawn-agent");
    expect(names(r)).toContain("manage-agents");
  });

  // Not discriminating (the never-prune-to-meta-only fallback restores the whole
  // surface, manage-agents included); pins that no fallback path drops it.
  it("never-prune-to-meta-only fallback: spawn-agent and manage-agents both survive", () => {
    const r = resolveToolSurface({
      ...base,
      augmented: BIG,
      hasClassification: true,
      relevantTools: ["nothing-registered"],
      taskText: "delegate the work",
    });
    expect(names(r)).toContain("spawn-agent");
    expect(names(r)).toContain("manage-agents");
  });

  it("discover mode: a discovered spawn-agent brings manage-agents", () => {
    const harness = resolveHarnessConfig({ toolIndex: false, disclosureMode: "discover" });
    const r = resolveToolSurface({ ...base, harness, augmented: BIG, discovered: ["spawn-agent"] });
    expect(names(r)).toContain("spawn-agent");
    expect(names(r)).toContain("manage-agents");
  });

  it("allocator (auto, tool index on): spawn-agent used, manage-agents is offered", () => {
    const harness = resolveHarnessConfig({});
    const r = resolveToolSurface({ ...base, harness, augmented: BIG, toolsUsed: ["spawn-agent"] });
    expect(names(r)).toContain("spawn-agent");
    expect(names(r)).toContain("manage-agents");
  });

  it("catalog-only manage-agents (pre-filtered out of augmented) still joins", () => {
    const r = resolveToolSurface({
      ...base,
      augmented: [SPAWN, ...filler(20), ...META],
      catalog: [MANAGE],
      hasClassification: true,
      relevantTools: ["spawn-agent"],
    });
    expect(names(r)).toContain("manage-agents");
    expect(r.universe.map((t) => t.name)).toContain("manage-agents");
  });

  it("spawn-agents and agent-* tools also bring it", () => {
    for (const spawn of ["spawn-agents", "agent-researcher"]) {
      const r = resolveToolSurface({
        ...base,
        augmented: [mk(spawn, "delegate"), MANAGE, ...filler(20), ...META],
        hasClassification: true,
        relevantTools: [spawn],
      });
      expect(names(r)).toContain("manage-agents");
    }
  });

  it("stable tool list: pinned list carries manage-agents with the spawn tool", () => {
    const harness = resolveHarnessConfig({ toolIndex: false, stableToolList: true });
    const r = resolveToolSurface({ ...base, harness, augmented: BIG, hasClassification: true, relevantTools: ["spawn-agent"] });
    expect(names(r)).toContain("manage-agents");
  });
});

describe("delegation companion stays honest", () => {
  it("no spawn tool on the surface: manage-agents is not offered", () => {
    const noSpawn = BIG.filter((t) => t !== SPAWN);
    const r = resolveToolSurface({ ...base, augmented: noSpawn, hasClassification: true, relevantTools: ["filler-0"] });
    expect(names(r)).not.toContain("spawn-agent");
    expect(names(r)).not.toContain("manage-agents");
    const nonLazy = resolveToolSurface({ ...base, augmented: noSpawn, lazyMode: false, hasClassification: true, relevantTools: ["filler-0"] });
    expect(names(nonLazy)).not.toContain("manage-agents");
  });

  it("manage-agents not registered: it is not invented", () => {
    const r = resolveToolSurface({
      ...base,
      augmented: BIG,
      catalog: [],
      hasClassification: true,
      relevantTools: ["spawn-agent"],
    });
    expect(names(r)).toContain("spawn-agent");
    expect(names(r)).not.toContain("manage-agents");
  });

  it("contract deny-list beats the companion", () => {
    const r = resolveToolSurface({
      ...base,
      augmented: BIG,
      hasClassification: true,
      relevantTools: ["spawn-agent"],
      forbiddenTools: ["manage-agents"],
    });
    expect(names(r)).not.toContain("manage-agents");
  });

  it("a non-empty allowlist without manage-agents does not gain it, offered or not", () => {
    const r = resolveToolSurface({
      ...base,
      augmented: [MANAGE, ...BIG],
      hasClassification: true,
      relevantTools: ["spawn-agent"],
      allowedTools: ["spawn-agent"],
    });
    expect(names(r)).not.toContain("manage-agents");
  });

  it("pressure-critical (non-lazy) final-answer-only arm is not widened", () => {
    const r = resolveToolSurface({ ...base, augmented: BIG, lazyMode: false, pressureCritical: true });
    expect(names(r)).not.toContain("manage-agents");
  });
});

describe("delegationCompanion (shared rule, plan-execute step selection)", () => {
  it("returns the companion for a spawn-scoped step and nothing otherwise", () => {
    expect(delegationCompanion([SPAWN], [SPAWN, MANAGE], [])).toEqual([MANAGE]);
    expect(delegationCompanion([mk("web-search", "x")], [SPAWN, MANAGE], [])).toEqual([]);
    expect(delegationCompanion([SPAWN], [SPAWN], [])).toEqual([]);
    expect(delegationCompanion([SPAWN], [SPAWN, MANAGE], ["spawn-agent"])).toEqual([]);
    expect(delegationCompanion([SPAWN, MANAGE], [SPAWN, MANAGE], [])).toEqual([]);
  });
});
