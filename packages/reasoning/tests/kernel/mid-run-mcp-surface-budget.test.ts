// Run: bun run repo test packages/reasoning/tests/kernel/mid-run-mcp-surface-budget.test.ts
//
// Tools of an MCP server connected in ToolService join the think surface's
// pre-prune set (resolve-think-surface.ts), so the allocator budgets them; they
// are never `discovered` (that pins full schemas outside the allocator: the
// 3 -> 83 tool blowup noted in tool-capabilities.ts). Permission is unchanged:
// allow-list, deny-list, and disconnected/errored servers grant nothing.
import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import { LLMService, TestLLMService, type CompletionRequest } from "@reactive-agents/llm-provider";
import { ToolService, createToolsLayer, NativeFCDriver, TextParseDriver } from "@reactive-agents/tools";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { resolveThinkToolSurface } from "../../src/kernel/capabilities/reason/resolve-think-surface.js";
import { ATTACHED_TOOL_TOKENS } from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { noopHooks, type KernelContext, type KernelState } from "../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { NO_TOOL_EVIDENCE } from "../../src/kernel/capabilities/verify/requirement-state.js";
import { withEvidence } from "./tool-evidence-fixture.js";

const BUILTIN = { name: "file-read", description: "Read a file", parameters: [] };
const LOAD = { name: "load_mcp_server", description: "Connect an MCP server", parameters: [] };
const DISCOVER = { name: "discover-tools", description: "Search for more tools", parameters: [], scope: "domain" as const };
const FILLER = ["web-search", "file-write", "file-edit", "grep", "list-directory", "cortex", "shell-execute", "request_user_input"].map((name) => ({
  name,
  description: `${name}: ` + "does a useful thing with many words. ".repeat(40),
  parameters: [{ name: "a", type: "string", description: "x ".repeat(120), required: true }],
}));

interface MockMcpServer {
  readonly name: string;
  readonly status: "connected" | "disconnected" | "error";
}

const stateWith = (overrides: Partial<KernelState> = {}): KernelState =>
  withEvidence({
    taskId: "t", strategy: "reactive", kernelType: "react", steps: [], evidence: NO_TOOL_EVIDENCE,
    toolsUsed: new Set<string>(["load_mcp_server"]), scratchpad: new Map<string, string>(), iteration: 1, tokens: 0, cost: 0,
    status: "thinking", output: null, error: null, llmCalls: 1, meta: { maxIterations: 10 }, controllerDecisionLog: [], messages: [],
    ...overrides,
  });

const ctx = (extra: Partial<KernelContext["input"]> = {}): KernelContext => ({
  input: {
    task: "Use the connected server to fetch the daily stamp.", // names no tool of the server
    availableToolSchemas: [BUILTIN, LOAD, ...FILLER], allToolSchemas: [BUILTIN, LOAD, ...FILLER],
    harness: { lazyDisclosure: true, toolDiscovery: false, toolIndex: true, disclosureMode: "auto" },
    ...extra,
  },
  profile: CONTEXT_PROFILES["frontier"],
  compression: { enabled: false, maxResultChars: 4000, previewLines: 10, arrayPreviewItems: 5 },
  toolService: { _tag: "None" }, hooks: noopHooks, toolCallingDriver: new TextParseDriver(), memoryService: { _tag: "None" },
});

const serverTools = (n: number, server = "qaecho") =>
  Array.from({ length: n }, (_, i) => ({
    name: `${server}/tool_${i}`,
    description: `tool ${i} of ${server}`,
    parameters: [{ name: "word", type: "string", description: "w", required: true }],
    riskLevel: "low" as const, timeoutMs: 1000, requiresApproval: false, source: "mcp" as const,
  }));

