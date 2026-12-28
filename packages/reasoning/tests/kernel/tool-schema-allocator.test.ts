// Run: bun test packages/reasoning/tests/kernel/tool-schema-allocator.test.ts --timeout 20000
//
// The tool schema allocator (spec wiki/Architecture/Design-Specs/2026-12-01-tool-schema-allocator.md):
// one pure function owns the size of the tools array each turn. Pins, one per
// rule, at the function (allocateToolSchemas) and at the surface resolver that
// applies it (resolveToolSurface), plus the mode mapping:
//   1. pinned tools ship full and are never hidden by the budget; the overrun is recorded
//   1b. on the local tier a pinned tool ships compact
//   2. a tool whose last call failed argument validation ships full (local too)
//   3. ranked tools ship compact while they fit; the fill stops at the first that does not
//   4. the rest are index lines; a surface never ships harness tools only
//   modes: "all" ignores the budget; "index" aliases "auto"; "discover" ships no
//   domain schema until discovered, then the pinned rule
//
// RED-ON-CUT (run 2026-12-01, each restored after):
//   - rule 1: drop `input.pinned.has` from the pinned branch -> "pinned ... overrun" and "focused" cells fail
//   - rule 1b: ship pinned tools full on every tier -> "local tier" cells fail
//   - rule 2: drop the promoted branch -> both "promoted" cells fail
//   - rule 3: `continue` instead of `break` in the fill -> "stops at the first" fails
//   - rule 4 floor: drop `floorPick` -> "never harness tools only" fails
//   - "all": run the auto fill for mode "all" -> "all ignores the budget" fails
//   - alias: map "index" to the discover switches -> the alias cell fails
import { describe, it, expect } from "bun:test";
import {
  allocateToolSchemas,
  argumentErrorTools,
  calledOkTools,
  compactSuccessTools,
  type AllocatorInput,
  type SchemaCost,
} from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { resolveToolSurface, type ToolSurfaceInputs } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { resolveHarnessConfig, fromDisclosureMode } from "../../src/harness-config.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

const tool = (name: string): ToolSchema => ({ name, description: `${name} tool`, parameters: [] });

/** Synthetic cost: full and compact tokens per tool name (defaults 100 / 40). */
const costOf = (full: Readonly<Record<string, number>> = {}, compact: Readonly<Record<string, number>> = {}): SchemaCost => ({
  full: (ts) => full[ts.name] ?? 100,
  compact: (ts) => compact[ts.name] ?? 40,
});

const alloc = (over: Partial<AllocatorInput>) =>
  allocateToolSchemas({
    mode: "auto",
    tools: [],
    pinned: new Set(),
    promoted: new Set(),
    ranked: [],
    budget: 4000,
    tier: "frontier",
    cost: costOf(),
    ...over,
  });

const presentation = (a: ReturnType<typeof alloc>, name: string) => a.entries.get(name)?.presentation;
const reason = (a: ReturnType<typeof alloc>, name: string) => a.entries.get(name)?.reason;

