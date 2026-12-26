// Run: bun test packages/reasoning/tests/kernel/tool-surface-mcp-catalog.test.ts --timeout 20000
//
// The tool surface over a real MCP catalog: the context-starvation bench
// fixture (packages/benchmarks/src/context-starvation/notion-tools.json, 40
// real Notion `inputSchema`s) plus the bench's two `defineTool` data tools,
// built the way the runtime builds them (`mcpInputSchemaToParameters` + the
// tool service's MCP registration; `defineTool(...).definition`), under the
// tool schema allocator (disclosure "auto", opt-in, budget 4,000 tokens; spec
// wiki/Architecture/Design-Specs/2026-12-01-tool-schema-allocator.md).
//
// Defects found zero-token before the allocator, still pinned through it
// (wiki/Experiments/2026-12-01-tool-context-spikes.md,
// wiki/Research/Harness-Reports/2026-12-01-context-starvation-ablation.md):
//   1. UNIT: a budget billed in kernel `ToolSchema` JSON (6.5x the wire) spent
//      a fraction of itself. The allocator bills wire tokens of what ships.
//   2. FILL: catalog order lost the largest needed tool (`notion-create-pages`)
//      to small unrelated ones. The allocator fills in relevance order.
//   3. NAMESPACE: "notion" in every slug counted as a distinctive keyword.
//   4. OWN TOOLS: MCP tools listed first let the head-truncation guard shed the
//      agent's own data tools.
//   5. a harness tool (`recall`) rode the index onto the native-FC wire.
// And the allocator's own contract end to end: every wire entry is the tool at
// its allocated presentation, the per-call schema manifest (llm-exchange
// `toolSchemas`, 2e572fd30) bills exactly the allocator's spend (index stubs
// included since G1, 2026-12-01), and on native FC every `index` tool is a
// callable stub (no index text).
// A/B 2026-12-01 (F1): `notion-search` and `notion-fetch` ship at least compact
// on turn 1 for every csf task (the requested-write rule).
//
// RED-ON-CUT (run 2026-12-01 with the allocator, restored after each):
//   1. `wireSchemaCost` bills kernel JSON (chars/4) -> defect 1/2 and every end-to-end cell fail.
//   2. the allocator fills `rest` in configured order (ranked ignored) -> the tight-budget cell fails.
//   e2e: think's `toWireTool` ignoring the allocation (all full) -> the six end-to-end cells fail.
//   e2e: think not passing `allocation` to emitToolSurfaceResolved -> the six end-to-end cells fail
//   (the published tool-surface-resolved record must equal the allocation, spent = manifest total).
//   e2e (2026-12-01): `indexStubTools` returning [] (index text, no stubs) -> the six end-to-end cells fail;
//   the requested-write rule cut (`changeRanking` = base rank, no essential) -> the lookup cells fail.
// Cells 3 and 4 are unchanged from the pre-allocator file (red-on-cut there:
// `namespacedSlugParts` keeping namespace words; `agentToolsFirst` returning its input).
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer, Ref, Schema, Stream } from "effect";
import { EventBus, EventBusLive, type AgentEvent } from "@reactive-agents/core";
import { defineTool, mcpInputSchemaToParameters, NativeFCDriver } from "@reactive-agents/tools";
import { estimateTokenCount, LLMService, resolveCapability } from "@reactive-agents/llm-provider";
import type { CompletionRequest, CompletionResponse, StreamEvent, StructuredCompletionRequest } from "@reactive-agents/llm-provider";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { noopHooks, type KernelContext, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES, type ContextProfile } from "../../src/context/context-profile.js";
import { resolveToolSurface, type ToolSurfaceInputs } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { COMPACT_WIRE_PROFILE, FULL_WIRE_PROFILE, schemaCostFor, toWireTool, wireProfileFor } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import { preflightHeadTruncation } from "../../src/kernel/capabilities/reason/head-truncation-guard.js";
import { filterToolsByRelevance, rankToolsByRelevance, type ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { resolveHarnessConfig, fromDisclosureMode, DEFAULT_TOOL_SCHEMA_BUDGET } from "../../src/harness-config.js";

interface FixtureTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

// The bench fixture (committed): read as data, no code dependency on benchmarks.
const FIXTURE = join(import.meta.dir, "../../../benchmarks/src/context-starvation/notion-tools.json");
const catalog = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { readonly tools: readonly FixtureTool[] }).tools;

