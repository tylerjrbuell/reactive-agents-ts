// Run: bun run repo test packages/reasoning/tests/kernel/seam-attached-tool-slice.test.ts
//
// Under disclosure "auto", the tools of an MCP server the run loaded or the
// user attached get up to ATTACHED_TOOL_TOKENS of the tools array even when the
// pinned tools already fill the schema budget (tool-schema-allocator.ts).
// QA round 5: Cortex's pinned built-ins cost 4,353 tokens against a 4,000
// budget, so a tool loaded with `load_mcp_server` never reached the model.
//
// The literals in "unchanged" were captured on 656ad2790, before the slice.
// RED-ON-CUT: do not pass `attached` from resolve-think-surface.ts -> every
// other "slice" cell fails; measure the limit on all pinned spend, called MCP
// tools included -> the "cap over the run" cells fail; fill loaded tools first
// with no cap of their own -> the "20-tool" cell fails; pass `attached` under
// the stable list -> that cell fails.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ToolService, createToolsLayer, mcpInputSchemaToParameters, NativeFCDriver } from "@reactive-agents/tools";
import { resolveThinkToolSurface } from "../../src/kernel/capabilities/reason/resolve-think-surface.js";
import { allocateToolSchemas, ATTACHED_TOOL_TOKENS, type AllocatorInput } from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { schemaCostFor } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { noopHooks, type KernelContext, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { NO_TOOL_EVIDENCE } from "../../src/kernel/capabilities/verify/requirement-state.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { withEvidence } from "./tool-evidence-fixture.js";

const builtin = (name: string, words: number): ToolSchema => ({
  name,
  description: "does a useful thing ".repeat(words),
  parameters: [{ name: "a", type: "string", description: "x", required: true }],
});
const LOAD: ToolSchema = { name: "load_mcp_server", description: "Connect an MCP server", parameters: [] };
const NAMES = ["web-search", "file-write", "file-edit", "list-directory", "shell-execute"];
/** Pinned built-ins well under / a bit over half of / over the 4,000 budget. */
const SMALL = [LOAD, ...NAMES.map((n) => builtin(n, 10))];
const MEDIUM = [LOAD, ...NAMES.map((n) => builtin(n, 78))];
const LARGE = [LOAD, ...NAMES.map((n) => builtin(n, 230))];

/** Tool 25 of a server is the one the task needs. */
const opName = (name: string, i: number): string => `${name}/${i === 25 ? "fetch_stamp" : `op_${i}`}`;
/** `n` tools of one server, each wide enough that 40 pass 1,500 tokens at compact. */
const server = (name: string, n: number): ToolSchema[] =>
  Array.from({ length: n }, (_, i) => ({
    name: opName(name, i),
    description: `Operation number ${i}.`,
    parameters: Array.from({ length: 8 }, (_, p) => ({ name: `argument_${p}`, type: "string", description: "v", required: p < 4 })),
  }));

const loadStep = (name: string) =>
  makeStep("observation", JSON.stringify({ loaded: true, name }), {
    observationResult: makeObservationResult("load_mcp_server", true, "x", {}),
  });

const callStep = (name: string) =>
  makeStep("observation", "ok", { observationResult: makeObservationResult(name, true, "ok", {}) });

interface Setup {
  /** The run's offered tools (`availableToolSchemas`). */
  readonly offered: readonly ToolSchema[];
  /** In the run's catalog only. */
  readonly catalogOnly?: readonly ToolSchema[];
  /** Registered live by a server that connected mid-run. */
  readonly live?: readonly ToolSchema[];
  readonly loaded?: readonly string[];
  /** Servers reported as connected by ToolService (e.g. pre-attached at Turn 0). */
  readonly connected?: readonly string[];
  /** Servers reported as disconnected by ToolService. */
  readonly disconnected?: readonly string[];
  /** Whether `load_mcp_server` is in `state.toolsUsed` (defaults to true for existing cases). */
  readonly usedLoadMcpServer?: boolean;
  /** Tools the run already called successfully. */
  readonly called?: readonly string[];
  readonly budget?: number;
  readonly stable?: boolean;
}

const surfaceOf = async (s: Setup) => {
  const state: KernelState = withEvidence({
    taskId: "t", strategy: "reactive", kernelType: "react", evidence: NO_TOOL_EVIDENCE,
    steps: [...(s.loaded ?? []).map(loadStep), ...(s.called ?? []).map(callStep)],
    toolsUsed: new Set<string>([...(s.usedLoadMcpServer ?? true ? ["load_mcp_server"] : []), ...(s.called ?? [])]), scratchpad: new Map<string, string>(), iteration: 1, tokens: 0, cost: 0,
    status: "thinking", output: null, error: null, llmCalls: 1, meta: { maxIterations: 10 }, controllerDecisionLog: [], messages: [],
  });
  const context: KernelContext = {
    input: {
      task: "Use the connected server to fetch the daily stamp.",
      availableToolSchemas: s.offered,
      allToolSchemas: [...s.offered, ...(s.catalogOnly ?? [])],
      harness: {
        lazyDisclosure: true, toolDiscovery: false, toolIndex: true, disclosureMode: "auto",
        toolSchemaBudget: s.budget ?? 4000, ...(s.stable === true ? { stableToolList: true } : {}),
      },
    },
    profile: CONTEXT_PROFILES["frontier"],
    compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
    toolService: { _tag: "None" }, hooks: noopHooks, toolCallingDriver: new NativeFCDriver(), memoryService: { _tag: "None" },
  };
  const { toolSurface } = await Effect.runPromise(
    Effect.gen(function* () {
      const ts = yield* ToolService;
      for (const t of s.live ?? []) {
        yield* ts.register(
          { ...t, parameters: [...mcpParameters(t)], riskLevel: "low", timeoutMs: 1000, requiresApproval: false, source: "mcp" },
          () => Effect.succeed("ok"),
        );
      }
      const connectedServers = [...new Set([...(s.loaded ?? []), ...(s.connected ?? [])])].map((name) => ({
        name,
        version: "1.0.0",
        transport: "stdio" as const,
        tools: [],
        status: "connected" as const,
      }));
      const disconnectedServers = [...new Set(s.disconnected ?? [])].map((name) => ({
        name,
        version: "1.0.0",
        transport: "stdio" as const,
        tools: [],
        status: "disconnected" as const,
      }));
      return yield* resolveThinkToolSurface({ state, context }).pipe(
        Effect.provideService(ToolService, {
          ...ts,
          listMCPServers: () => Effect.succeed([...connectedServers, ...disconnectedServers]),
        }),
      );
    }).pipe(Effect.provide(createToolsLayer())),
  );
  const entries = toolSurface.allocation?.entries ?? new Map();
  const mcp = [...entries].filter(([n]) => n.includes("/"));
  const sum = (xs: typeof mcp): number => xs.reduce((n, [, e]) => n + e.tokens, 0);
  return {
    surface: toolSurface,
    visible: toolSurface.visible.map((t) => t.name),
    spent: toolSurface.allocation?.spent ?? 0,
    pinned: sum([...entries].filter(([n]) => !n.includes("/"))),
    slice: sum(mcp),
    /** `<server>`'s tools in order: c compact, i index stub, f full, - no entry. */
    shape: (name: string, n: number): string =>
      Array.from({ length: n }, (_, i) => entries.get(opName(name, i))?.presentation[0] ?? "-").join(""),
  };
};
const mcpParameters = (t: ToolSchema) =>
  mcpInputSchemaToParameters({
    type: "object",
    properties: Object.fromEntries(t.parameters.map((p) => [p.name, { type: p.type, description: p.description }])),
    required: t.parameters.filter((p) => p.required).map((p) => p.name),
  });

describe("slice: pinned tools fill the budget", () => {
  it("a loaded server's tools are visible, and come before an attached server's", async () => {
    const r = await surfaceOf({ offered: [...LARGE, ...server("notes", 40)], live: server("qaecho", 2), loaded: ["qaecho"] });
    expect(r.pinned).toBeGreaterThan(4000);
    expect(r.visible).toEqual(expect.arrayContaining(["qaecho/op_0", "qaecho/op_1"]));
    expect(r.shape("qaecho", 2)).toBe("cc");
    // What the loaded server left goes to the attached one, most relevant tool first.
    expect(r.visible).toContain("notes/fetch_stamp");
    expect(r.slice).toBeLessThanOrEqual(ATTACHED_TOOL_TOKENS);
    expect(r.surface.allocation?.overrun).toBe(r.spent - 4000);
  });

  it("a loaded server that fills the slice leaves at most index stubs for an attached one", async () => {
    const r = await surfaceOf({ offered: [...LARGE, ...server("notes", 40)], live: server("qaecho", 40), loaded: ["qaecho"] });
    expect(r.visible).toContain("qaecho/fetch_stamp");
    expect(r.shape("notes", 40)).toMatch(/^[-i]+$/);
    expect(r.slice).toBeLessThanOrEqual(ATTACHED_TOOL_TOKENS);
  });

  it("a 40-tool server stays inside the slice and every tool left off has a recorded reason", async () => {
    const r = await surfaceOf({ offered: LARGE, live: server("qaecho", 40), loaded: ["qaecho"] });
    const shape = r.shape("qaecho", 40);
    expect(shape).toContain("c");
    expect(shape).not.toContain("f");
    expect(shape).toContain("i");
    expect(r.slice).toBeGreaterThan(ATTACHED_TOOL_TOKENS - 250);
    expect(r.slice).toBeLessThanOrEqual(ATTACHED_TOOL_TOKENS);
    for (const t of server("qaecho", 40)) {
      const reason = r.surface.reasons.get(t.name);
      if (r.visible.includes(t.name)) expect(reason).toBe("visible: loaded or attached MCP server, within its own share of the tools array");
      else if (r.surface.allocation?.entries.has(t.name) === true) expect(reason).toMatch(/^hidden: listed in the tool index/);
      else expect(reason).toBe("hidden: past the loaded/attached MCP tools' share of the tools array (no room for its index stub; a call by name still resolves)");
    }
  });

  it("a tool that is only in the catalog gets nothing", async () => {
    const r = await surfaceOf({
      offered: LARGE,
      catalogOnly: server("other", 2),
      live: [...server("qaecho", 2), ...server("idle", 2)],
      loaded: ["qaecho"],
      disconnected: ["idle"],
    });
    expect(r.shape("qaecho", 2)).toBe("cc");
    expect(r.shape("other", 2)).toBe("--");
    expect(r.shape("idle", 2)).toBe("--");
    expect(r.visible.filter((n) => n.startsWith("other/") || n.startsWith("idle/"))).toEqual([]);
  });

  it("a budget under the cap bounds the slice by the budget", async () => {
    const r = await surfaceOf({ offered: LARGE, live: server("qaecho", 40), loaded: ["qaecho"], budget: 700 });
    expect(r.shape("qaecho", 40)).toContain("c");
    expect(r.slice).toBeLessThanOrEqual(700);
  });

  it("the stable tool list gets no slice: it re-pins what is visible at full, past the share", async () => {
    const r = await surfaceOf({ offered: LARGE, live: server("qaecho", 40), loaded: ["qaecho"], stable: true });
    expect(r.slice).toBe(0);
  });

  it("pre-attached connected MCP server without load_mcp_server stays in attached.attached, while mid-run loaded servers land in attached.loaded", async () => {
    const offered = [...SMALL, ...server("notes", 40), ...server("qaecho", 40)];

    // Pre-attached at Turn 0: qaecho is connected in ToolService and offered, but load_mcp_server has not run.
    // It must remain in attached.attached so it does not jump ahead of notes or promote unrelated tools.
    const preAttached = await surfaceOf({ offered, connected: ["qaecho"], usedLoadMcpServer: false, budget: 2500 });
    expect(preAttached.shape("notes", 40)).toBe("cccccccciiiiiiiiiiiiiiiiiciiiiiiiiiiiiii");
    expect(preAttached.shape("qaecho", 40)).toBe("iiiiiiiiiiiiiiiiiiiiiiiiiciiiiiiiiiiiiii");
    expect(preAttached.visible).not.toContain("qaecho/op_0");

    // Mid-run hydrated server (not in augmentedToolSchemas) with load_mcp_server in toolsUsed: lands in attached.loaded.
    const hydrated = await surfaceOf({
      offered: [...SMALL, ...server("notes", 40)],
      live: server("qaecho", 2),
      connected: ["qaecho"],
      usedLoadMcpServer: true,
      budget: 2558,
    });
    expect(hydrated.shape("qaecho", 2)).toBe("cc");
    expect(hydrated.visible).toEqual(expect.arrayContaining(["qaecho/op_0", "qaecho/op_1"]));

    // Mid-run loaded server (load_mcp_server in toolsUsed): offered connected server lands in attached.loaded and ships ahead of notes.
    const midRunLoaded = await surfaceOf({ offered, loaded: ["qaecho"], usedLoadMcpServer: true, budget: 2500 });
    expect(midRunLoaded.visible).toContain("qaecho/op_0");
    expect(midRunLoaded.shape("qaecho", 40).startsWith("c")).toBe(true);
  });

  it("admits connected MCP tools at Turn 0 into attached.attached (budgeted, without jumping ahead of offered servers)", async () => {
    const turn0 = await surfaceOf({
      offered: [...SMALL, ...server("notes", 40)],
      live: server("qaecho", 2),
      connected: ["qaecho"],
      usedLoadMcpServer: false,
      budget: 2558,
    });
    expect(turn0.surface.universe.map((t) => t.name)).toContain("qaecho/op_0");
    expect(turn0.surface.universe.map((t) => t.name)).toContain("qaecho/op_1");
    // Stayed in attached.attached (not attached.loaded), so notes keeps priority.
    expect(turn0.shape("qaecho", 2)).toBe("ii");
  });
});

describe("loaded first: the pinned tools leave more than the slice", () => {
  // SMALL costs 558, so this budget leaves 2,000.
  const budget = 2558;
  const offered = [...SMALL, ...server("notes", 40)];

  it("a loaded server's tools ship ahead of a 40-tool attached server listed before them", async () => {
    const r = await surfaceOf({ offered, live: server("qaecho", 2), loaded: ["qaecho"], budget });
    expect(r.pinned).toBe(558);
    expect(r.shape("qaecho", 2)).toBe("cc");
    expect(r.visible).toEqual(expect.arrayContaining(["qaecho/op_0", "qaecho/op_1", "notes/fetch_stamp"]));
    expect(r.slice).toBeLessThanOrEqual(2000);
    expect(r.surface.allocation?.overrun).toBe(0);
  });

  it("a loaded server too large for the room: both servers' relevant tools ship, the rest are stubs or dropped with a reason", async () => {
    const r = await surfaceOf({ offered, live: server("qaecho", 40), loaded: ["qaecho"], budget });
    expect(r.visible).toEqual(expect.arrayContaining(["qaecho/fetch_stamp", "notes/fetch_stamp"]));
    expect(r.slice).toBeLessThanOrEqual(2000);
    for (const t of [...server("qaecho", 40), ...server("notes", 40)]) {
      if (!r.visible.includes(t.name)) expect(r.surface.reasons.get(t.name)).toMatch(/^hidden: /);
    }
  });

  it("about 2,200 pinned, a 20-tool server loaded: the attached tool the task needs stays listed", async () => {
    const medium = [...MEDIUM, ...server("notes", 40)];
    expect((await surfaceOf({ offered: medium })).visible).toContain("notes/fetch_stamp");
    const r = await surfaceOf({ offered: medium, live: server("qaecho", 20), loaded: ["qaecho"] });
    expect(r.pinned).toBe(2198);
    expect(r.visible).toContain("notes/fetch_stamp");
    expect(r.visible).toContain("qaecho/op_0");
    expect(r.spent).toBeLessThanOrEqual(4000);
  });
});

describe("the share is a cap over the run: a called tool still counts toward it", () => {
  // [pinned built-ins, server loaded this run, limit]: under and over the budget.
  const cases = [
    { name: "about 2,200 pinned, nothing loaded", offered: MEDIUM, loaded: false, limit: () => 4000 },
    { name: "pinned past the budget, nothing loaded", offered: LARGE, loaded: false, limit: (pinned: number) => pinned + ATTACHED_TOOL_TOKENS },
    { name: "pinned past the budget, a server loaded", offered: LARGE, loaded: true, limit: (pinned: number) => pinned + ATTACHED_TOOL_TOKENS },
  ];
  for (const c of cases) {
    it(`${c.name}: 12 successful calls never change the list or pass the limit`, async () => {
      const setup: Setup = c.loaded
        ? { offered: [...c.offered, ...server("notes", 40)], live: server("qaecho", 40), loaded: ["qaecho"] }
        : { offered: [...c.offered, ...server("notes", 40)] };
      const first = await surfaceOf(setup);
      const callable = first.visible.filter((n) => n.includes("/"));
      expect(callable.length).toBeGreaterThanOrEqual(7);
      for (let calls = 1; calls <= 12; calls++) {
        const called = Array.from({ length: calls }, (_, i) => callable[i % callable.length] ?? "");
        const r = await surfaceOf({ ...setup, called });
        expect([...r.visible].sort()).toEqual([...first.visible].sort());
        expect(r.spent).toBeLessThanOrEqual(c.limit(r.pinned));
      }
    });
  }
});

describe("unchanged: literals from before the slice", () => {
  it("no MCP tools: the same allocation at every budget", async () => {
    for (const [budget, overrun] of [[500, 58], [4000, 0], [8000, 0]] as const) {
      const r = await surfaceOf({ offered: SMALL, budget });
      expect([...(r.surface.allocation?.entries ?? [])].map(([n, e]) => `${n} ${e.presentation} ${e.reason} ${e.tokens}`)).toEqual([
        "load_mcp_server full pinned 46", "web-search full pinned 102", "file-write full pinned 102", "file-edit full pinned 102",
        "list-directory full pinned 103", "shell-execute full pinned 103", "final-answer full pinned 0",
      ]);
      expect({ ...r.surface.allocation, entries: undefined }).toEqual({ mode: "auto", entries: undefined, spent: 558, budget, overrun });
    }
  });

  it("nothing loaded and 1,500 or more left by the pinned tools: the same tools, forms and spend", async () => {
    const r = await surfaceOf({ offered: [...SMALL, ...server("notes", 40), ...server("qaecho", 40)], budget: 2500 });
    expect(r.pinned).toBeLessThanOrEqual(1000);
    expect({ spent: r.spent, notes: r.shape("notes", 40), qaecho: r.shape("qaecho", 40) }).toEqual({
      spent: 2474,
      notes: "cccccccciiiiiiiiiiiiiiiiiciiiiiiiiiiiiii",
      qaecho: "iiiiiiiiiiiiiiiiiiiiiiiiiciiiiiiiiiiiiii",
    });
    expect(r.surface.reasons.get("qaecho/op_0")).toBe("hidden: listed in the tool index (not ranked relevant to the task; a call by name ships its full schema next turn)");
    expect(r.surface.reasons.get("notes/fetch_stamp")).toBe("visible: admitted in relevance rank within the tool-schema budget");
  });
});

describe("allocateToolSchemas: the slice rule", () => {
  const tool = (name: string): ToolSchema => ({ name, description: name, parameters: [] });
  const input = (over: Partial<AllocatorInput>): AllocatorInput => ({
    mode: "auto", tools: [], pinned: new Set(["own"]), promoted: new Set(), ranked: [], budget: 4000, tier: "frontier",
    cost: { full: (ts) => (ts.name === "own" ? 4353 : 600), compact: () => 400, index: () => 100 },
    ...over,
  });
  const tools = [tool("own"), ...["a", "b", "c", "d", "e"].map((n) => tool(`m/${n}`))];
  const attached = { loaded: new Set<string>(), attached: new Set(tools.slice(1).map((t) => t.name)) };
  const shape = (i: AllocatorInput): string => {
    const a = allocateToolSchemas(i);
    return `${i.tools.map((t) => a.entries.get(t.name)?.presentation[0] ?? "-").join("")} ${a.spent}`;
  };

  it("compact while it fits, then index stubs; an MCP tool outside the set keeps the budget", () => {
    expect(shape(input({ tools }))).toBe("f----- 4353");
    expect(shape(input({ tools, attached }))).toBe("fcccii 5753");
    expect(shape(input({ tools, attached: { loaded: new Set(["m/e"]), attached: new Set() } }))).toBe("f----c 4753");
  });

  it("an essential tool counts against the slice and does not open it", () => {
    expect(shape(input({ tools, attached, essential: new Set(["m/a", "m/b", "m/c"]) }))).toBe("fcccii 5753");
    // Pinned 2,500 leaves exactly 1,500: the essential tools spend it, no slice.
    const cost = { full: (ts: ToolSchema) => (ts.name === "own" ? 2500 : 600), compact: () => 400, index: () => 100 };
    const essential = new Set(["m/a", "m/b", "m/c", "m/d"]);
    expect(shape(input({ tools, attached, essential, cost }))).toBe(shape(input({ tools, essential, cost })));
  });

  it("holds its invariants over 2,000 seeded random states", () => {
    let seed = 20261224;
    const next = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return Math.floor((seed / 0x80000000) * n);
    };
    const pick = (xs: readonly string[], oneIn: number): Set<string> => new Set(xs.filter(() => next(oneIn) === 0));
    for (let run = 0; run < 2000; run++) {
      // u/ tools are unpinned and in neither set.
      const names = Array.from({ length: 2 + next(28) }, (_, i) => `${["l", "a", "u"][next(3)]}/${i}`);
      const size = new Map(["own", ...names].map((n) => [n, { compact: 20 + next(400), stub: 10 + next(40) }]));
      const compact = (n: string): number => size.get(n)?.compact ?? 0;
      const full = (n: string): number => (n === "own" ? 500 + compact(n) * 10 : compact(n) * 2);
      const budget = 500 + next(5500);
      const pinned = new Set(["own", ...pick(names, 8)]);
      const promoted = pick(names, 12);
      const succeeded = pick(names, 6);
      const essential = pick(names, 10);
      const ranked = names.filter(() => next(3) === 0).reverse();
      const of = (prefix: string): Set<string> => new Set(names.filter((n) => n.startsWith(prefix)));
      const state = input({
        tools: ["own", ...names].map(tool), pinned, promoted, succeeded, essential, ranked, budget,
        cost: { full: (ts) => full(ts.name), compact: (ts) => compact(ts.name), index: (ts) => size.get(ts.name)?.stub ?? 0 },
      });
      const withShare = allocateToolSchemas({ ...state, attached: { loaded: of("l/"), attached: of("a/") } });
      const isPinned = (n: string): boolean => pinned.has(n) || promoted.has(n) || succeeded.has(n);
      const total = (match: (n: string) => boolean): number =>
        ["own", ...names].filter(match).reduce((n, t) => n + (withShare.entries.get(t)?.tokens ?? 0), 0);
      const isShared = (n: string): boolean => n.startsWith("l/") || n.startsWith("a/");
      const share = Math.min(ATTACHED_TOOL_TOKENS, budget);
      const base = total((n) => isPinned(n) && !isShared(n));
      const limit = Math.max(budget, base + share);

      expect(withShare.spent).toBeLessThanOrEqual(Math.max(total(isPinned), limit) + total((n) => essential.has(n) && !isPinned(n)));

      // Relevance order outside the loaded portion: an unranked attached tool ships only when every ranked shared tool did.
      const shipsSchema = (n: string): boolean => (withShare.entries.get(n)?.presentation ?? "index") !== "index";
      const unrankedShipped = names.some((n) => n.startsWith("a/") && shipsSchema(n) && !isPinned(n) && !essential.has(n) && !ranked.includes(n));
      if (unrankedShipped) expect(ranked.filter((n) => isShared(n) && !shipsSchema(n))).toEqual([]);

      // Without loaded or attached tools, or with nothing loaded and the share free, the rule does nothing.
      expect(allocateToolSchemas({ ...state, attached: { loaded: new Set(), attached: new Set() } })).toEqual(allocateToolSchemas(state));
      const attachedOnly = { ...state, attached: { loaded: new Set<string>(), attached: new Set([...of("l/"), ...of("a/")]) } };
      if (base + share <= budget) expect(allocateToolSchemas(attachedOnly)).toEqual(allocateToolSchemas(state));
    }
  });

  it("QA round 5 numbers:4,353 pinned tokens and a two-tool server", () => {
    const real = schemaCostFor({ nativeFC: true });
    const two: ToolSchema[] = [
      { name: "matrix/echo", description: "[matrix/echo] Echo back the given text.", parameters: [...mcpInputSchemaToParameters({ type: "object", properties: { text: { type: "string" } }, required: ["text"] })] },
      { name: "matrix/run_funnel", description: "[matrix/run_funnel] Run a funnel over the given steps (malformed schema fixture).", parameters: [...mcpInputSchemaToParameters({ type: "object", properties: { steps: { anyOf: [{ type: "array" }, { type: "string" }] } } })] },
    ];
    const cost = { ...real, full: (ts: ToolSchema) => (ts.name === "own" ? 4353 : real.full(ts)) };
    const base = input({ tools: [tool("own"), ...two], cost });
    const loaded = { loaded: new Set(two.map((t) => t.name)), attached: new Set<string>() };
    expect(shape(base)).toBe("fii 4353");
    expect(shape({ ...base, attached: loaded })).toBe(`fcc ${4353 + real.full(two[0]!) + real.full(two[1]!)}`);
    const alone = input({ tools: [tool("own")], cost });
    expect(allocateToolSchemas({ ...alone, attached: { loaded: new Set(), attached: new Set() } })).toEqual(allocateToolSchemas(alone));
  });
});

