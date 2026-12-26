import { describe, expect, it } from "bun:test";
import { Effect, Ref } from "effect";
import { ToolService, createToolsLayer, currentDiscoveredToolsStore } from "@reactive-agents/tools";
import {
  resolveExecutableToolCapabilities,
  taskRelevantToolNames,
} from "../../../../src/kernel/capabilities/act/tool-capabilities.js";
import type { ToolSchema } from "../../../../src/kernel/capabilities/attend/tool-formatting.js";
import { resolveHarnessConfig } from "../../../../src/harness-config.js";
import { RunEnvelope, buildRunEnvelope } from "../../../../src/kernel/envelope/run-envelope.js";

describe("resolveExecutableToolCapabilities", () => {
  it("registers ToolService-backed meta-tools before advertising them", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const snapshot = yield* resolveExecutableToolCapabilities({
          availableToolSchemas: [
            { name: "file-read", description: "Read a file", parameters: [] },
          ],
          metaTools: { recall: true, find: true },
        });
        const toolService = yield* ToolService;
        const registered = yield* toolService.listTools();
        return {
          snapshotNames: snapshot.availableToolSchemas.map((tool) => tool.name),
          registeredNames: registered.map((tool) => tool.name),
        };
      }).pipe(Effect.provide(createToolsLayer())),
    );

    expect(result.snapshotNames).toContain("recall");
    expect(result.snapshotNames).toContain("find");
    expect(result.registeredNames).toContain("recall");
    expect(result.registeredNames).toContain("find");
  });

  it("keeps inline meta-tools executable without ToolService", async () => {
    const snapshot = await Effect.runPromise(
      resolveExecutableToolCapabilities({
        availableToolSchemas: [
          { name: "file-read", description: "Read a file", parameters: [] },
        ],
        metaTools: { brief: true, pulse: true, recall: true, find: true },
      }),
    );

    const names = snapshot.availableToolSchemas.map((tool) => tool.name);
    expect(names).toContain("brief");
    expect(names).toContain("pulse");
    expect(names).not.toContain("recall");
    expect(names).not.toContain("find");
  });

  it("deduplicates tools by name", async () => {
    const snapshot = await Effect.runPromise(
      resolveExecutableToolCapabilities({
        availableToolSchemas: [
          { name: "brief", description: "existing", parameters: [] },
        ],
        metaTools: { brief: true },
      }),
    );

    expect(snapshot.availableToolSchemas.filter((tool) => tool.name === "brief")).toHaveLength(1);
    expect(snapshot.allToolSchemas.filter((tool) => tool.name === "brief")).toHaveLength(1);
  });
});

// Spike 2026-11-06: discover-tools ranked only the model's query, so a task
// needing two capabilities loaded one. The kernel's one relevance scorer now
// feeds the handler the task-relevant names (synthetic catalog below).
describe("discover-tools gets task-relevant names from the kernel scorer", () => {
  const CATALOG: readonly ToolSchema[] = [
    { name: "crypto-price", description: "Get current crypto prices for a coin symbol", parameters: [] },
    { name: "web-search", description: "Search the web for research on market trends", parameters: [] },
    { name: "calendar-events", description: "List calendar events", parameters: [] },
    { name: "recall", description: "Recall stored research results", parameters: [] },
  ];
  const TASK = "Get the BTC crypto price and search the web for research on market trends";

  const discover = (task: string | undefined) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* resolveExecutableToolCapabilities({
          availableToolSchemas: [],
          allToolSchemas: CATALOG,
          harness: resolveHarnessConfig({ toolDiscovery: true }),
          ...(task === undefined ? {} : { task }),
        });
        const toolService = yield* ToolService;
        const out = yield* toolService.execute({
          toolName: "discover-tools",
          arguments: { query: "crypto prices" },
          agentId: "test-agent",
          sessionId: "test-session",
        });
        const discovered = yield* Ref.get(yield* currentDiscoveredToolsStore);
        return { text: String(out.result), discovered };
      }).pipe(Effect.provide(createToolsLayer())),
    );

  it("a query naming one capability also loads the task's other needed tool", async () => {
    const { text, discovered } = await discover(TASK);
    expect(text).toContain("- web-search(");
    expect(discovered.has("crypto-price")).toBe(true);
    expect(discovered.has("web-search")).toBe(true);
    expect(discovered.has("calendar-events")).toBe(false);
  });

  it("no task: query-only answer, nothing extra discovered", async () => {
    const { text, discovered } = await discover(undefined);
    expect(text).not.toContain("web-search");
    expect(discovered.has("web-search")).toBe(false);
  });

  it("the accessor excludes META tools, keeps scorer order, and scores once", () => {
    const names = taskRelevantToolNames(TASK, CATALOG);
    const first = names();
    expect(first).toContain("crypto-price");
    expect(first).toContain("web-search");
    expect(first).not.toContain("recall");
    expect(names()).toBe(first);
    expect(taskRelevantToolNames("   ", CATALOG)()).toEqual([]);
  });
});