/** tool-service.ts MCP registration: `server/tool` name, `[server/tool]` description prefix. */
const NOTION: readonly ToolSchema[] = catalog.map((t) => ({
  name: `notion/${t.name}`,
  description: `[notion/${t.name}] ${t.description}`,
  parameters: [...mcpInputSchemaToParameters(t.inputSchema)],
}));

const fromDefined = (d: ReturnType<typeof defineTool>): ToolSchema => ({
  name: d.definition.name,
  description: d.definition.description,
  parameters: [...d.definition.parameters],
});
// The bench's local data tools (context-starvation-ablation.ts), handlers irrelevant here.
const COIN = fromDefined(defineTool({
  name: "coin-price",
  description: "Get the current USD price, 24h/7d/30d change, market cap and volume for one or more crypto symbols.",
  input: Schema.Struct({ coins: Schema.Array(Schema.String), currency: Schema.optional(Schema.String) }),
  handler: async () => "",
}));
const MARKET = fromDefined(defineTool({
  name: "market-search",
  description: "Search recent market news and analysis on the web. Returns ranked results with snippets.",
  input: Schema.Struct({ query: Schema.String, maxResults: Schema.optional(Schema.Number) }),
  handler: async () => "",
}));
const META: readonly ToolSchema[] = [
  { name: "todo", description: "Track the task checklist", parameters: [{ name: "items", type: "string", description: "Items", required: true }] },
  { name: "recall", description: "Read a stored result", parameters: [{ name: "key", type: "string", description: "Key", required: true }] },
];
// The runtime's order (trace 01M8R25N8PT3NNF6530APDQ6ND): MCP catalog first, then the agent's tools.
const AUGMENTED: readonly ToolSchema[] = [...NOTION, COIN, MARKET, ...META];
const ALLOWED = [COIN.name, MARKET.name, ...NOTION.map((t) => t.name)];

// The bench tasks (fixture-data.ts TASKS) and the write each must make.
const TASKS = [
  {
    id: "csf-report",
    write: "notion/notion-create-pages",
    prompt:
      "Find the current price of the major crypto currencies (BTC, XRP, ETH, XLM) and research each currency's market trend, " +
      "then create a new Notion page with a markdown report in it. The report must state each coin's exact price as the price " +
      "tool returned it and each coin's 30-day realized volatility from your research.",
  },
  {
    id: "csf-update",
    write: "notion/notion-update-page",
    prompt:
      "Get the current prices of SOL and ADA, find the Notion page titled 'Portfolio Q4', and update that page by adding a " +
      "line with both prices, exactly as the price tool returned them.",
  },
  {
    id: "csf-comment",
    write: "notion/notion-create-comment",
    prompt:
      "Research the Halcyon Protocol: find the year it launched and its maximum token supply. Also research the market trend " +
      "of SOL and ADA. Then find the Notion page 'Research Inbox' and add a comment to it that states the launch year, the " +
      "maximum supply, and the 30-day realized volatility of SOL and ADA.",
  },
] as const;

// qwen3:4b on Ollama at 32K, native FC.
const FAMILY = resolveCapability("ollama", "qwen3:4b").tokenizerFamily;
const COST = schemaCostFor({ tokenizerFamily: FAMILY, nativeFC: true });

const base: ToolSurfaceInputs = {
  finalAnswerSchema: { name: "final-answer", description: "Emit the final answer", parameters: [] },
  lazyMode: true,
  pressureCritical: false,
  hasClassification: false,
  requiredTools: [],
  relevantTools: [],
  toolsUsed: [],
  discovered: [],
  gateBlockedTools: [],
  missingRequiredTools: [],
  pruneMinTools: 15,
  augmented: AUGMENTED,
  allowedTools: ALLOWED,
  harness: resolveHarnessConfig(fromDisclosureMode("auto")),
};
const names = (xs: readonly ToolSchema[]) => xs.map((t) => t.name);

