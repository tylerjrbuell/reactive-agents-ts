// Run: bun test packages/reasoning/tests/kernel/seam-requested-write-allocation.test.ts --timeout 20000
//
// Tool schema allocator A/B 2026-12-01 (wiki/Research/Harness-Reports/2026-12-01-tool-schema-allocator-ablation.md).
// With 40 Notion tools and a 4000-token budget, "find the Notion page titled
// 'Portfolio Q4' and update that page" shipped `delete-pages`, `move-pages`,
// `duplicate-page` and five `list-*` tools (each shares the noun "page") and
// left `notion-search` / `notion-fetch` as index lines on every tier: the
// keyword rank never matches "find" to "search" or "fetch". csf-update went
// 10/10 -> 0/10 on gpt-4o-mini.
//
// Pins:
//   (1) comprehend/requested-write.ts over the fixture's tool names: the
//       request names `update-page` / `create-comment` / `create-pages`, and
//       the lookups are `notion-search` + `notion-fetch`; a declared effect
//       beats the verb in the name;
//   (2) F1 at the resolver: on a budget too small for every page tool, the
//       requested write and both lookups ship compact; write tools the task
//       did not ask for rank after the read tools;
//   (3) rule 3a at the allocator: essential tools ship compact past the
//       budget, the overrun recorded;
//   (4) F5: an offer-hidden harness tool (`recall` before any tool ran) is not
//       in the allocation record, and the record's tokens sum to `spent`.
//
// RED-ON-CUT (2026-12-01, each shown then restored):
//   - `changeRanking` returns the base keyword rank and no essential set: (2) fails;
//   - the rule 3a loop removed from allocateToolSchemas: (3) fails;
//   - the visible/index filter removed from `shippedAllocation`: (4) fails.
import { describe, expect, it } from "bun:test";
import { requestedChange } from "@reactive-agents/core";
import {
  lookupTools,
  rankForRequestedChange,
  requestedWriteTools,
  toolEffectClass,
} from "../../src/kernel/capabilities/comprehend/requested-write.js";
import { allocateToolSchemas, type SchemaCost } from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { resolveToolSurface, type ToolSurfaceInputs } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { fromDisclosureMode, resolveHarnessConfig } from "../../src/harness-config.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

/** The 40 tool names of the context-starvation fixture (Notion hosted MCP catalog), no annotations. */
const NOTION_NAMES = [
  "search", "memory-search", "fetch", "create-file-upload", "download-attachment", "create-pages", "update-page",
  "delete-pages", "delete-databases", "download-skill", "get-enabled-skills", "move-pages", "duplicate-page",
  "create-database", "create-folder", "update-folder", "update-data-source", "create-comment", "get-comments",
  "update-comment", "delete-comment", "create-suggested-edit", "get-suggested-edit", "get-users",
  "list-private-pages", "list-shared-pages", "list-favorite-pages", "list-recent-pages", "create-view",
  "update-view", "get-version-changes", "list-page-backlinks", "get-self", "create-meeting-note",
  "query-data-sources", "query-meeting-notes", "update-sidebar-tabs", "calendar-update-events",
  "calendar-create-events", "query-sessions",
].map((n) => `notion/notion-${n}`);

const tool = (name: string, extra: Partial<ToolSchema> = {}): ToolSchema => ({ name, description: `${name} tool`, parameters: [], ...extra });
const NOTION = NOTION_NAMES.map((n) => tool(n));
const OWN = [tool("coin-price"), tool("market-search")];

const UPDATE_TASK =
  "Get the current prices of SOL and ADA, find the Notion page titled 'Portfolio Q4', and update that page by adding a " +
  "line with both prices, exactly as the price tool returned them.";
const COMMENT_TASK =
  "Research the Halcyon Protocol: find the year it launched and its maximum token supply. Also research the market trend " +
  "of SOL and ADA. Then find the Notion page 'Research Inbox' and add a comment to it that states the launch year, the " +
  "maximum supply, and the 30-day realized volatility of SOL and ADA.";
const REPORT_TASK =
  "Find the current price of the major crypto currencies (BTC, XRP, ETH, XLM) and research each currency's market trend, " +
  "then create a new Notion page with a markdown report in it.";

const writesOf = (ts: readonly ToolSchema[]) => ts.filter((t) => toolEffectClass(t) !== "read").map((t) => t.name);
const requested = (task: string) => {
  const request = requestedChange(task, writesOf(NOTION));
  return request === undefined ? [] : requestedWriteTools(request, NOTION).map((t) => t.name);
};

describe("(1) requested write and lookup tools, from the tool names", () => {
  it("each csf task names its write tool; the lookups are the server's general readers", () => {
    expect(requested(UPDATE_TASK)).toEqual(["notion/notion-update-page"]);
    expect(requested(COMMENT_TASK)).toEqual(["notion/notion-create-comment"]);
    expect(requested(REPORT_TASK)).toEqual(["notion/notion-create-pages"]);
    expect(lookupTools([tool("notion/notion-update-page")], NOTION).map((t) => t.name)).toEqual([
      "notion/notion-search",
      "notion/notion-fetch",
    ]);
    // A request that names no tool (a question) names nothing.
    expect(requestedChange("What is the price of SOL?", writesOf(NOTION))).toBeUndefined();
  });

  it("a declared effect beats the verb in the name", () => {
    expect(toolEffectClass(tool("notion/notion-search"))).toBe("read");
    expect(toolEffectClass(tool("notion/notion-search", { mutatesExternalState: true }))).toBe("write");
    expect(toolEffectClass(tool("notion/notion-delete-pages", { effect: "read" }))).toBe("read");
    expect(toolEffectClass(tool("coin-price"))).toBe("unknown");
    // A declared write is never a lookup.
    expect(lookupTools([tool("notion/notion-update-page")], [tool("notion/notion-search", { mutatesExternalState: true })])).toEqual([]);
  });

  it("unrequested writes rank after reads; requested and lookups first", () => {
    const order = rankForRequestedChange(
      [tool("n/n-delete-pages"), tool("n/n-list-pages"), tool("n/n-update-page"), tool("n/n-move-pages")],
      [tool("n/n-update-page")],
      [tool("n/n-search")],
    ).map((t) => t.name);
    expect(order).toEqual(["n/n-update-page", "n/n-search", "n/n-list-pages", "n/n-delete-pages", "n/n-move-pages"]);
  });
});