describe("allocateToolSchemas: fill order", () => {
  it("rule 1: pinned tools ship full even past the budget; the overrun is recorded", () => {
    const a = alloc({
      tools: [tool("a/one"), tool("a/two")],
      pinned: new Set(["a/one", "a/two"]),
      budget: 500,
      cost: costOf({ "a/one": 300, "a/two": 300 }),
    });
    expect(presentation(a, "a/one")).toBe("full");
    expect(presentation(a, "a/two")).toBe("full");
    expect(a.spent).toBe(600);
    expect(a.overrun).toBe(100);
    expect(a.budget).toBe(500);
  });

  it("rule 1b: on the local tier a pinned tool ships compact", () => {
    const a = alloc({ tools: [tool("a/one")], pinned: new Set(["a/one"]), tier: "local" });
    expect(presentation(a, "a/one")).toBe("compact");
    expect(reason(a, "a/one")).toBe("pinned");
    expect(a.spent).toBe(40);
  });

  it("rule 2: a promoted tool ships full, on the local tier too", () => {
    const a = alloc({ tools: [tool("a/one"), tool("a/two")], pinned: new Set(["a/one"]), promoted: new Set(["a/one", "a/two"]), tier: "local" });
    expect(presentation(a, "a/one")).toBe("full");
    expect(reason(a, "a/one")).toBe("promoted");
    expect(presentation(a, "a/two")).toBe("full");
  });

  it("rule 3: ranked tools ship compact in rank order; the fill stops at the first that does not fit", () => {
    const a = alloc({
      tools: [tool("m/small"), tool("m/big"), tool("m/rel")],
      ranked: ["m/rel", "m/big", "m/small"],
      budget: 300,
      cost: costOf({}, { "m/rel": 200, "m/big": 400, "m/small": 50 }),
    });
    expect(presentation(a, "m/rel")).toBe("compact");
    expect(reason(a, "m/rel")).toBe("ranked");
    // big does not fit; small would, but it ranks below big: index, never a jump ahead.
    expect(presentation(a, "m/big")).toBe("index");
    expect(reason(a, "m/big")).toBe("budget");
    expect(presentation(a, "m/small")).toBe("index");
    expect(a.spent).toBe(200);
    expect(a.overrun).toBe(0);
  });

  it("rule 3: unranked tools fill compact after the ranked ones, in configured order", () => {
    const a = alloc({ tools: [tool("m/a"), tool("m/b"), tool("m/c")], ranked: ["m/c"], budget: 85 });
    expect(presentation(a, "m/c")).toBe("compact");
    expect(presentation(a, "m/a")).toBe("compact");
    expect(presentation(a, "m/b")).toBe("index");
    expect(reason(a, "m/b")).toBe("index");
  });

  it("rule 4: a surface never ships harness tools only (the first candidate ships compact, overrun recorded)", () => {
    const meta: ToolSchema = { name: "recall", description: "Read", parameters: [], scope: "harness" };
    const a = alloc({ tools: [meta, tool("m/a"), tool("m/b")], ranked: ["m/b"], budget: 10, cost: costOf({ recall: 0 }) });
    expect(presentation(a, "recall")).toBe("full");
    expect(presentation(a, "m/b")).toBe("compact");
    expect(reason(a, "m/b")).toBe("floor");
    expect(presentation(a, "m/a")).toBe("index");
    expect(a.overrun).toBe(30);
  });

  it('"all" ships every tool full and ignores the budget', () => {
    const a = alloc({ mode: "all", tools: [tool("m/a"), tool("m/b")], budget: 10 });
    expect([presentation(a, "m/a"), presentation(a, "m/b")]).toEqual(["full", "full"]);
    expect(reason(a, "m/a")).toBe("all");
    expect(a.budget).toBeUndefined();
    expect(a.overrun).toBe(0);
    expect(a.spent).toBe(200);
  });

  it('"disclosed" presents a chosen set by the pinned rule, never indexes', () => {
    const a = alloc({ mode: "disclosed", tools: [tool("m/a"), tool("m/b")], pinned: new Set(["m/a"]), budget: 10, tier: "local" });
    expect([presentation(a, "m/a"), presentation(a, "m/b")]).toEqual(["compact", "compact"]);
    expect([reason(a, "m/a"), reason(a, "m/b")]).toEqual(["pinned", "disclosed"]);
  });

  it('"disclosed" compacts non-essential full schemas when spent > budget before recording overrun', () => {
    const a = alloc({
      mode: "disclosed",
      tools: [tool("m/a"), tool("m/b"), tool("m/c")],
      budget: 220,
      tier: "mid",
      cost: costOf({ "m/a": 120, "m/b": 120, "m/c": 120 }, { "m/a": 40, "m/b": 40, "m/c": 40 }),
    });
    expect(presentation(a, "m/a")).toBe("compact");
    expect(presentation(a, "m/b")).toBe("compact");
    expect(presentation(a, "m/c")).toBe("full");
    expect(a.spent).toBe(200);
    expect(a.overrun).toBe(0);
  });
});