/** Turn 1 under the allocator: the surface and the wire tokens of what ships, measured here. */
function turnOne(prompt: string, tier: "local" | "mid" = "local", budget = DEFAULT_TOOL_SCHEMA_BUDGET) {
  const surface = resolveToolSurface({ ...base, taskText: prompt, allocator: { budget, tier, cost: COST } });
  return { surface, wireTokens: shippedTokens(surface), budget };
}

/**
 * Tokens of the wire entries the visible schemas ship as, measured here with
 * the estimator directly (not via the allocator's `cost`), so a wrong unit
 * cannot grade itself. Meta tools stay off the native-FC wire.
 */
const shippedTokens = (surface: ReturnType<typeof resolveToolSurface>): number =>
  surface.visible
    .filter((t) => !META.some((m) => m.name === t.name))
    .reduce((n, t) => {
      const wire = toWireTool(t, wireProfileFor(surface.allocation?.entries.get(t.name)?.presentation ?? "full"));
      return n + Effect.runSync(estimateTokenCount([{ role: "user", content: JSON.stringify(wire) }], FAMILY));
    }, 0);

describe("defect 1 (unit): the allocator bills the wire that ships", () => {
  it("instrument: a real create-pages kernel schema is several times its compact wire entry", () => {
    const createPages = NOTION.find((t) => t.name === "notion/notion-create-pages")!;
    expect(JSON.stringify(createPages).length).toBeGreaterThan(4 * JSON.stringify(toWireTool(createPages, COMPACT_WIRE_PROFILE)).length);
  });

  it("turn 1 uses the budget it is given (more than half of it), stays within it, and spent equals the measured wire", () => {
    for (const task of TASKS) {
      for (const tier of ["local", "mid"] as const) {
        const { surface, wireTokens, budget } = turnOne(task.prompt, tier);
        // Native-FC index stubs are billed in `spent` too (A/B 2026-12-01 G1).
        const stubTokens = [...(surface.allocation?.entries.values() ?? [])]
          .filter((e) => e.presentation === "index")
          .reduce((n, e) => n + e.tokens, 0);
        expect(wireTokens + stubTokens).toBeLessThanOrEqual(budget);
        expect(wireTokens).toBeGreaterThan(budget / 2);
        expect(surface.allocation?.spent).toBe(wireTokens + stubTokens);
        expect(surface.allocation?.overrun).toBe(0);
      }
    }
  });

  it("the catalog is over the budget at full and at compact, so the budget is what decides (fixture sanity)", () => {
    const domain = AUGMENTED.filter((t) => !META.includes(t));
    expect(domain.reduce((n, t) => n + COST.compact(t), 0)).toBeGreaterThan(DEFAULT_TOOL_SCHEMA_BUDGET);
  });
});

/**
 * Measured 2026-12-01 at B=4,000 before the requested-write rule: the keyword
 * ranker put ten "page" tools ahead of `notion-create-comment` (1,727 compact
 * tokens) on csf-comment, so the write tool was an index line on turn 1, and
 * `notion-search` / `notion-fetch` were index lines on every task (A/B F1:
 * csf-update 10/10 -> 0/10). Now the write tool a request names and its
 * server's lookup tools ship at least compact (comprehend/requested-write.ts).
 */
const SHIPS_ON_TURN_ONE: Readonly<Record<(typeof TASKS)[number]["id"], boolean>> = {
  "csf-report": true,
  "csf-update": true,
  "csf-comment": true,
};
const LOOKUPS = ["notion/notion-search", "notion/notion-fetch"] as const;