describe("Turn-0 attached MCP ranking, balanced multi-server slice, and cross-turn stability", () => {
  const mcpTool = (name: string, description: string, paramCount = 3): ToolSchema => ({
    name,
    description,
    parameters: Array.from({ length: paramCount }, (_, i) => ({
      name: `param_${i}`,
      type: "string",
      description: `Parameter ${i}`,
      required: i === 0,
    })),
  });

  const UMAMI_AND_NOTION: readonly ToolSchema[] = [
    // Unrelated tiny schemas listed FIRST in catalog order (repro of live Turn-1/2 flapping).
    mcpTool("notion/notion-restore-pages", "Restore archived Notion pages from trash", 1),
    mcpTool("notion/notion-create-file-upload", "Create a file upload session", 1),
    mcpTool("notion/notion-get-tool-access", "Check tool access permissions", 1),
    // Discovery-entry & task-relevant Notion tools listed AFTER the tiny ones.
    mcpTool("notion/notion-search", "Search Notion pages and databases", 2),
    mcpTool("notion/notion-create-pages", "Create one or more Notion pages with rich blocks and properties", 14),
    // Umami tools.
    mcpTool("umami/delete_website", "Delete a tracked website", 1),
    mcpTool("umami/get_website_stats", "Get website analytics stats for a website ID", 4),
    mcpTool("umami/list_websites", "List all websites configured in Umami", 1),
  ];

  const runTurn = async (args: {
    readonly state: KernelState;
    readonly task: string;
    readonly offered: readonly ToolSchema[];
    readonly budget: number;
  }) => {
    const context: KernelContext = {
      input: {
        task: args.task,
        availableToolSchemas: args.offered,
        allToolSchemas: args.offered,
        harness: {
          lazyDisclosure: true,
          toolDiscovery: false,
          toolIndex: true,
          disclosureMode: "auto",
          toolSchemaBudget: args.budget,
        },
      },
      profile: CONTEXT_PROFILES["frontier"],
      compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
      toolService: { _tag: "None" },
      hooks: noopHooks,
      toolCallingDriver: new NativeFCDriver(),
      memoryService: { _tag: "None" },
    };
    return Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        return yield* resolveThinkToolSurface({ state: args.state, context }).pipe(
          Effect.provideService(ToolService, {
            ...ts,
            listMCPServers: () =>
              Effect.succeed([
                { name: "notion", version: "1.0.0", transport: "stdio" as const, tools: [], status: "connected" as const },
                { name: "umami", version: "1.0.0", transport: "stdio" as const, tools: [], status: "connected" as const },
              ]),
          }),
        );
      }).pipe(Effect.provide(createToolsLayer())),
    );
  };

  it("ranks task-relevant and discovery-entry tools ahead of unrelated tiny schemas and admits a balanced Turn-0 slice across servers", async () => {
    const turn0State: KernelState = withEvidence({
      taskId: "t-turn0",
      strategy: "reactive",
      kernelType: "react",
      evidence: NO_TOOL_EVIDENCE,
      steps: [],
      toolsUsed: new Set<string>(),
      scratchpad: new Map<string, string>(),
      iteration: 0,
      tokens: 0,
      cost: 0,
      status: "thinking",
      output: null,
      error: null,
      llmCalls: 0,
      meta: { maxIterations: 10 },
      controllerDecisionLog: [],
      messages: [],
    });

    // Tight budget (LARGE builtins over 4,000 + small attached slice) so only a subset of MCP tools fit.
    const r0 = await runTurn({
      state: turn0State,
      task: "Check my Umami website stats and create a Notion page with the summary",
      offered: [...LARGE, ...UMAMI_AND_NOTION],
      budget: 700,
    });
    const visibleMcp = r0.toolSurface.visible.map((t) => t.name).filter((n) => n.includes("/"));

    // Never just 1 single MCP tool when budget allows multiple tools across attached servers.
    expect(visibleMcp.length).toBeGreaterThanOrEqual(3);
    // Balanced across both attached servers on Turn 0.
    expect(visibleMcp.some((n) => n.startsWith("umami/"))).toBe(true);
    expect(visibleMcp.some((n) => n.startsWith("notion/"))).toBe(true);
    // Discovery-entry + task-relevant tools beat unrelated tiny schemas.
    expect(visibleMcp).toContain("umami/get_website_stats");
    expect(visibleMcp).toContain("umami/list_websites");
    expect(visibleMcp).toContain("notion/notion-search");
    expect(visibleMcp).not.toContain("notion/notion-restore-pages");
    expect(visibleMcp).not.toContain("notion/notion-create-file-upload");
    expect(visibleMcp).not.toContain("notion/notion-get-tool-access");
  });

  it("keeps the Turn-0 attached MCP slice stable across Turn 1 and Turn 2 without flapping", async () => {
    const baseState: KernelState = withEvidence({
      taskId: "t-stable",
      strategy: "reactive",
      kernelType: "react",
      evidence: NO_TOOL_EVIDENCE,
      steps: [],
      toolsUsed: new Set<string>(),
      scratchpad: new Map<string, string>(),
      iteration: 0,
      tokens: 0,
      cost: 0,
      status: "thinking",
      output: null,
      error: null,
      llmCalls: 0,
      meta: { maxIterations: 10 },
      controllerDecisionLog: [],
      messages: [],
    });

    const task = "Check my Umami website stats and create a Notion page with the summary";
    const offered = [...LARGE, ...UMAMI_AND_NOTION];

    const r0 = await runTurn({ state: baseState, task, offered, budget: 700 });
    const mcp0 = r0.toolSurface.visible.map((t) => t.name).filter((n) => n.includes("/"));
    expect(mcp0.length).toBeGreaterThanOrEqual(3);

    // Turn 1: model calls umami/list_websites.
    const state1: KernelState = withEvidence({
      ...r0.state,
      iteration: 1,
      steps: [callStep("umami/list_websites")],
      toolsUsed: new Set(["umami/list_websites"]),
    });
    const r1 = await runTurn({ state: state1, task, offered, budget: 700 });
    const mcp1 = r1.toolSurface.visible.map((t) => t.name).filter((n) => n.includes("/"));

    // Turn 2: model calls umami/get_website_stats.
    const state2: KernelState = withEvidence({
      ...r1.state,
      iteration: 2,
      steps: [callStep("umami/list_websites"), callStep("umami/get_website_stats")],
      toolsUsed: new Set(["umami/list_websites", "umami/get_website_stats"]),
    });
    const r2 = await runTurn({ state: state2, task, offered, budget: 700 });
    const mcp2 = r2.toolSurface.visible.map((t) => t.name).filter((n) => n.includes("/"));

    expect(mcp1).toEqual(mcp0);
    expect(mcp2).toEqual(mcp0);
  });
});
