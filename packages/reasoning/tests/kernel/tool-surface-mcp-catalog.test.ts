// Run: bun test packages/reasoning/tests/kernel/tool-surface-mcp-catalog.test.ts --timeout 20000
//
// The tool surface over a real MCP catalog: the context-starvation bench
// fixture (packages/benchmarks/src/context-starvation/notion-tools.json, 40
// real Notion `inputSchema`s) plus the bench's two `defineTool` data tools,
// built the way the runtime builds them (`mcpInputSchemaToParameters` + the
// tool service's MCP registration; `defineTool(...).definition`).
//
// Four defects, each found zero-token (wiki/Experiments/2026-12-01-tool-context-spikes.md,
// wiki/Research/Harness-Reports/2026-12-01-context-starvation-ablation.md):
//   1. UNIT: the index-mode schema budget billed kernel `ToolSchema` JSON
//      (6.5x the compact wire), so it shipped about 5% of the window.
//   2. FILL: catalog order with skip-if-not-fit, so the largest needed tool
//      (`notion-create-pages`) lost to small unrelated ones.
//   3. NAMESPACE: "notion" in every notion/notion-* slug counted as a
//      distinctive keyword, so a task naming Notion marked all 40 relevant.
//   4. OWN TOOLS: the runtime lists MCP tools before the agent's own tools and
//      the head-truncation guard sheds from the tail, so a 42-tool surface at
//      32K shed coin-price and market-search; qwen3:4b wrote invented prices.
//
// Also pinned: 5. the tool index promoted a hidden harness tool (`recall`) onto
// the native-FC wire, past its offer rule and the domain-only FC rule.
//
// RED-ON-CUT (run 2026-12-01, restored after each):
//   1. `wireSchemaCost` bills `JSON.stringify(ts)` (kernel JSON) -> "uses the budget" + csf-comment fail.
//   2. fitSchemaBudget fills candidates in catalog order with "skip" -> the 8K cell fails.
//   3. `namespacedSlugParts` keeps namespace words -> the "namespace" cell fails.
//   4. `agentToolsFirst` returns its input -> the guard cell sheds coin-price; the order cell fails.
//      Dropping `...own` from fitSchemaBudget's floor -> the "floored" cell fails.
//   5. the index keeps harness tools -> the three end-to-end cells fail (recall on the wire, over budget).
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer, Schema, Stream } from "effect";
import { defineTool, mcpInputSchemaToParameters, NativeFCDriver } from "@reactive-agents/tools";
import { estimateTokenCount, LLMService, resolveCapability } from "@reactive-agents/llm-provider";
import type { CompletionRequest, CompletionResponse, StreamEvent, StructuredCompletionRequest } from "@reactive-agents/llm-provider";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { noopHooks, type KernelContext, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { resolveToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { buildToolIndexCallableSchemas } from "../../src/kernel/capabilities/reason/tool-index-disclosure.js";
import { toWireTool, wireSchemaCost, type WireToolProfile } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import { preflightHeadTruncation } from "../../src/kernel/capabilities/reason/head-truncation-guard.js";
import { compactToolDescription, filterToolsByRelevance, rankToolsByRelevance, type ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import { resolveHarnessConfig, fromDisclosureMode } from "../../src/harness-config.js";
import { budgetCost, toolSchemaBudgetTokens, PROJECTION_OUTPUT_BUDGET, type SchemaBudget } from "../../src/assembly/capability.js";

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

// qwen3:4b on Ollama at 32K, local tier (compact wire profile), native FC.
const PROFILE: WireToolProfile = { compactProfile: true, compactMode: "none" };
const FAMILY = resolveCapability("ollama", "qwen3:4b").tokenizerFamily;
const budgetFor = (window = 32_768): SchemaBudget<ToolSchema> => ({
  tokens: toolSchemaBudgetTokens(window, PROJECTION_OUTPUT_BUDGET),
  cost: wireSchemaCost(PROFILE, { tokenizerFamily: FAMILY, nativeFC: true }),
});

const base = {
  finalAnswerSchema: { name: "final-answer", description: "Emit the final answer", parameters: [] } as ToolSchema,
  lazyMode: true,
  pressureCritical: false,
  hasClassification: false,
  requiredTools: [] as readonly string[],
  relevantTools: [] as readonly string[],
  toolsUsed: [] as readonly string[],
  discovered: [] as readonly string[],
  gateBlockedTools: [] as readonly string[],
  missingRequiredTools: [] as readonly string[],
  pruneMinTools: 15,
  augmented: AUGMENTED,
  allowedTools: ALLOWED,
};
const names = (xs: readonly ToolSchema[]) => xs.map((t) => t.name);

/** Turn 1 in index mode: what the wire carries (visible + promoted) and its cost. */
function turnOne(prompt: string, window?: number) {
  const budget = budgetFor(window);
  const surface = resolveToolSurface({
    ...base,
    taskText: prompt,
    harness: resolveHarnessConfig(fromDisclosureMode("index")),
    schemaBudget: budget,
  });
  const promoted = buildToolIndexCallableSchemas(surface.universe, surface.visible, undefined, surface.indexBudgetChars);
  const wire = [...surface.visible, ...promoted];
  return { surface, promoted, wire, wireTokens: shippedTokens(wire), budget };
}

/**
 * Tokens of the wire entries these schemas ship as, measured here (not via the
 * budget's `cost`), so a wrong budget unit cannot grade itself. Meta tools stay
 * off the native-FC wire.
 */
const shippedTokens = (xs: readonly ToolSchema[]): number =>
  xs
    .filter((t) => !META.some((m) => m.name === t.name))
    .reduce(
      (n, t) => n + Effect.runSync(estimateTokenCount([{ role: "user", content: JSON.stringify(toWireTool(t, PROFILE)) }], FAMILY)),
      0,
    );

describe("defect 1 (unit): the schema budget bills the wire that ships", () => {
  it("instrument: a real create-pages kernel schema is several times its compact wire entry", () => {
    const createPages = NOTION.find((t) => t.name === "notion/notion-create-pages")!;
    const kernelChars = JSON.stringify(createPages).length;
    const wireChars = JSON.stringify(toWireTool(createPages, PROFILE)).length;
    expect(kernelChars).toBeGreaterThan(4 * wireChars);
  });

  it("turn 1 uses the budget it is given (more than half of it), and stays within it", () => {
    for (const task of TASKS) {
      const { wireTokens, budget } = turnOne(task.prompt);
      expect(wireTokens).toBeLessThanOrEqual(budget.tokens);
      expect(wireTokens).toBeGreaterThan(budget.tokens / 2);
    }
  });

  it("the catalog is over the budget, so the budget is what decides (fixture sanity)", () => {
    const budget = budgetFor();
    expect(budgetCost(AUGMENTED, budget)).toBeGreaterThan(budget.tokens);
  });
});

describe("defect 2 (fill): ranked fill ships the needed write tool with its schema", () => {
  for (const task of TASKS) {
    it(`${task.id}: ${task.write} and both data tools are on the turn-1 wire`, () => {
      const { wire, surface } = turnOne(task.prompt);
      expect(names(wire)).toContain(task.write);
      expect(names(surface.visible)).toContain(COIN.name);
      expect(names(surface.visible)).toContain(MARKET.name);
    });
  }

  // At an 8K window the budget is its 2,000-token floor: room for one large
  // Notion write tool next to the agent's tools. `create-pages` precedes
  // `update-page` in the catalog; a catalog-order fill ships it and skips
  // `update-page`, the tool the update task needs.
  it("tight window (8K): the top-ranked write tool ships; lower-ranked ones drop, never the reverse", () => {
    const { surface, budget } = turnOne(TASKS[1].prompt, 8_192);
    expect(names(surface.visible)).toContain("notion/notion-update-page");
    expect(names(surface.visible)).not.toContain("notion/notion-create-pages");
    expect(budgetCost(surface.visible, budget)).toBeLessThanOrEqual(budget.tokens);
  });

  it("csf-report: create-pages is a full visible schema, ranked first among Notion tools", () => {
    const { surface } = turnOne(TASKS[0].prompt);
    expect(names(surface.visible)).toContain("notion/notion-create-pages");
    expect(surface.reasons.get("notion/notion-create-pages")).toMatch(/heuristic-relevant|relevance-ranked/);
    expect(rankToolsByRelevance(TASKS[0].prompt, NOTION)[0]?.name).toBe("notion/notion-create-pages");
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
  // The trace was at 32K with the pre-87ab67ab3 wire (nested descriptions
  // kept); today's compact wire for these 42 tools fits 32K, so the window
  // here is 16K to make the guard shed. The mechanism is the same.
  it("full disclosure over 42 tools at 16K: the head-truncation guard sheds MCP tools, never coin-price or market-search", async () => {
    const surface = resolveToolSurface({
      ...base,
      taskText: TASKS[1].prompt,
      harness: resolveHarnessConfig(fromDisclosureMode("full")),
      lazyMode: false,
    });
    const wireTools = surface.callable.filter((t) => !META.some((m) => m.name === t.name)).map((t) => toWireTool(t, PROFILE));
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
    const surface = resolveToolSurface({
      ...base,
      taskText: TASKS[1].prompt,
      harness: resolveHarnessConfig(fromDisclosureMode("full")),
      lazyMode: false,
    });
    const visible = names(surface.visible);
    expect(visible.slice(0, 2)).toEqual([COIN.name, MARKET.name]);
    expect(visible.filter((n) => n.startsWith("notion/"))).toEqual(NOTION.map((t) => t.name));
  });

  it("over the index budget, the agent's tools are floored even when no keyword names them", () => {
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

/** Turn 1 of the bench's agent (ollama qwen3:4b, local profile at 32K, index disclosure). */
async function captureTurnOne(task: string): Promise<CompletionRequest> {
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
      harness: resolveHarnessConfig(fromDisclosureMode("index")),
      providerName: "ollama",
      modelId: "qwen3:4b",
    },
    profile: { ...CONTEXT_PROFILES.local, maxTokens: 32_768 },
    compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
    toolService: { _tag: "None" },
    hooks: noopHooks,
    toolCallingDriver: new NativeFCDriver(),
  };
  await Effect.runPromise(handleThinking(state, context).pipe(Effect.provide(layer)));
  const request = captured[0];
  if (request === undefined) throw new Error("no wire request captured");
  return request;
}

describe("end to end: the bench agent's turn-1 wire request", () => {
  for (const task of TASKS) {
    it(`${task.id}: ships ${task.write} and both data tools, byte-identical to the budget unit, within the budget`, async () => {
      const request = await captureTurnOne(task.prompt);
      const wire = request.tools ?? [];
      const shipped = wire.map((t) => t.name);
      expect(shipped).toContain(task.write.replace(/\//g, "_"));
      expect(shipped).toContain(COIN.name);
      expect(shipped).toContain(MARKET.name);
      // Every entry is what the budget billed: toWireTool of a visible schema or of a promoted one.
      const byWireName = new Map(AUGMENTED.map((t) => [toWireTool(t, PROFILE).name, t]));
      for (const entry of wire) {
        const kernel = byWireName.get(entry.name)!;
        const forms = [kernel, { ...kernel, description: compactToolDescription(kernel, "summary") }].map((t) => JSON.stringify(toWireTool(t, PROFILE)));
        expect(forms).toContain(JSON.stringify(entry));
      }
      const tokens = wire.reduce(
        (n, e) => n + Effect.runSync(estimateTokenCount([{ role: "user", content: JSON.stringify(e) }], FAMILY)),
        0,
      );
      expect(tokens).toBeLessThanOrEqual(budgetFor().tokens);
      // A harness tool never rides the index onto the native-FC wire (recall did, before 2026-12-01).
      expect(shipped).not.toContain("recall");
    }, 20000);
  }
});