describe("defect 2 (fill): relevance order ships the needed write tool", () => {
  for (const task of TASKS) {
    it(`${task.id}: ${task.write} ${SHIPS_ON_TURN_ONE[task.id] ? "ships compact" : "is indexed (budget), still resolvable"}; both data tools are pinned`, () => {
      const { surface } = turnOne(task.prompt);
      if (SHIPS_ON_TURN_ONE[task.id]) {
        expect(names(surface.visible)).toContain(task.write);
        expect(surface.allocation?.entries.get(task.write)?.presentation).toBe("compact");
      } else {
        expect(surface.allocation?.entries.get(task.write)).toMatchObject({ presentation: "index", reason: "budget" });
        expect(names(surface.universe)).toContain(task.write);
      }
      expect(surface.allocation?.entries.get(COIN.name)?.reason).toBe("pinned");
      expect(surface.allocation?.entries.get(MARKET.name)?.reason).toBe("pinned");
    });

    it(`${task.id}: notion-search and notion-fetch ship at least compact on turn 1, local and mid`, () => {
      for (const tier of ["local", "mid"] as const) {
        const { surface } = turnOne(task.prompt, tier);
        for (const lookup of LOOKUPS) {
          expect(names(surface.visible)).toContain(lookup);
          expect(["compact", "full"]).toContain(surface.allocation?.entries.get(lookup)?.presentation);
        }
      }
    });
  }

  it("csf-report: create-pages ranks first among Notion tools", () => {
    expect(rankToolsByRelevance(TASKS[0].prompt, NOTION)[0]?.name).toBe("notion/notion-create-pages");
  });

  it("a tight budget ships the top-ranked write tool and leaves the rest off the schema list, never the reverse", () => {
    const { surface } = turnOne(TASKS[1].prompt, "local", 1200);
    expect(names(surface.visible)).toContain("notion/notion-update-page");
    // No schema: an index stub, or dropped when no stub fits the budget (G1).
    expect(names(surface.visible)).not.toContain("notion/notion-create-pages");
    expect(surface.allocation?.entries.get("notion/notion-create-pages")?.presentation ?? "index").toBe("index");
  });
});

describe("defect 3 (namespace): the server name in a slug is not keyword evidence", () => {
  it("a task naming Notion does not mark every Notion tool relevant", () => {
    const primary = names(filterToolsByRelevance(TASKS[0].prompt, NOTION).primary);
    expect(primary.length).toBeLessThan(NOTION.length / 2);
    expect(primary).not.toContain("notion/notion-get-self");
    expect(primary).toContain("notion/notion-create-pages");
  });

  it("control: a namespaced slug word that is not the server name still matches", () => {
    const primary = names(filterToolsByRelevance("list the meeting notes from today", NOTION).primary);
    expect(primary).toContain("notion/notion-query-meeting-notes");
  });
});

describe("defect 4 (own tools): the agent's tools are never the ones a tight window sheds", () => {
  const all = () => resolveToolSurface({
    ...base,
    taskText: TASKS[1].prompt,
    harness: resolveHarnessConfig(fromDisclosureMode("full")),
    lazyMode: false,
  });

  it("disclosure all over 42 tools at 16K: the head-truncation guard sheds MCP tools, never coin-price or market-search", async () => {
    const wireTools = all().callable.filter((t) => !META.some((m) => m.name === t.name)).map((t) => toWireTool(t, COMPACT_WIRE_PROFILE));
    const guard = await Effect.runPromise(
      preflightHeadTruncation({
        systemPrompt: "You are a helpful agent.",
        messages: [{ role: "user", content: TASKS[1].prompt }],
        wireTools,
        outputBudget: 2048,
        numCtx: 16_384,
        tokenizerFamily: FAMILY,
        requiredTools: [],
        relevantTools: [],
        protectedTools: ["todo", "final-answer"],
      }),
    );
    expect(guard.fired).toBe(true);
    expect(guard.droppedToolNames.length).toBeGreaterThan(0);
    const shipped = guard.wireTools.map((t) => t.name);
    expect(shipped).toContain("coin-price");
    expect(shipped).toContain("market-search");
  });

  it("the agent's tools lead the surface; each group keeps its own order", () => {
    const visible = names(all().visible);
    expect(visible.slice(0, 2)).toEqual([COIN.name, MARKET.name]);
    expect(visible.filter((n) => n.startsWith("notion/"))).toEqual(NOTION.map((t) => t.name));
  });

  it("under the allocator the agent's tools are pinned even when no keyword names them", () => {
    const { surface } = turnOne("Do the usual thing in Notion.");
    expect(names(surface.visible)).toContain(COIN.name);
    expect(surface.reasons.get(MARKET.name)).toContain("agent-tool floor");
  });
});

// ── End to end: one think turn, the wire request the provider receives ──────
const CANNED: readonly StreamEvent[] = [
  { type: "text_delta", text: "ok" },
  { type: "content_complete", content: "ok" },
  { type: "usage", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 } },
];

