import { describe, expect, test } from "bun:test";
import { allocationChip, allocationOf } from "./tool-allocation.js";

const event = (allocation: unknown) => ({ kind: "tool-surface-resolved", visible: [], callable: [], reasons: [], allocation });

const NORMAL = {
  mode: "auto",
  spent: 1300,
  budget: 4000,
  overrun: 0,
  entries: [
    { tool: "idx-a", presentation: "index", reason: "budget", tokens: 0 },
    { tool: "ranked-b", presentation: "compact", reason: "ranked", tokens: 300 },
    { tool: "pinned-c", presentation: "full", reason: "pinned", tokens: 1000 },
  ],
};

describe("allocationOf", () => {
  test("a normal allocation: totals, counts and rows ordered full, compact, index", () => {
    const v = allocationOf(event(NORMAL));
    expect(v).toBeDefined();
    expect(v).toMatchObject({ mode: "auto", spent: 1300, budget: 4000, overrun: 0, counts: { full: 1, compact: 1, index: 1 } });
    expect(v?.rows.map((r) => r.tool)).toEqual(["pinned-c", "ranked-b", "idx-a"]);
    expect(v?.rows[0]).toEqual({ tool: "pinned-c", presentation: "full", reason: "pinned", tokens: 1000 });
  });

  test("an overrun is carried and flagged", () => {
    const v = allocationOf(event({ ...NORMAL, spent: 4600, overrun: 600 }));
    expect(v?.overrun).toBe(600);
  });

  test("no budget (all mode) leaves budget undefined and overrun 0", () => {
    const v = allocationOf(event({ mode: "all", spent: 9000, entries: [{ tool: "t", presentation: "full", reason: "all", tokens: 9000 }] }));
    expect(v?.budget).toBeUndefined();
    expect(v?.overrun).toBe(0);
  });

  test("missing spent is summed from full and compact rows; missing overrun is derived from the budget", () => {
    const v = allocationOf(event({ mode: "auto", budget: 1000, entries: [{ tool: "a", presentation: "full", reason: "pinned", tokens: 1200 }, { tool: "b", presentation: "index", reason: "index", tokens: 0 }] }));
    expect(v).toMatchObject({ spent: 1200, overrun: 200 });
  });

  test("an old trace (no allocation field) is undefined, never an empty view", () => {
    expect(allocationOf({ kind: "tool-surface-resolved", visible: [], callable: [], reasons: [] })).toBeUndefined();
    expect(allocationOf(undefined)).toBeUndefined();
    expect(allocationOf(event("nope"))).toBeUndefined();
  });

  test("malformed entries are skipped, not thrown on", () => {
    const v = allocationOf(event({ mode: "auto", spent: 10, entries: [null, { tool: "ok", presentation: "full", reason: "pinned", tokens: 10 }, { tool: "x", presentation: "weird", reason: "r", tokens: 1 }, { presentation: "full" }, { tool: "no-tokens", presentation: "index" }] }));
    expect(v?.rows.map((r) => r.tool)).toEqual(["ok", "no-tokens"]);
    expect(v?.rows[1]).toEqual({ tool: "no-tokens", presentation: "index", reason: "", tokens: 0 });
  });
});

describe("allocationChip", () => {
  test("spent over budget, plain", () => {
    expect(allocationChip(allocationOf(event(NORMAL))!)).toEqual({ text: "tools 1.3k / 4.0k", over: false });
  });
  test("an overrun says so", () => {
    expect(allocationChip(allocationOf(event({ ...NORMAL, spent: 4600, overrun: 600 }))!)).toEqual({ text: "tools 4.6k / 4.0k, over by 600", over: true });
  });
  test("no budget shows the spend only", () => {
    expect(allocationChip(allocationOf(event({ mode: "all", spent: 900, entries: [] }))!)).toEqual({ text: "tools 900", over: false });
  });
});