/** Synthetic cost: every page tool 300 compact, the lookups 200; full = 3x compact. */
const COMPACT: Readonly<Record<string, number>> = {
  "notion/notion-search": 200,
  "notion/notion-fetch": 200,
  "coin-price": 100,
  "market-search": 100,
};
const cost: SchemaCost = { compact: (ts) => COMPACT[ts.name] ?? 300, full: (ts) => 3 * (COMPACT[ts.name] ?? 300) };
const RECALL = tool("recall", { scope: "harness" });

const base = (task: string, over: Partial<ToolSurfaceInputs> = {}): ToolSurfaceInputs => ({
  augmented: [...NOTION, ...OWN],
  finalAnswerSchema: tool("final-answer"),
  lazyMode: true,
  pressureCritical: false,
  hasClassification: false,
  requiredTools: [],
  relevantTools: [],
  allowedTools: [],
  toolsUsed: [],
  discovered: [],
  gateBlockedTools: [],
  missingRequiredTools: [],
  pruneMinTools: 15,
  taskText: task,
  harness: resolveHarnessConfig(fromDisclosureMode("auto")),
  allocator: { budget: 2000, tier: "mid", cost },
  ...over,
});
const presentation = (s: ReturnType<typeof resolveToolSurface>, name: string) => s.allocation?.entries.get(name)?.presentation;

describe("(2) F1: the requested write's lookup tools ship on turn 1", () => {
  it("csf-update: update-page, search and fetch compact; unrequested page writes rank after the page reads", () => {
    // Budget 1600: own tools full (2 x 300) + update-page 300 + search 200 + fetch 200 = 1300, room for one more.
    const s = resolveToolSurface(base(UPDATE_TASK, { allocator: { budget: 1600, tier: "mid", cost } }));
    for (const name of ["notion/notion-update-page", "notion/notion-search", "notion/notion-fetch"]) {
      expect(presentation(s, name)).toBe("compact");
      expect(s.visible.map((t) => t.name)).toContain(name);
    }
    // The one remaining slot goes to a page READ, not to `create-pages` / `delete-pages` (unrequested writes).
    expect(presentation(s, "notion/notion-list-private-pages")).toBe("compact");
    expect(presentation(s, "notion/notion-create-pages")).toBe("index");
    expect(presentation(s, "notion/notion-delete-pages")).toBe("index");
    expect(s.allocation?.overrun).toBe(0);
  });

  it("csf-comment: create-comment, search and fetch compact; no unrequested write ships while a ranked read waits", () => {
    const s = resolveToolSurface(base(COMMENT_TASK, { allocator: { budget: 2500, tier: "local", cost } }));
    for (const name of ["notion/notion-create-comment", "notion/notion-search", "notion/notion-fetch"]) {
      expect(presentation(s, name)).toBe("compact");
    }
    const entries = [...(s.allocation?.entries ?? [])];
    const readWaiting = entries.some(([n, e]) => e.reason === "budget" && toolEffectClass(tool(n)) === "read");
    const unaskedWrite = entries.some(
      ([n, e]) => e.presentation === "compact" && n !== "notion/notion-create-comment" && toolEffectClass(tool(n)) === "write",
    );
    expect(readWaiting && unaskedWrite).toBe(false);
  });
});

describe("(3) rule 3a: essential tools ship compact past the budget", () => {
  it("records the overrun instead of indexing them", () => {
    const tools = [tool("n/a"), tool("n/b"), tool("n/c")];
    const a = allocateToolSchemas({
      mode: "auto",
      tools,
      pinned: new Set(),
      promoted: new Set(),
      ranked: ["n/c"],
      essential: new Set(["n/a", "n/b"]),
      budget: 100,
      tier: "mid",
      cost: { full: () => 300, compact: () => 80 },
    });
    expect(a.entries.get("n/a")).toEqual({ presentation: "compact", reason: "ranked", tokens: 80 });
    expect(a.entries.get("n/b")).toEqual({ presentation: "compact", reason: "ranked", tokens: 80 });
    expect(a.entries.get("n/c")?.presentation).toBe("index");
    expect(a.spent).toBe(160);
    expect(a.overrun).toBe(60);
  });
});

describe("(4) F5: the allocation record lists what shipped", () => {
  it("an offer-hidden meta tool (discover-tools when all permitted visible) is not in the record; entries sum to spent", () => {
    const DISCOVER = { name: "discover-tools", description: "Discover tools", parameters: [] } as const;
    const s = resolveToolSurface(base(UPDATE_TASK, { augmented: [...OWN, DISCOVER, RECALL], catalog: [...OWN] }));
    expect(s.visible.map((t) => t.name)).not.toContain("discover-tools");
    expect(s.allocation?.entries.has("discover-tools")).toBe(false);
    // recall ships stably from Turn 0 and IS accounted in spent.
    expect(s.visible.map((t) => t.name)).toContain("recall");
    expect(s.allocation?.entries.has("recall")).toBe(true);
    const sum = [...(s.allocation?.entries.values() ?? [])].reduce((n, e) => n + e.tokens, 0);
    expect(sum).toBe(s.allocation?.spent);
  });
});