const run = (
  servers: readonly MockMcpServer[],
  extra: Partial<KernelContext["input"]>,
  tools = serverTools(1),
  stateOverrides: Partial<KernelState> = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const ts = yield* ToolService;
      for (const def of tools) yield* ts.register(def, () => Effect.succeed("ok"));
      const mcpServers = servers.map((s) => ({
        name: s.name,
        version: "1.0.0",
        transport: "stdio" as const,
        tools: [],
        status: s.status,
      }));
      return yield* resolveThinkToolSurface({ state: stateWith(stateOverrides), context: ctx(extra) }).pipe(
        Effect.provideService(ToolService, {
          ...ts,
          listMCPServers: () => Effect.succeed(mcpServers),
        }),
      );
    }).pipe(Effect.provide(createToolsLayer())),
  );

const universeOf = (r: Awaited<ReturnType<typeof run>>): readonly string[] => r.toolSurface.universe.map((t) => t.name);
const callableOf = (r: Awaited<ReturnType<typeof run>>): readonly string[] => r.toolSurface.callable.map((t) => t.name);

const CONNECTED_QAECHO: readonly MockMcpServer[] = [{ name: "qaecho", status: "connected" }];

describe("hydrated server tools reach the surface through the allocator", () => {
  it("a loaded server's tool joins the pre-prune set without the task naming it, budgeted not pinned", async () => {
    const r = await run(CONNECTED_QAECHO, {});
    expect(universeOf(r)).toContain("qaecho/tool_0"); // the resolver heals a call to it, the allocator lists it in the index
    expect(r.toolSurface.reasons.get("qaecho/tool_0")).not.toBe("discovered");
  });

  it("nothing joins without a connected MCP server in ToolService", async () => {
    expect(universeOf(await run([], {}, []))).not.toContain("qaecho/tool_0");
    for (const servers of [
      [{ name: "qaecho", status: "disconnected" as const }],
      [{ name: "qaecho", status: "error" as const }],
    ]) {
      expect(universeOf(await run(servers, {}))).not.toContain("qaecho/tool_0");
    }
  });

  it("only the loaded server's tools join", async () => {
    const r = await run(
      [...CONNECTED_QAECHO, { name: "other", status: "disconnected" }],
      {},
      [...serverTools(1), ...serverTools(1, "other")],
    );
    expect(universeOf(r)).toContain("qaecho/tool_0");
    expect(universeOf(r)).not.toContain("other/tool_0");
  });

  it("a 40-tool server does not blow the tools array: no full schema, and at most the loaded-tool share in tokens", async () => {
    const r = await run(CONNECTED_QAECHO, {}, serverTools(40));
    expect(universeOf(r).filter((n) => n.startsWith("qaecho/")).length).toBe(40);
    const shipped = [...(r.toolSurface.allocation?.entries ?? [])].filter(([n]) => n.startsWith("qaecho/")).map(([, e]) => e);
    expect(shipped.filter((e) => e.presentation === "full")).toEqual([]);
    expect(shipped.reduce((n, e) => n + e.tokens, 0)).toBeLessThanOrEqual(ATTACHED_TOOL_TOKENS);
    expect(callableOf(r).filter((n) => n.startsWith("qaecho/")).length).toBeLessThan(40);
  });

  it("the allow-list still bounds it: a load the list does not permit grants nothing", async () => {
    const permitted = await run(CONNECTED_QAECHO, { allowedTools: ["file-read", "load_mcp_server"] });
    expect(universeOf(permitted)).toContain("qaecho/tool_0"); // the permitted load grants the server prefix
    const blocked = await run(CONNECTED_QAECHO, { allowedTools: ["file-read", "web-search"] });
    expect(universeOf(blocked)).not.toContain("qaecho/tool_0");
  });

  it("already-connected MCP server at Turn 0 exposes tools on tool-surface-resolved (auto and discover modes)", async () => {
    const turn0 = { iteration: 0, toolsUsed: new Set<string>(), llmCalls: 0 };
    const autoTurn0 = await run(CONNECTED_QAECHO, {}, serverTools(3, "qaecho"), turn0);
    expect(universeOf(autoTurn0)).toContain("qaecho/tool_0");
    expect(callableOf(autoTurn0)).toContain("qaecho/tool_0");
    expect(autoTurn0.toolSurface.reasons.get("qaecho/tool_0")).not.toContain("lazy-undisclosed");

    const discoverTurn0 = await run(
      CONNECTED_QAECHO,
      { harness: { lazyDisclosure: true, toolDiscovery: true, toolIndex: false, disclosureMode: "discover" } },
      serverTools(3, "qaecho"),
      turn0,
    );
    expect(callableOf(discoverTurn0)).toContain("qaecho/tool_0");
    expect(discoverTurn0.toolSurface.reasons.get("qaecho/tool_0")).not.toContain("lazy-undisclosed");
  });

  it("strict disclosure: discover admits connected/loaded MCP tools after load_mcp_server (including alreadyLoaded) and bounds huge servers", async () => {
    const r = await run(CONNECTED_QAECHO, {
      harness: { lazyDisclosure: true, toolDiscovery: true, toolIndex: false, disclosureMode: "discover" },
    });
    expect(callableOf(r)).toContain("qaecho/tool_0");
    expect(r.toolSurface.reasons.get("qaecho/tool_0")).not.toContain("lazy-undisclosed");

    // 66-tool server (e.g. notion): admits tools within ATTACHED_TOOL_TOKENS without blowing Turn-0 budget
    // and never hides overflow tools as lazy-undisclosed.
    const huge = await run(
      [{ name: "notion", status: "connected" }],
      { harness: { lazyDisclosure: true, toolDiscovery: true, toolIndex: false, disclosureMode: "discover" } },
      serverTools(66, "notion"),
      { iteration: 0, toolsUsed: new Set<string>(), llmCalls: 0 },
    );
    const visibleNotion = callableOf(huge).filter((n) => n.startsWith("notion/"));
    expect(visibleNotion.length).toBeGreaterThan(0);
    expect(visibleNotion.length).toBeLessThan(66);
    expect(universeOf(huge).filter((n) => n.startsWith("notion/")).length).toBe(66);
    for (const name of universeOf(huge).filter((n) => n.startsWith("notion/"))) {
      expect(huge.toolSurface.reasons.get(name)).not.toContain("lazy-undisclosed");
    }
    const notionTokens = [...(huge.toolSurface.allocation?.entries ?? [])]
      .filter(([n]) => n.startsWith("notion/"))
      .reduce((sum, [, e]) => sum + e.tokens, 0);
    expect(notionTokens).toBeLessThanOrEqual(ATTACHED_TOOL_TOKENS);
  });
});

