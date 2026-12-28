// Run: bun test packages/reasoning/tests/kernel/tool-schema-fill.test.ts --timeout 20000
//
// Allocator rule 3b (harness switch `fullToolSchemaFill`, opt-in, off by default;
// spec wiki/Architecture/Design-Specs/2026-12-01-tool-schema-allocator.md): after
// the compact fill, upgrade the tools it shipped to full while
// `spent - compact + full <= budget`, stopping at the first that does not fit.
// Pure function, zero tokens.
//
// RED-ON-CUT: drop the `local` guard -> "local tier" fails; `continue` instead of
// `break` -> "stops at the first" fails; `<` budget check removed -> "never
// exceeds" fails; ignore `fullFill` -> "upgrades" fails.
import { describe, it, expect } from "bun:test";
import {
  allocateToolSchemas,
  type AllocatorInput,
  type SchemaCost,
} from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { resolveHarnessConfig } from "../../src/harness-config.js";
import { toWireTool, wireProfileFor } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

const names = ["docs/t1", "docs/t2", "docs/t3", "docs/t4", "docs/t5", "docs/t6", "docs/t7", "docs/t8"];
const tools: ToolSchema[] = names.map((name) => ({ name, description: `${name} tool`, parameters: [] }));

// Compact total 2213 (seven at 300, one at 113); budget 4000 leaves 1787.
const COMPACT: Record<string, number> = Object.fromEntries(names.map((n, i) => [n, i === 7 ? 113 : 300]));
const FULL: Record<string, number> = { "docs/t1": 1000, "docs/t2": 1000, "docs/t3": 1000, "docs/t4": 301 };
const cost: SchemaCost = {
  full: (ts) => FULL[ts.name] ?? 500,
  compact: (ts) => COMPACT[ts.name] ?? 300,
};

const alloc = (over: Partial<AllocatorInput> = {}) =>
  allocateToolSchemas({
    mode: "auto",
    tools,
    pinned: new Set(),
    promoted: new Set(),
    ranked: names,
    budget: 4000,
    tier: "mid",
    cost,
    ...over,
  });
const pres = (a: ReturnType<typeof alloc>, n: string) => a.entries.get(n)?.presentation;

describe("allocator rule 3b: full tool schema fill", () => {
  it("switch off: compact fill only, 2213 spent", () => {
    const a = alloc();
    expect(a.spent).toBe(2213);
    for (const n of names) expect(pres(a, n)).toBe("compact");
  });

  it("switch off: allocation identical to an input with no fullFill key", () => {
    const off = alloc({ fullFill: false });
    const absent = alloc();
    expect([...off.entries]).toEqual([...absent.entries]);
    expect(off.spent).toBe(absent.spent);
    expect(off.overrun).toBe(absent.overrun);
  });

  it("upgrades ranked tools in order while the full cost fits", () => {
    const a = alloc({ fullFill: true });
    expect(pres(a, "docs/t1")).toBe("full");
    expect(pres(a, "docs/t2")).toBe("full");
    expect(a.entries.get("docs/t1")?.tokens).toBe(1000);
  });

  it("stops at the first tool that does not fit (a smaller later one is not upgraded)", () => {
    const a = alloc({ fullFill: true });
    expect(pres(a, "docs/t3")).toBe("compact"); // 3913 + 700 > 4000
    expect(pres(a, "docs/t4")).toBe("compact"); // would fit alone, but the fill stopped
    expect(a.spent).toBe(2213 + 700 + 700);
  });

  it("spent never exceeds the budget; overrun stays 0", () => {
    for (const budget of [2213, 2500, 3000, 3913, 4000, 6000, 20000]) {
      const a = alloc({ fullFill: true, budget });
      expect(a.spent).toBeLessThanOrEqual(budget);
      expect(a.overrun).toBe(0);
    }
  });

  it("a pinned overrun is unchanged by the fill", () => {
    const base = alloc({ pinned: new Set(["docs/t8"]), budget: 500, cost: { ...cost, full: () => 800 } });
    const filled = alloc({ pinned: new Set(["docs/t8"]), budget: 500, fullFill: true, cost: { ...cost, full: () => 800 } });
    expect(filled.overrun).toBe(base.overrun);
    expect(filled.spent).toBe(base.spent);
  });

  it("local tier: no upgrade", () => {
    const a = alloc({ fullFill: true, tier: "local" });
    expect(a.spent).toBe(2213);
    for (const n of names) expect(pres(a, n)).toBe("compact");
  });

  it("mode all and disclosed are unchanged", () => {
    for (const mode of ["all", "disclosed"] as const) {
      const on = alloc({ mode, fullFill: true });
      const off = alloc({ mode });
      expect([...on.entries]).toEqual([...off.entries]);
      expect(on.spent).toBe(off.spent);
    }
  });
});

describe("harness switch fullToolSchemaFill", () => {
  it("off by default, on with config, on with env", () => {
    expect("fullToolSchemaFill" in resolveHarnessConfig()).toBe(false);
    expect("fullToolSchemaFill" in resolveHarnessConfig({ fullToolSchemaFill: false })).toBe(false);
    expect(resolveHarnessConfig({ fullToolSchemaFill: "adaptive" }).fullToolSchemaFill).toBe("adaptive");
    const prior = process.env.RA_FULL_TOOL_SCHEMA_FILL;
    process.env.RA_FULL_TOOL_SCHEMA_FILL = "adaptive";
    try {
      expect(resolveHarnessConfig().fullToolSchemaFill).toBe("adaptive");
      expect("fullToolSchemaFill" in resolveHarnessConfig({ fullToolSchemaFill: false })).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.RA_FULL_TOOL_SCHEMA_FILL;
      else process.env.RA_FULL_TOOL_SCHEMA_FILL = prior;
    }
  });
});

describe("wire: MCP tool carries lossless description and parameter prose", () => {
  const mcp: ToolSchema = {
    name: "docs/search_docs",
    description: "Search the documentation by keyword.",
    parameters: [{ name: "query", type: "string", description: "Keywords to search for", required: true }],
  };
  it("keeps full description and parameter prose for both compact and full presentations", () => {
    const compact = toWireTool(mcp, wireProfileFor("compact"));
    expect(compact.description).toBe("Search the documentation by keyword.");
    expect(JSON.stringify(compact.inputSchema)).toContain("Keywords to search for");

    const a = allocateToolSchemas({
      mode: "auto",
      tools: [mcp],
      pinned: new Set(),
      promoted: new Set(),
      ranked: [mcp.name],
      budget: 4000,
      tier: "frontier",
      cost: { full: () => 100, compact: () => 40 },
      fullFill: true,
    });
    const presentation = a.entries.get(mcp.name)?.presentation;
    expect(presentation).toBe("full");
    const wire = toWireTool(mcp, wireProfileFor(presentation ?? "compact"));
    expect(wire.description).toBe("Search the documentation by keyword.");
    expect(JSON.stringify(wire.inputSchema)).toContain("Keywords to search for");
  });
});