describe("argumentErrorTools: the last call decides", () => {
  const obs = (name: string, ok: boolean, content: string) =>
    makeStep("observation", content, { observationResult: makeObservationResult(name, ok, content) });

  it("a validation failure promotes; a later success clears it; other failures do not promote", () => {
    const steps = [
      obs("notion/create-pages", false, '[Tool error: Missing required parameter "parent". Valid call: ...]'),
      obs("notion/search", false, '[Tool error: Parameter "query" expected string, got number]'),
      obs("notion/search", true, "results"),
      obs("web-search", false, "[Tool error: request timed out]"),
    ];
    expect([...argumentErrorTools(steps)]).toEqual(["notion/create-pages"]);
  });
});

// ── The resolver applies it ──────────────────────────────────────────────────
const MCP = Array.from({ length: 12 }, (_, i) => tool(`notion/tool-${i}`));
const OWN = tool("coin-price");
const META = tool("final-answer");
const base = (over: Partial<ToolSurfaceInputs> = {}): ToolSurfaceInputs => ({
  augmented: [...MCP, OWN, META],
  finalAnswerSchema: META,
  lazyMode: true,
  pressureCritical: false,
  hasClassification: false,
  requiredTools: [],
  relevantTools: [],
  allowedTools: [...MCP, OWN].map((t) => t.name),
  toolsUsed: [],
  discovered: [],
  gateBlockedTools: [],
  missingRequiredTools: [],
  pruneMinTools: 15,
  taskText: "Read notion tool-3 and report the price",
  harness: resolveHarnessConfig(fromDisclosureMode("auto")),
  allocator: { budget: 500, tier: "frontier", cost: costOf() },
  ...over,
});
const visible = (s: ReturnType<typeof resolveToolSurface>) => s.visible.map((t) => t.name);

describe("resolveToolSurface under the allocator (disclosure: auto, opt-in)", () => {
  it("auto: own tool pinned full, ranked tool compact, the rest indexed with a reason", () => {
    const s = resolveToolSurface(base());
    expect(s.allocation?.mode).toBe("auto");
    expect(s.allocation?.entries.get("coin-price")?.presentation).toBe("full");
    expect(s.allocation?.entries.get("notion/tool-3")?.presentation).toBe("compact");
    expect(visible(s)).toContain("notion/tool-3");
    const indexed = MCP.filter((t) => s.allocation?.entries.get(t.name)?.presentation === "index");
    expect(indexed.length).toBeGreaterThan(0);
    for (const t of indexed) {
      expect(visible(s)).not.toContain(t.name);
      expect(s.reasons.get(t.name)).toMatch(/^hidden: listed in the tool index \((relevant, but past the tool-schema budget|not ranked relevant to the task); a call by name ships its full schema next turn\)$/);
      const entry = s.allocation?.entries.get(t.name);
      expect(entry?.tokens).toBe(0);
      expect(entry?.reason === "index" || entry?.reason === "budget").toBe(true);
      // Calling it by name still resolves.
      expect(s.universe.map((u) => u.name)).toContain(t.name);
    }
    // Presentation, rule and tokens are the structured record, not the reason string.
    expect(s.allocation?.entries.get("notion/tool-3")).toEqual({ presentation: "compact", reason: "ranked", tokens: 40 });
    expect(s.reasons.get("notion/tool-3")).toBe("visible: admitted in relevance rank within the tool-schema budget");
  });

  it("spent counts what ships, and the record says so (budget, overrun)", () => {
    const s = resolveToolSurface(base());
    const shipped = s.visible.reduce((n, t) => n + (s.allocation?.entries.get(t.name)?.tokens ?? 0), 0);
    expect(s.allocation?.spent).toBe(shipped);
    expect(s.allocation?.budget).toBe(500);
    expect(s.allocation?.overrun).toBe(0);
  });

  it("a tool called successfully, a focused tool and a discovered tool are pinned full", () => {
    const s = resolveToolSurface(base({
      discovered: ["notion/tool-9"],
      allocator: { budget: 500, tier: "frontier", cost: costOf(), calledOk: ["notion/tool-7"], focused: ["notion/tool-8"] },
    }));
    for (const name of ["notion/tool-7", "notion/tool-8", "notion/tool-9"]) {
      expect(s.allocation?.entries.get(name)).toMatchObject({ presentation: "full", reason: "pinned" });
      expect(visible(s)).toContain(name);
    }
  });

  it("local tier: pinned tools ship compact unless promoted by an argument error", () => {
    const s = resolveToolSurface(base({
      allocator: { budget: 500, tier: "local", cost: costOf(), argumentErrors: new Set(["notion/tool-5"]) },
    }));
    expect(s.allocation?.entries.get("coin-price")?.presentation).toBe("compact");
    expect(s.allocation?.entries.get("notion/tool-5")).toMatchObject({ presentation: "full", reason: "promoted" });
  });

  it('"index" is an alias of "auto": the same surface', () => {
    const viaIndex = resolveToolSurface(base({ harness: resolveHarnessConfig(fromDisclosureMode("index")) }));
    const viaAuto = resolveToolSurface(base({ harness: resolveHarnessConfig(fromDisclosureMode("auto")) }));
    expect(visible(viaIndex)).toEqual(visible(viaAuto));
    expect([...(viaIndex.allocation?.entries ?? [])]).toEqual([...(viaAuto.allocation?.entries ?? [])]);
  });

  it('"all" ships every permitted tool full and ignores the budget', () => {
    const s = resolveToolSurface(base({ harness: resolveHarnessConfig(fromDisclosureMode("full")), lazyMode: false, allocator: { budget: 500, tier: "local", cost: costOf() } }));
    expect(visible(s)).toEqual(expect.arrayContaining([...MCP, OWN].map((t) => t.name)));
    expect(s.allocation?.mode).toBe("all");
    expect([...(s.allocation?.entries.values() ?? [])].every((e) => e.presentation === "full")).toBe(true);
    expect(s.allocation?.spent).toBeGreaterThan(500);
    expect(s.allocation?.overrun).toBe(0);
  });

  it('"discover": no domain schema before discovery; a discovered tool then ships by the pinned rule', () => {
    const strict = resolveHarnessConfig(fromDisclosureMode("discover"));
    // The default task text names `tool-3`; a named tool is promoted under discover too
    // (tool-surface-named.test.ts), so this cell uses a task that names none.
    const before = resolveToolSurface(base({ harness: strict, augmented: [...MCP, META], taskText: "Report the price" }));
    expect(visible(before).filter((n) => n.startsWith("notion/"))).toEqual([]);
    const after = resolveToolSurface(base({ harness: strict, augmented: [...MCP, META], discovered: ["notion/tool-2"], allocator: { budget: 500, tier: "local", cost: costOf() } }));
    expect(visible(after)).toContain("notion/tool-2");
    expect(after.allocation?.entries.get("notion/tool-2")).toMatchObject({ presentation: "compact", reason: "pinned" });
  });
});