describe("an MCP server loaded mid-run leaves the system prompt alone", () => {
  it("the system prompt stays byte-identical while the overflow becomes reachable through discover-tools", async () => {
    const offered = [BUILTIN, LOAD, DISCOVER];
    const requests: CompletionRequest[] = [];
    const inner = TestLLMService([{ text: "Loading the server next." }, { text: "Still thinking." }]);
    const llm = Layer.succeed(LLMService, LLMService.of({
      ...inner,
      stream: (request) => {
        requests.push(request);
        return inner.stream(request);
      },
    }));
    const context: KernelContext = {
      ...ctx({ availableToolSchemas: offered, allToolSchemas: offered, harness: { lazyDisclosure: true, toolDiscovery: true, toolIndex: true, disclosureMode: "auto" } }),
      toolCallingDriver: new NativeFCDriver(),
    };
    let connected = false;
    await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        for (const def of serverTools(150)) yield* ts.register(def, () => Effect.succeed("ok"));
        const live = {
          ...ts,
          listMCPServers: () =>
            Effect.succeed([{ name: "qaecho", version: "1.0.0", transport: "stdio" as const, tools: [], status: connected ? "connected" as const : "disconnected" as const }]),
        };
        const think = (s: KernelState) => handleThinking(s, context).pipe(Effect.provideService(ToolService, live));
        const after = yield* think(stateWith({ iteration: 0, toolsUsed: new Set<string>(), llmCalls: 0 }));
        connected = true;
        yield* think({ ...after, status: "thinking", iteration: 1, toolsUsed: new Set(["load_mcp_server"]) });
      }).pipe(Effect.provide(Layer.merge(createToolsLayer(), llm))),
    );
    const wire = requests.map((r) => (r.tools ?? []).map((t) => t.name));
    expect(wire.length).toBe(2);
    expect(wire[0]).not.toContain("discover-tools");
    expect(wire[1]!.some((n) => n.startsWith("qaecho_"))).toBe(true);
    expect(wire[1]!.filter((n) => n.startsWith("qaecho_")).length).toBeLessThan(150);
    expect(wire[1]).toContain("discover-tools");
    expect(requests[1]!.systemPrompt).toBe(requests[0]!.systemPrompt);
  });
});