// Cortex run 01M8SV7GWQ4QESSHQEZNEFJ3TN: discover-tools grew the visible tools
// 3 -> 83 -> 84 (~254k tokens over 5 iterations), past the allocator's schema
// budget, and `{query:"recall"}` dumped the catalog because the kernel's meta
// tools were not in discover-tools' catalog. The kernel now passes the run's
// tool schema budget and includes the offered meta tools in the catalog.
describe("discover-tools kernel wiring: schema budget and meta-tool catalog", () => {
  // discover-tools' DEFAULT_DISCLOSURE_CAP (packages/tools; not re-exported).
  const DEFAULT_DISCLOSURE_CAP = 5;
  // 50 tools with heavy schemas (~250 estimated tokens each), all matching "fetch".
  const LONG = " Returns the record with every field, nested object and history entry the upstream service keeps.".repeat(8);
  const CATALOG: readonly ToolSchema[] = Array.from({ length: 50 }, (_, i) => ({
    name: `fetch-record-${i}`,
    description: `Fetch data record ${i} from the remote store.${LONG}`,
    parameters: [{ name: "id", type: "string", required: true, description: "Record id" }],
  }));

  const discover = (opts: {
    readonly args: Record<string, unknown>;
    readonly toolSchemaBudget?: number;
    readonly profileBudget?: number;
    readonly recall?: boolean;
  }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        if (opts.profileBudget !== undefined) {
          // The run's model facet rides the ambient RunEnvelope.
          return yield* Effect.provideService(
            discoverOnce(opts),
            RunEnvelope,
            buildRunEnvelope({ contextProfile: { toolSchemaBudget: opts.profileBudget } }),
          );
        }
        return yield* discoverOnce(opts);
      }).pipe(Effect.provide(createToolsLayer())),
    );

  const discoverOnce = (opts: {
    readonly args: Record<string, unknown>;
    readonly toolSchemaBudget?: number;
    readonly recall?: boolean;
  }) =>
      Effect.gen(function* () {
        yield* resolveExecutableToolCapabilities({
          availableToolSchemas: [],
          allToolSchemas: CATALOG,
          ...(opts.recall ? { metaTools: { recall: true } } : {}),
          harness: resolveHarnessConfig({
            toolDiscovery: true,
            ...(opts.toolSchemaBudget === undefined ? {} : { toolSchemaBudget: opts.toolSchemaBudget }),
          }),
        });
        const toolService = yield* ToolService;
        const out = yield* toolService.execute({
          toolName: "discover-tools",
          arguments: opts.args,
          agentId: "test-agent",
          sessionId: "test-session",
        });
        const discovered = yield* Ref.get(yield* currentDiscoveredToolsStore);
        return { text: String(out.result), discovered };
      });

  it("the context profile's toolSchemaBudget (on the RunEnvelope) bounds a call too", async () => {
    const { discovered } = await discover({ args: { query: "fetch" }, profileBudget: 500 });
    expect(discovered.size).toBeGreaterThanOrEqual(1);
    expect(discovered.size).toBeLessThan(DEFAULT_DISCLOSURE_CAP);
  });

  it("schemaBudget=500 caps one call below the count cap; the default budget does not", async () => {
    const tight = await discover({ args: { query: "fetch" }, toolSchemaBudget: 500 });
    const roomy = await discover({ args: { query: "fetch" } });
    expect(roomy.discovered.size).toBe(DEFAULT_DISCLOSURE_CAP);
    expect(tight.discovered.size).toBeGreaterThanOrEqual(1);
    expect(tight.discovered.size).toBeLessThan(DEFAULT_DISCLOSURE_CAP);
    // Fewer loaded, still listed: the rest are deferred by schema budget.
    expect(tight.text).toContain("deferred (not loaded)");
  });

  it("a query naming an offered meta tool ranks it, with no catalog dump", async () => {
    const { text, discovered } = await discover({ args: { query: "recall" }, recall: true });
    // Ranked from the catalog (not the tools-side harness-tool fallback, which
    // leads with "Harness tools matching" and loads nothing).
    expect(text.startsWith('Top 1 TOOLS matching "recall"')).toBe(true);
    expect(text).toContain("- recall(");
    expect(text).not.toContain("COMPLETE set");
    expect(text).not.toContain("fetch-record-");
    expect(discovered.has("recall")).toBe(true);
    expect([...discovered].some((n) => n.startsWith("fetch-record-"))).toBe(false);
  });

  it("forwards RunEnvelope rails.availableLazyServers to discover-tools", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        yield* resolveExecutableToolCapabilities({
          availableToolSchemas: [],
          allToolSchemas: CATALOG,
          harness: resolveHarnessConfig({ toolDiscovery: true }),
        });
        const toolService = yield* ToolService;
        const res = yield* toolService.execute({
          toolName: "discover-tools",
          arguments: { query: "notion" },
          agentId: "test-agent",
          sessionId: "test-session",
        });
        return String(res.result);
      }).pipe(
        Effect.provideService(
          RunEnvelope,
          buildRunEnvelope({
            availableLazyServers: () => [
              { name: "notion", toolCount: 77, loadToolParam: "server" },
            ],
          }),
        ),
        Effect.provide(createToolsLayer()),
      ),
    );
    expect(out).toContain(
      "Lazy MCP server 'notion' (77 tools) is available but NOT loaded yet. Call load_mcp_server({ server: 'notion' }) to load it so its tools become available.",
    );
  });

  it("discovers MCP tools registered dynamically in ToolService after capability resolution", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* resolveExecutableToolCapabilities({
          availableToolSchemas: [],
          allToolSchemas: [
            { name: "web-search", description: "Search the web", parameters: [] },
          ],
          harness: resolveHarnessConfig({ toolDiscovery: true }),
        });
        const toolService = yield* ToolService;

        // Before hydration: not found.
        const before = yield* toolService.execute({
          toolName: "discover-tools",
          arguments: { query: "create page" },
          agentId: "test-agent",
          sessionId: "test-session",
        });

        // Simulate mid-run MCP hydration registering a source:"mcp" tool.
        yield* toolService.register(
          {
            name: "notion/notion-create-pages",
            description: "Create one or more Notion pages.",
            parameters: [{ name: "pages", type: "array", description: "Pages to create", required: true }],
            riskLevel: "medium",
            timeoutMs: 10_000,
            requiresApproval: false,
            source: "mcp",
          },
          (args) => Effect.succeed({ created: true, args }),
        );

        const after = yield* toolService.execute({
          toolName: "discover-tools",
          arguments: { query: "create page" },
          agentId: "test-agent",
          sessionId: "test-session",
        });
        const discovered = yield* Ref.get(yield* currentDiscoveredToolsStore);
        const execOut = yield* toolService.execute({
          toolName: "notion/notion-create-pages",
          arguments: { pages: [{ title: "Crypto Report" }] },
          agentId: "test-agent",
          sessionId: "test-session",
        });
        return {
          before: String(before.result),
          after: String(after.result),
          discovered: [...discovered],
          execSuccess: execOut.success,
        };
      }).pipe(Effect.provide(createToolsLayer())),
    );

    expect(result.before).not.toContain("notion/notion-create-pages");
    expect(result.after).toContain("notion/notion-create-pages");
    expect(result.discovered).toContain("notion/notion-create-pages");
    expect(result.execSuccess).toBe(true);
  });

  it("wires alreadyVisible from the live visible surface and keeps miss output compact", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        yield* resolveExecutableToolCapabilities({
          availableToolSchemas: [
            { name: "web-search", description: "Search the web", parameters: [] },
          ],
          allToolSchemas: [
            { name: "web-search", description: "Search the web", parameters: [] },
            { name: "http-get", description: "Fetch an HTTP URL", parameters: [] },
          ],
          harness: resolveHarnessConfig({ toolDiscovery: true }),
        });
        const toolService = yield* ToolService;
        const indexRes = yield* toolService.execute({
          toolName: "discover-tools",
          arguments: {},
          agentId: "test-agent",
          sessionId: "test-session",
        });
        const missRes = yield* toolService.execute({
          toolName: "discover-tools",
          arguments: { query: "quantum flux capacitor" },
          agentId: "test-agent",
          sessionId: "test-session",
        });
        return { index: String(indexRes.result), miss: String(missRes.result) };
      }).pipe(Effect.provide(createToolsLayer())),
    );

    expect(out.index).toContain("- web-search: Search the web [already callable]");
    expect(out.index).toContain('1 tool(s) shown as "- name: purpose" are listed by name only, not loaded.');
    expect(out.miss).toContain("Already callable tools (1): web-search");
  });

  it("wires unlistedTools and getUnlistedToolCount for disabled built-ins outside the catalog", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        yield* resolveExecutableToolCapabilities({
          availableToolSchemas: [
            { name: "web-search", description: "Search the web", parameters: [] },
          ],
          allToolSchemas: [
            { name: "web-search", description: "Search the web", parameters: [] },
          ],
          harness: resolveHarnessConfig({ toolDiscovery: true }),
        });
        const toolService = yield* ToolService;
        // file-read is registered in createToolsLayer() as a built-in but not in allToolSchemas
        const res = yield* toolService.execute({
          toolName: "discover-tools",
          arguments: { query: "file read" },
          agentId: "test-agent",
          sessionId: "test-session",
        });
        return String(res.result);
      }).pipe(Effect.provide(createToolsLayer())),
    );

    expect(out).toContain("file-read is a built-in tool not enabled in this posture (cannot be called).");
  });
});