// ── G1: native-FC index stubs are billed against the budget ──────────────────
// A/B 2026-12-01 (wiki/Research/Harness-Reports/2026-12-01-tool-schema-allocator-ablation-rerun.md):
// 30-32 stubs at 61-68 tokens rode outside a 4,000 budget on every call.
// RED-ON-CUT (run 2026-12-01, restored after): bill stubs as 0 again and never
// drop them (rule 4's old `set(ts, "index", ...)` with no budget check) -> all
// three G1 cells fail.
describe("G1: index stubs count toward spent and never exceed the budget", () => {
  const stubCost = (index = 15): SchemaCost => ({ ...costOf(), index: () => index });

  it("stubs are billed in spent; the first that does not fit and the rest are dropped", () => {
    const a = alloc({ tools: [tool("m/a"), tool("m/b"), tool("m/c"), tool("m/d")], budget: 100, cost: stubCost() });
    expect([presentation(a, "m/a"), presentation(a, "m/b")]).toEqual(["compact", "compact"]);
    expect(a.entries.get("m/c")).toEqual({ presentation: "index", reason: "index", tokens: 15 });
    expect(a.entries.has("m/d")).toBe(false);
    expect(a.spent).toBe(95);
    expect(a.overrun).toBe(0);
  });

  it("drops stubs by rank: a ranked stub keeps its place, an unranked one goes first", () => {
    const a = alloc({ tools: [tool("m/a"), tool("m/b"), tool("m/c")], ranked: ["m/c", "m/b"], budget: 60, cost: stubCost() });
    expect(presentation(a, "m/c")).toBe("compact");
    expect(a.entries.get("m/b")).toEqual({ presentation: "index", reason: "budget", tokens: 15 });
    expect(a.entries.has("m/a")).toBe(false);
    expect(a.spent).toBeLessThanOrEqual(60);
  });

  it("at the surface: spent includes the stubs and stays within the budget; a dropped tool says why and still resolves", () => {
    // final-answer and the own tool full (200) + 6 compact MCP tools (240) = 440;
    // one 20-token stub fits the 460 budget, the other 5 do not.
    const s = resolveToolSurface(base({ allocator: { budget: 460, tier: "frontier", cost: stubCost(20) } }));
    const entries = [...(s.allocation?.entries ?? [])];
    const stubs = entries.filter(([, e]) => e.presentation === "index");
    const dropped = MCP.filter((t) => !s.allocation?.entries.has(t.name));
    expect(stubs.length).toBeGreaterThan(0);
    expect(dropped.length).toBeGreaterThan(0);
    const shipped = s.visible.reduce((n, t) => n + (s.allocation?.entries.get(t.name)?.tokens ?? 0), 0);
    expect(s.allocation?.spent).toBe(shipped + stubs.reduce((n, [, e]) => n + e.tokens, 0));
    expect(s.allocation?.spent).toBe(460);
    expect([stubs.length, dropped.length]).toEqual([1, 5]);
    for (const t of dropped) {
      expect(visible(s)).not.toContain(t.name);
      expect(s.reasons.get(t.name)).toBe("hidden: past the tool-schema budget (no room for its index stub; a call by name still resolves)");
      expect(s.universe.map((u) => u.name)).toContain(t.name);
    }
  });
});