describe("session idle-turn LRU eviction for hydrated MCP servers on Turn 0", () => {
  const sessionTurnMessages = (usedServersByTurn: readonly (string | null)[]) =>
    usedServersByTurn.flatMap((server, idx) =>
      server === null
        ? [
            { role: "user" as const, content: `Turn ${idx + 1} general question`, sessionTurn: true as const },
            { role: "assistant" as const, content: `Answer ${idx + 1}`, sessionTurn: true as const },
          ]
        : [
            { role: "user" as const, content: `Turn ${idx + 1} use ${server}`, sessionTurn: true as const },
            {
              role: "assistant" as const,
              content: "",
              toolCalls: [{ id: `tc-${idx}`, name: `${server}/tool_0`, arguments: {} }],
              sessionTurn: true as const,
            },
            {
              role: "tool_result" as const,
              toolCallId: `tc-${idx}`,
              toolName: `${server}/tool_0`,
              content: "ok",
              sessionTurn: true as const,
            },
            { role: "assistant" as const, content: `Done ${idx + 1}`, sessionTurn: true as const },
          ],
    );

  it("evicts a connected MCP server idle for > 3 turns on Turn 0 while keeping it discoverable and Turn-0 compact", async () => {
    // Turn 1 used airbnb, Turns 2-4 did not use airbnb -> 3 idle turns after Turn 1 (4th turn ago).
    const messages = sessionTurnMessages(["airbnb", null, null, null]);
    const r = await run(
      [{ name: "airbnb", status: "connected" }],
      { task: "Write a short haiku about mountain clouds.", availableToolSchemas: [BUILTIN, LOAD, DISCOVER, ...FILLER] },
      serverTools(12, "airbnb"),
      { iteration: 0, toolsUsed: new Set<string>(), llmCalls: 0, messages },
    );

    expect(callableOf(r).some((n) => n.startsWith("airbnb/"))).toBe(false);
    expect(universeOf(r).some((n) => n.startsWith("airbnb/"))).toBe(false);
    expect(r.toolSurface.reasons.get("airbnb/tool_0")).toContain("idle MCP server evicted by session LRU");
    expect(callableOf(r)).toContain("discover-tools");
    expect(r.promptSchemas.length).toBeLessThanOrEqual(12);
  });

  it("keeps a connected MCP server hydrated on Turn 0 when used within the last 3 turns", async () => {
    // Turn 1 used airbnb, Turn 2 used github, Turn 3 general -> both within last 3 turns.
    const messages = sessionTurnMessages(["airbnb", "github", null]);
    const r = await run(
      [
        { name: "airbnb", status: "connected" },
        { name: "github", status: "connected" },
      ],
      { task: "Write a short haiku about mountain clouds." },
      [...serverTools(2, "airbnb"), ...serverTools(2, "github")],
      { iteration: 0, toolsUsed: new Set<string>(), llmCalls: 0, messages },
    );

    expect(universeOf(r)).toContain("airbnb/tool_0");
    expect(universeOf(r)).toContain("github/tool_0");
  });

  it("keeps an idle connected MCP server on Turn 0 when the current task explicitly references it", async () => {
    const messages = sessionTurnMessages(["airbnb", null, null, null]);
    const r = await run(
      [{ name: "airbnb", status: "connected" }],
      { task: "Search airbnb for cabins in Asheville." },
      serverTools(3, "airbnb"),
      { iteration: 0, toolsUsed: new Set<string>(), llmCalls: 0, messages },
    );

    expect(universeOf(r)).toContain("airbnb/tool_0");
    expect(callableOf(r)).toContain("airbnb/tool_0");
  });
});