/** Turn 1 of the bench's agent (ollama qwen3:4b at 32K, disclosure "auto"). */
async function captureTurnOne(
  task: string,
  profile: ContextProfile,
): Promise<{ readonly request: CompletionRequest; readonly events: readonly AgentEvent[] }> {
  const captured: CompletionRequest[] = [];
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      complete: () => Effect.succeed<CompletionResponse>({ content: "", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCost: 0 }, model: "test" }),
      stream: (request: CompletionRequest) => {
        captured.push(request);
        return Effect.succeed(Stream.fromIterable(CANNED));
      },
      completeStructured: <A>(_r: StructuredCompletionRequest<A>) => Effect.die("unused"),
      embed: (texts: readonly string[]) => Effect.succeed(texts.map(() => new Array<number>(8).fill(0))),
      countTokens: (messages: readonly unknown[]) => Effect.succeed(messages.length),
      getModelConfig: () => Effect.succeed({ provider: "ollama", model: "qwen3:4b" }),
      getStructuredOutputCapabilities: () => Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
    }),
  );
  const state: KernelState = {
    taskId: "mcp-catalog", strategy: "reactive", kernelType: "react", steps: [], toolsUsed: new Set<string>(),
    scratchpad: new Map<string, string>(), iteration: 0, tokens: 0, cost: 0, status: "thinking", output: null,
    error: null, llmCalls: 0, meta: { maxIterations: 24 }, controllerDecisionLog: [], messages: [],
  };
  const context: KernelContext = {
    input: {
      task,
      availableToolSchemas: AUGMENTED,
      allowedTools: ALLOWED,
      harness: resolveHarnessConfig(fromDisclosureMode("auto")),
      providerName: "ollama",
      modelId: "qwen3:4b",
    },
    profile: { ...profile, maxTokens: 32_768 },
    compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
    toolService: { _tag: "None" },
    hooks: noopHooks,
    toolCallingDriver: new NativeFCDriver(),
  };
  const events = await Effect.runPromise(
    Effect.gen(function* () {
      const seen = yield* Ref.make<AgentEvent[]>([]);
      const bus = yield* EventBus;
      yield* bus.subscribe((ev) => Ref.update(seen, (xs) => [...xs, ev]));
      yield* handleThinking(state, context);
      return yield* Ref.get(seen);
    }).pipe(Effect.provide(Layer.mergeAll(layer, EventBusLive))),
  );
  const request = captured[0];
  if (request === undefined) throw new Error("no wire request captured");
  return { request, events };
}