// ── G2: a tool that succeeded stays at the form it succeeded in ──────────────
// A/B 2026-12-01: `notion-update-page` re-pinned at full (3,278 tokens) after it
// succeeded at compact; the budget overran on 29-30 of 30 csf runs.
// RED-ON-CUT (run 2026-12-01, restored after): drop the `succeeded` branch in
// allocateToolSchemas -> the "rule 1c" and "next iteration" cells fail; pass
// every called tool as pinned in resolveToolSurface -> "next iteration" fails.
describe("G2: a successful compact call stays compact", () => {
  const obs = (name: string, ok: boolean, content: string) =>
    makeStep("observation", content, { observationResult: makeObservationResult(name, ok, content) });
  const steps = [
    obs("notion/tool-3", true, "page updated"),
    obs("notion/tool-4", false, '[Tool error: Missing required parameter "page_id". Valid call: ...]'),
    obs("notion/tool-4", true, "page updated"),
  ];

  it("rule 1c: a succeeded tool ships compact; another pin signal still ships full", () => {
    const a = alloc({ tools: [tool("m/a"), tool("m/b")], pinned: new Set(["m/b"]), succeeded: new Set(["m/a", "m/b"]), budget: 10 });
    expect(a.entries.get("m/a")).toEqual({ presentation: "compact", reason: "pinned", tokens: 40 });
    expect(presentation(a, "m/b")).toBe("full");
  });

  it("compactSuccessTools: a success with no argument error counts; a success after one does not", () => {
    expect([...compactSuccessTools(steps)]).toEqual(["notion/tool-3"]);
  });

  it("next iteration: the compact tool that succeeded is still compact; one that needed promotion stays full", () => {
    const turn1 = resolveToolSurface(base());
    expect(turn1.allocation?.entries.get("notion/tool-3")?.presentation).toBe("compact");
    const turn2 = resolveToolSurface(base({
      toolsUsed: ["notion/tool-3", "notion/tool-4"],
      allocator: {
        budget: 500, tier: "frontier", cost: costOf(),
        calledOk: calledOkTools(steps), argumentErrors: argumentErrorTools(steps), compactSuccess: compactSuccessTools(steps),
      },
    }));
    expect(turn2.allocation?.entries.get("notion/tool-3")).toMatchObject({ presentation: "compact", reason: "pinned" });
    expect(turn2.allocation?.entries.get("notion/tool-4")).toMatchObject({ presentation: "full", reason: "pinned" });
    expect(visible(turn2)).toEqual(expect.arrayContaining(["notion/tool-3", "notion/tool-4"]));
  });
});
