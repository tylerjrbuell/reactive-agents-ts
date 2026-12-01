// Run: bun test packages/reasoning/tests/kernel/tool-schema-budget.test.ts --timeout 20000
//
// Tool schemas get a bounded share of the input budget in index mode.
//
// Live failure (2026-12-01, trace 01M8QY1A1FV32WYG3PXK4KHGF1, bonsai-2:27b,
// num_ctx 32768): 40 allowlisted tools (36 Notion MCP tools + web-search +
// crypto-price + meta) shipped every turn, every one "visible: allowed-floor"
// although the disclosure mode was index with the tool index on. The schemas
// took about half the input, compaction cut the thread to its last exchange,
// and the model re-fetched prices it had already read (crypto-price x6).
//
// Rule pinned here (one budget rule, no per-model branch): in index mode the
// visible schemas fit `toolSchemaBudgetTokens(window, outputBudget)`, billed in
// wire tokens of what ships (`wireSchemaCost`, since 2026-12-01). When the
// configured surface does not fit, the allowlist bounds permission, not
// visibility: the needed set (required, relevant, used, discovered, builtin
// floor, meta) keeps full schemas, then hidden tools are promoted as compact
// schemas while the budget lasts, and every remaining tool is listed in the
// tool index by name and one line. Every allowlisted tool still resolves.
//
// RED-ON-CUT: drop the `overBudget` arm in `resolveToolSurface`
// (tool-surface.ts) -> the 40-tool cells fail ("allowed-floor" again).
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService } from "@reactive-agents/llm-provider";
import type { CompletionRequest, CompletionResponse, StreamEvent, StructuredCompletionRequest } from "@reactive-agents/llm-provider";
import { NativeFCDriver } from "@reactive-agents/tools";
import { resolveToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";
import {
  buildToolIndexCallableSchemas,
  buildToolIndexText,
} from "../../src/kernel/capabilities/reason/tool-index-disclosure.js";
import { unavailableToolsOf } from "../../src/kernel/capabilities/reason/unavailable-tool-hint.js";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { noopHooks, type KernelContext, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { resolveHarnessConfig, fromDisclosureMode } from "../../src/harness-config.js";
import {
  budgetCost,
  toolSchemaBudgetTokens,
  MIN_TOOL_SCHEMA_BUDGET_TOKENS,
  PROJECTION_OUTPUT_BUDGET,
  type SchemaBudget,
} from "../../src/assembly/capability.js";
import { toWireTool, wireSchemaCost, type WireToolProfile } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import { compactToolDescription, type ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

/** The trace's allowlisted domain tools (run-started.config.builder.tools.allowedNames). */
const NOTION = [
  "create-comment", "create-database", "create-file-upload", "create-folder", "create-meeting-note",
  "create-pages", "create-suggested-edit", "create-view", "delete-comment", "delete-databases",
  "delete-pages", "download-attachment", "download-skill", "duplicate-page", "fetch", "get-comments",
  "get-enabled-skills", "get-self", "get-suggested-edit", "get-users", "get-version-changes",
  "list-favorite-pages", "list-page-backlinks", "list-private-pages", "list-recent-pages",
  "list-shared-pages", "memory-search", "move-pages", "search", "update-comment",
  "update-data-source", "update-folder", "update-page", "update-view",
].map((s) => `notion/notion-${s}`);

/** An MCP-sized schema: a first sentence plus kilobytes of usage prose (Notion's are larger). */
const mcp = (name: string): ToolSchema => ({
  name,
  description: `Runs ${name.split("/").pop()} against the workspace. ${"Usage notes and examples. ".repeat(100)}`,
  parameters: [
    { name: "id", type: "string", description: `Target id. ${"x".repeat(200)}`, required: true },
    { name: "body", type: "object", description: `Payload. ${"y".repeat(300)}` },
  ],
});
const simple = (name: string, description: string): ToolSchema => ({
  name,
  description,
  parameters: [{ name: "query", type: "string", description: "What to look up", required: true }],
});

const WEB = simple("web-search", "Search the web for current information");
const CRYPTO = simple("crypto-price", "Get the current price of crypto currencies");
const DOMAIN: readonly ToolSchema[] = [WEB, CRYPTO, ...NOTION.map(mcp)];
const META: readonly ToolSchema[] = [simple("todo", "Track the task checklist"), simple("recall", "Read a stored result")];
const ALLOWED = [...DOMAIN.map((t) => t.name), "todo", "recall", "final-answer", "task-complete", "context-status"];
const TASK =
  "Find the current price of the major crypto currencies (BTC ,XRP, ETH, XLM) and research each currency market trends then create a new Notion page with the markdown report in it";

const INDEX = resolveHarnessConfig(fromDisclosureMode("index"));
// The end-to-end turn below runs the mid profile (full wire detail) on native FC
// with no provider named, so the wire unit is the full entry, no tokenizer family.
const WIRE_PROFILE: WireToolProfile = { compactProfile: false, compactMode: "none" };
const budgetOf = (tokens: number): SchemaBudget<ToolSchema> => ({ tokens, cost: wireSchemaCost(WIRE_PROFILE, { nativeFC: true }) });
const BUDGET = budgetOf(toolSchemaBudgetTokens(32_768, PROJECTION_OUTPUT_BUDGET));

const base = {
  finalAnswerSchema: simple("final-answer", "Emit the final answer"),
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
  taskText: TASK,
  harness: INDEX,
};

/** Wire tokens of a set, in the budget's unit. */
const total = (xs: readonly ToolSchema[]) => budgetCost(xs, BUDGET);
const names = (xs: readonly ToolSchema[]) => xs.map((t) => t.name);

describe("index mode: the tool surface fits its share of the input budget", () => {
  const surface = resolveToolSurface({
    ...base,
    augmented: [...DOMAIN, ...META],
    allowedTools: ALLOWED,
    schemaBudget: BUDGET,
  });

  it("the trace's configured surface is over budget (fixture sanity)", () => {
    expect(total([...DOMAIN, ...META])).toBeGreaterThan(BUDGET.tokens);
  });

  it("visible schemas fit the budget; the allowlist is not a visibility reason", () => {
    expect(total(surface.visible)).toBeLessThanOrEqual(BUDGET.tokens);
    expect(surface.visible.length).toBeLessThan(DOMAIN.length);
    for (const t of surface.visible) expect(surface.reasons.get(t.name)).not.toContain("allowed-floor");
  });

  it("an allowlisted tool left out says why", () => {
    const hidden = NOTION.find((n) => !names(surface.visible).includes(n));
    expect(hidden).toBeDefined();
    expect(surface.reasons.get(hidden!)).toContain("tool-schema budget");
  });

  it("promoted compact schemas stay within the rest of the budget; every other hidden tool is in the index by name", () => {
    expect(surface.indexBudgetChars).toBeDefined();
    const promoted = buildToolIndexCallableSchemas(surface.universe, surface.visible, undefined, surface.indexBudgetChars);
    expect(total(surface.visible) + total(promoted)).toBeLessThanOrEqual(BUDGET.tokens);
    const text = buildToolIndexText(surface.universe, surface.visible, undefined, surface.indexBudgetChars);
    const shown = new Set([...names(surface.visible), ...names(promoted)]);
    const indexed = DOMAIN.filter((t) => !shown.has(t.name));
    expect(indexed.length).toBeGreaterThan(0);
    for (const t of indexed) expect(text).toContain(`- ${t.name}:`);
  });

  it("a native call to an indexed tool still resolves (universe keeps every allowlisted tool)", () => {
    for (const t of DOMAIN) expect(names(surface.universe)).toContain(t.name);
    const unavailable = unavailableToolsOf({
      nativeCallNames: ["notion/notion-create-pages"],
      text: "",
      universe: surface.universe,
      knownNames: [],
    });
    expect(unavailable).toEqual([]);
  });

  it("a used tool keeps its full schema next turn (the needed set is never cut)", () => {
    const next = resolveToolSurface({
      ...base,
      augmented: [...DOMAIN, ...META],
      allowedTools: ALLOWED,
      toolsUsed: ["notion/notion-create-pages", "crypto-price"],
      schemaBudget: BUDGET,
    });
    expect(names(next.visible)).toContain("notion/notion-create-pages");
    expect(names(next.visible)).toContain("crypto-price");
  });
});

describe("controls: the budget changes nothing that fits", () => {
  it("a small allowlisted set within budget ships every schema", () => {
    const small = [WEB, CRYPTO, mcp("notion/notion-search")];
    const r = resolveToolSurface({
      ...base,
      augmented: [...small, ...META],
      allowedTools: names(small),
      schemaBudget: BUDGET,
    });
    for (const t of small) expect(names(r.visible)).toContain(t.name);
    expect(buildToolIndexText(r.universe, r.visible, undefined, r.indexBudgetChars)).toBe("");
  });

  it("a 2,048-token window (unknown model) still ships a small set: the budget has a floor", () => {
    const tiny = toolSchemaBudgetTokens(2048, PROJECTION_OUTPUT_BUDGET);
    expect(tiny).toBe(MIN_TOOL_SCHEMA_BUDGET_TOKENS);
    const tool = simple("seam_marker_tool", "A marker tool");
    const r = resolveToolSurface({ ...base, taskText: "say hi", augmented: [tool, ...META], allowedTools: [tool.name], schemaBudget: budgetOf(tiny) });
    expect(names(r.visible)).toContain("seam_marker_tool");
  });

  it("over budget with nothing needed or relevant: domain tools fill the budget, never meta alone", () => {
    const r = resolveToolSurface({
      ...base,
      taskText: "say hi",
      augmented: [...NOTION.map(mcp), ...META],
      allowedTools: NOTION,
      schemaBudget: BUDGET,
    });
    const domain = r.visible.filter((t) => t.name.startsWith("notion/"));
    expect(domain.length).toBeGreaterThan(0);
    expect(total(r.visible)).toBeLessThanOrEqual(BUDGET.tokens);
  });

  it("no budget given: the allowlist floor is unchanged (all 36 visible as allowed-floor)", () => {
    const r = resolveToolSurface({ ...base, augmented: [...DOMAIN, ...META], allowedTools: ALLOWED });
    for (const t of DOMAIN) expect(r.reasons.get(t.name)).toBe("visible: allowed-floor");
    expect(r.indexBudgetChars).toBeUndefined();
  });

  it("index off (full mode): the budget does not apply", () => {
    const r = resolveToolSurface({
      ...base,
      harness: resolveHarnessConfig(fromDisclosureMode("full")),
      lazyMode: false,
      augmented: [...DOMAIN, ...META],
      allowedTools: ALLOWED,
      schemaBudget: BUDGET,
    });
    for (const t of DOMAIN) expect(names(r.visible)).toContain(t.name);
    expect(r.indexBudgetChars).toBeUndefined();
  });
});

// ── End to end: one think turn, the wire request the provider receives ──────
const CANNED: readonly StreamEvent[] = [
  { type: "text_delta", text: "ok" },
  { type: "content_complete", content: "ok" },
  { type: "usage", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 } },
];

async function captureWire(): Promise<CompletionRequest> {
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
      getModelConfig: () => Effect.succeed({ provider: "ollama", model: "bonsai-2:27b" }),
      getStructuredOutputCapabilities: () => Effect.succeed({ nativeJsonMode: false, jsonSchemaEnforcement: false, prefillSupport: false, grammarConstraints: false }),
      capabilities: () => Effect.succeed({ supportsToolCalling: true, supportsStreaming: true, supportsSystemPrompt: true, supportsLogprobs: false, supportsNativeStreaming: true, supportsPromptCaching: false }),
    }),
  );
  const state: KernelState = {
    taskId: "schema-budget", strategy: "reactive", kernelType: "react", steps: [], toolsUsed: new Set<string>(),
    scratchpad: new Map<string, string>(), iteration: 0, tokens: 0, cost: 0, status: "thinking", output: null,
    error: null, llmCalls: 0, meta: { maxIterations: 10 }, controllerDecisionLog: [], messages: [],
  };
  const context: KernelContext = {
    input: { task: TASK, availableToolSchemas: [...DOMAIN, ...META], allowedTools: ALLOWED, harness: INDEX },
    profile: { ...CONTEXT_PROFILES.mid, maxTokens: 32_768 },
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

describe("end to end: the wire request in index mode with the trace's 40-tool allowlist", () => {
  it("ships fewer than all schemas, within the budget, and indexes the rest by name", async () => {
    const request = await captureWire();
    const wire = (request.tools ?? []) as readonly { name: string }[];
    expect(wire.length).toBeLessThan(DOMAIN.length);
    // The budget bills what ships: every wire entry is byte-identical to the
    // budget unit's `toWireTool` of its kernel schema (a visible schema, or a
    // promoted one with its summary description), so the billed total is the
    // wire's own total, and it fits the budget.
    const kernelByWire = new Map([...DOMAIN, ...META].map((t) => [toWireTool(t, WIRE_PROFILE).name, t]));
    let billed = 0;
    for (const entry of request.tools ?? []) {
      const kernel = kernelByWire.get(entry.name);
      expect(kernel).toBeDefined();
      const visible = toWireTool(kernel!, WIRE_PROFILE);
      const promoted = { ...kernel!, description: compactToolDescription(kernel!, "summary") };
      const asPromoted = toWireTool(promoted, WIRE_PROFILE);
      expect([JSON.stringify(visible), JSON.stringify(asPromoted)]).toContain(JSON.stringify(entry));
      billed += BUDGET.cost(JSON.stringify(entry) === JSON.stringify(visible) ? kernel! : promoted);
    }
    expect(billed).toBeLessThanOrEqual(BUDGET.tokens);
    const sanitized = new Set(wire.map((t) => t.name));
    const missing = DOMAIN.filter((t) => !sanitized.has(t.name) && !sanitized.has(t.name.replace(/\//g, "_")));
    expect(missing.length).toBeGreaterThan(0);
    for (const t of missing) expect(request.systemPrompt).toContain(`- ${t.name}:`);
  }, 20000);
});