describe("end to end: the bench agent's turn-1 wire request under the allocator", () => {
  for (const [tier, profile] of [["local", CONTEXT_PROFILES.local], ["mid", CONTEXT_PROFILES.mid]] as const) {
    for (const task of TASKS) {
      it(`${tier} ${task.id}: the wire is the allocation; the schema manifest bills its spend; the index lists the rest`, async () => {
        const { request, events } = await captureTurnOne(task.prompt, profile);
        const surface = turnOne(task.prompt, tier).surface;
        const allocation = surface.allocation!;
        const wire = request.tools ?? [];
        const shipped = wire.map((t) => t.name);
        if (SHIPS_ON_TURN_ONE[task.id]) expect(shipped).toContain(task.write.replace(/\//g, "_"));
        else expect(request.systemPrompt).toContain(`- ${task.write}:`);
        for (const lookup of LOOKUPS) expect(allocation.entries.get(lookup)?.presentation).toBe("compact");
        expect(shipped).toContain(COIN.name);
        expect(shipped).toContain(MARKET.name);
        // Every entry is the tool at its allocated presentation.
        const byWireName = new Map(AUGMENTED.map((t) => [toWireTool(t, FULL_WIRE_PROFILE).name, t]));
        for (const entry of wire) {
          const kernel = byWireName.get(entry.name)!;
          const p = allocation.entries.get(kernel.name)?.presentation;
          expect(p === "full" || p === "compact" || p === "index").toBe(true);
          expect(JSON.stringify(entry)).toBe(JSON.stringify(toWireTool(kernel, wireProfileFor(p ?? "full"))));
        }
        // The llm-exchange schema manifest (2e572fd30) agrees with the allocator's
        // record: the spend, index stubs included (A/B 2026-12-01 G1), within the budget.
        const manifest = request.traceContext?.toolSchemas;
        expect(manifest?.tools.map((t) => t.name)).toEqual(shipped);
        expect(manifest?.tools.reduce((n, t) => n + t.tokens, 0)).toBe(allocation.spent);
        expect(allocation.spent).toBeLessThanOrEqual(allocation.budget ?? 0);
        // A Notion tool with no entry was dropped only because its stub did not fit;
        // it is on neither the wire nor the prompt.
        const dropped = NOTION.filter((t) => !allocation.entries.has(t.name));
        for (const t of dropped) {
          expect(allocation.spent + (COST.index?.(t) ?? 0)).toBeGreaterThan(allocation.budget ?? 0);
          expect(shipped).not.toContain(t.name.replace(/\//g, "_"));
          expect(request.systemPrompt).not.toContain(`- ${t.name}:`);
        }
        // tool-surface-resolved publishes the allocation as core's structured
        // record (entries an array, in allocation order), its spent is the
        // manifest's total, and no reason string re-encodes it.
        const resolved = events.flatMap((e) => (e._tag === "ToolSurfaceResolvedEmitted" ? [e] : []));
        expect(resolved).toHaveLength(1);
        const published = resolved[0]!.allocation;
        expect(published).toEqual({
          mode: allocation.mode,
          entries: [...allocation.entries].map(([tool, e]) => ({ tool, ...e })),
          spent: allocation.spent,
          budget: allocation.budget,
          overrun: allocation.overrun,
        });
        expect(published?.spent).toBe(manifest?.tools.reduce((n, t) => n + t.tokens, 0) ?? 0);
        for (const r of resolved[0]!.reasons) expect(r.reason).not.toContain("[schema=");
        // Native FC: every index tool is a callable stub on the wire (name, purpose, no
        // parameters), and the prompt carries no index text (A/B 2026-12-01: an index
        // line was uncallable, 0 promotions in 75 runs).
        const indexed = NOTION.filter((t) => allocation.entries.get(t.name)?.presentation === "index");
        // Every Notion tool ships a schema, ships a stub, or was dropped by the budget.
        expect(indexed.length + dropped.length).toBeGreaterThan(0);
        for (const t of indexed) {
          expect(request.systemPrompt).not.toContain(`- ${t.name}:`);
          const stub = wire.find((w) => w.name === t.name.replace(/\//g, "_"));
          expect(stub?.inputSchema).toEqual({ type: "object", properties: {}, required: [] });
          // The MCP registration's `[server/tool]` self-name prefix is not repeated in the stub.
          expect(stub?.description.startsWith(`[${t.name}]`)).toBe(false);
        }
        // A harness tool never rides the index onto the native-FC wire (recall did, before 2026-12-01).
        expect(shipped).not.toContain("recall");
        expect(request.systemPrompt).not.toContain("- recall:");
      }, 20000);
    }
  }
});

// Item 289 / B2 + B6: strictDiscover honors focusedTools within permissions,
// and allowedTools supports <server>/* prefix globs without advertising blocked tools.
describe("strictDiscover focusedTools & allowedTools prefix matching (Item 289 / B2 + B6)", () => {
  const schema = (name: string, scope?: "domain" | "harness"): ToolSchema => ({
    name,
    description: `${name} tool`,
    parameters: [],
    ...(scope ? { scope } : {}),
  });

  const catalog: readonly ToolSchema[] = [
    schema("discover-tools", "harness"),
    schema("todo", "harness"),
    schema("shell-execute", "domain"),
    schema("file-read", "domain"),
    schema("file-edit", "domain"),
    schema("cortex", "domain"),
    schema("github/list-issues", "domain"),
    schema("playwright/click", "domain"),
  ];

  it("B2: keeps focusedTools visible on Iteration 0 under strictDiscover while hiding MCP tools", () => {
    const surface = resolveToolSurface({
      ...base,
      augmented: catalog,
      catalog,
      harness: resolveHarnessConfig(fromDisclosureMode("discover")),
      allowedTools: ["shell-execute", "file-read", "file-edit", "cortex", "github/list-issues", "playwright/click"],
      forbiddenTools: [],
      pruneMinTools: 6,
      taskText: "Do you have shell access?",
      allocator: {
        focused: ["shell-execute", "file-read", "cortex"],
        budget: 4000,
        tier: "mid",
        cost: COST,
      },
    });
    const visibleNames = names(surface.visible);
    expect(visibleNames).toContain("shell-execute");
    expect(visibleNames).toContain("file-read");
    expect(visibleNames).toContain("cortex");
    expect(visibleNames).toContain("discover-tools");
    expect(visibleNames).not.toContain("github/list-issues");
    expect(visibleNames).not.toContain("playwright/click");
  });

  it("B2: intersects focusedTools with allowedTools and forbiddenTools (never widens permissions)", () => {
    const surface = resolveToolSurface({
      ...base,
      augmented: catalog,
      catalog,
      harness: resolveHarnessConfig(fromDisclosureMode("discover")),
      allowedTools: ["file-read", "cortex"],
      forbiddenTools: ["cortex"],
      pruneMinTools: 6,
      taskText: "Inspect workspace",
      allocator: {
        focused: ["shell-execute", "file-read", "cortex"],
        budget: 4000,
        tier: "mid",
        cost: COST,
      },
    });
    const visibleNames = names(surface.visible);
    expect(visibleNames).toContain("file-read");
    expect(visibleNames).not.toContain("shell-execute");
    expect(visibleNames).not.toContain("cortex");
  });

  it("B6: honors <server>/* prefix and never advertises a discovered tool blocked by allowedTools", () => {
    const mcpCatalog: readonly ToolSchema[] = [
      schema("discover-tools", "harness"),
      schema("demo-mcp/search", "domain"),
      schema("other-mcp/delete", "domain"),
    ];
    const surface = resolveToolSurface({
      ...base,
      augmented: [schema("discover-tools", "harness")],
      catalog: mcpCatalog,
      harness: resolveHarnessConfig(fromDisclosureMode("discover")),
      allowedTools: ["demo-mcp/*"],
      forbiddenTools: [],
      discovered: ["demo-mcp/search", "other-mcp/delete"],
      pruneMinTools: 6,
      taskText: "search demo docs",
    });
    expect(names(surface.visible)).toContain("demo-mcp/search");
    expect(names(surface.callable)).toContain("demo-mcp/search");
    expect(names(surface.visible)).not.toContain("other-mcp/delete");
    expect(names(surface.callable)).not.toContain("other-mcp/delete");
  });

  it("QA-R7 P2: keeps discover-tools visible on iter 0 in auto mode when unloaded lazy MCP servers exist even if all mounted domain tools fit on the floor", () => {
    const smallCatalog: readonly ToolSchema[] = [
      schema("file-read", "domain"),
      schema("shell-execute", "domain"),
      schema("load_mcp_server", "domain"),
      schema("discover-tools", "harness"),
    ];
    // Without unloaded lazy MCP servers: all mounted domain tools fit on the floor -> discover-tools is hidden.
    const withoutLazy = resolveToolSurface({
      ...base,
      iteration: 0,
      augmented: smallCatalog,
      catalog: smallCatalog,
      harness: resolveHarnessConfig(fromDisclosureMode("auto")),
      allowedTools: ["file-read", "shell-execute", "load_mcp_server"],
      floorTools: ["file-read", "shell-execute", "load_mcp_server"],
      pruneMinTools: 6,
      taskText: "Inspect workspace",
    });
    expect(names(withoutLazy.visible)).not.toContain("discover-tools");

    // With unloaded lazy MCP servers (`lazyLoadTools` non-empty): discover-tools MUST stay visible on iter 0.
    const withLazy = resolveToolSurface({
      ...base,
      iteration: 0,
      augmented: smallCatalog,
      catalog: smallCatalog,
      harness: resolveHarnessConfig(fromDisclosureMode("auto")),
      allowedTools: ["file-read", "shell-execute", "load_mcp_server"],
      floorTools: ["file-read", "shell-execute", "load_mcp_server"],
      lazyLoadTools: ["load_mcp_server"],
      pruneMinTools: 6,
      taskText: "Inspect workspace",
    });
    expect(names(withLazy.visible)).toContain("discover-tools");
  });
});
