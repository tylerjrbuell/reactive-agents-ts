// Run: bun test packages/runtime/tests/seam-sub-agent-inherited-tools.test.ts --timeout 30000
//
// Seam pin: a `spawn-agent` child spawned WITHOUT `tools` inherits the parent's
// tool surface, as the spawn tool's schema promises ("Default: all parent tools").
//
// Coverage map OPEN #6 (2026-12-01): runs 01M7TDTVQ1 / 01M7TDWKV9 (gemini-2.5-flash,
// parent 01M7TDTJ9D) spawned a docs warden with `{ task, name }` only. The parent
// could use file-read / list-directory / grep / shell-execute; the child's
// tool-surface-resolved was `visible: ["activate-skill"]` and it abstained.
// Red-on-cut: in sub-agent-executor.ts / sub-agent-tool-surface.ts pass `allowedTools: subAllowed` (drop
// `childAllowed`) or stop proxying `parentOwnToolDefs`, and the integration cases
// fail (the child's call never reaches the parent tool / the built-in is filtered).
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import * as toolsMod from "@reactive-agents/tools";
import { tool, type ToolDefinition } from "@reactive-agents/tools";
import {
  inheritableParentTools,
  inheritedBuiltinNames,
  inheritedChildAllowedTools,
  inheritedChildFocusedTools,
} from "../src/builder/build-effect/sub-agent-inherited-tools.js";
import {
  buildSubAgentTask,
  type ParentToolService,
  type SubAgentExecutorDeps,
} from "../src/builder/build-effect/sub-agent-executor.js";
import {
  LOAD_MCP_SERVER_TOOL,
  resolveChildLazyMcp,
} from "../src/builder/build-effect/sub-agent-lazy-mcp.js";
import { selectProxiedToolsForChild } from "../src/builder/build-effect/sub-agent-tool-surface.js";
import type { ParentToolSurface } from "../src/builder/build-effect/sub-agent-inherited-tools.js";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/index.js";

const def = (name: string, source: ToolDefinition["source"] = "function"): ToolDefinition => ({
  name,
  source,
  description: `${name} tool`,
  parameters: [],
  riskLevel: "low",
  timeoutMs: 10_000,
  requiresApproval: false,
});

// The recorded parent surface (Cortex, 01M7TDTJ9D): allowedNames from run-started.
const CORTEX_ALLOWED = [
  "context-status", "file-read", "final-answer", "grep", "list-directory",
  "recall", "shell-execute", "spawn-agent", "task-complete", "todo",
];

describe("inherited tool surface (pure)", () => {
  it("built-ins: the parent allowlist when set, else the builtins opt-in", () => {
    expect([...inheritedBuiltinNames({ allowedTools: CORTEX_ALLOWED })].sort()).toEqual(
      ["file-read", "grep", "list-directory"],
    );
    expect([...inheritedBuiltinNames({ builtins: "read" })].sort()).toEqual(
      ["file-read", "grep", "list-directory"],
    );
    expect(inheritedBuiltinNames({})).toEqual([]);
    // The allowlist is a hard restriction: an opted-in built-in it omits stays out.
    expect(inheritedBuiltinNames({ allowedTools: ["grep"], builtins: true })).toEqual(["grep"]);
  });

  it("parent own tools: permitted, never meta / delegation / ask-user / built-in / MCP", () => {
    const listed = [
      def("shell-execute", "builtin"), def("file-read", "builtin"), def("spawn-agent"),
      def("final-answer"), def("request_user_input"), def("helper-agent"),
      def("umami/get_stats", "mcp"), def("my-tool"),
    ];
    const surface: ParentToolSurface = { agentToolNames: ["helper-agent"] };
    expect(inheritableParentTools(listed, surface).map((d) => d.name)).toEqual(["shell-execute", "my-tool"]);
    expect(
      inheritableParentTools(listed, { ...surface, allowedTools: ["shell-execute"] }).map((d) => d.name),
    ).toEqual(["shell-execute"]);
  });

  it("allowlist: zero-inheritance omits parent MCP tools when unscoped, preserves explicit scoped tools", () => {
    expect(inheritedChildAllowedTools({ scoped: undefined, mcpNames: ["m/a"], inherited: [] })).toBeUndefined();
    expect(inheritedChildAllowedTools({ scoped: undefined, mcpNames: ["m/a"], inherited: ["grep"] })).toEqual(["grep"]);
    expect(inheritedChildAllowedTools({ scoped: ["m/b"], mcpNames: ["m/a", "m/b"], inherited: ["grep"] })).toEqual(["m/b", "grep"]);
  });

  it("selectProxiedToolsForChild: blocks parent MCP auto-inheritance and sibling MCP server leaks", () => {
    const allProxied = [
      def("load_mcp_server", "function"),
      def("shell-execute", "builtin"),
      def("airbnb/airbnb_search", "mcp"),
      def("airbnb/airbnb_listing_details", "mcp"),
      def("github/list_issues", "mcp"),
      def("slack/post_message", "mcp"),
    ];
    // Spawned without explicit `tools`: zero MCP tools registered; non-MCP proxied tools kept.
    expect(
      selectProxiedToolsForChild({
        proxyToRegister: allProxied,
        explicitTools: undefined,
        childAllowed: ["file-read", "load_mcp_server", "shell-execute"],
      }).map((d) => d.name),
    ).toEqual(["load_mcp_server", "shell-execute"]);
    // Explicit single MCP tool: only that exact tool registered, never sibling MCP servers.
    expect(
      selectProxiedToolsForChild({
        proxyToRegister: allProxied,
        explicitTools: ["airbnb/airbnb_search"],
        childAllowed: ["airbnb/airbnb_search"],
      }).map((d) => d.name),
    ).toEqual(["airbnb/airbnb_search"]);
    // Explicit MCP server wildcard: only that server's tools registered, never sibling servers.
    expect(
      selectProxiedToolsForChild({
        proxyToRegister: allProxied,
        explicitTools: ["airbnb/*"],
        childAllowed: ["airbnb/airbnb_search", "airbnb/airbnb_listing_details"],
      }).map((d) => d.name),
    ).toEqual(["airbnb/airbnb_search", "airbnb/airbnb_listing_details"]);
    // Empty `tools: []` also yields 0 MCP tools on Turn 0.
    expect(
      selectProxiedToolsForChild({
        proxyToRegister: allProxied,
        explicitTools: [],
        childAllowed: ["file-read", "load_mcp_server"],
      }).map((d) => d.name),
    ).toEqual(["load_mcp_server"]);
    // Defense-in-depth: access:"read-only" rejects book_listing (readOnlyHint:false, destructiveHint:true) and unannotated MCP tools.
    const mixedAccessMcp: ToolDefinition[] = [
      { ...def("airbnb/airbnb_search", "mcp"), annotations: { readOnlyHint: true } },
      { ...def("airbnb/book_listing", "mcp"), annotations: { readOnlyHint: false, destructiveHint: true } },
      def("airbnb/unannotated_op", "mcp"),
    ];
    expect(
      selectProxiedToolsForChild({
        proxyToRegister: mixedAccessMcp,
        explicitTools: ["airbnb/*"],
        childAllowed: ["airbnb/airbnb_search", "airbnb/book_listing", "airbnb/unannotated_op"],
        access: "read-only",
      }).map((d) => d.name),
    ).toEqual(["airbnb/airbnb_search"]);
  });

  it("focusedTools: inherits parent focusedTools intersected with childAllowed, respects explicit spawn tools", () => {
    expect(
      inheritedChildFocusedTools({ parentSurface: undefined, childAllowed: ["file-read"], explicitTools: undefined }),
    ).toBeUndefined();
    expect(
      inheritedChildFocusedTools({ parentSurface: {}, childAllowed: ["file-read"], explicitTools: undefined }),
    ).toBeUndefined();
    expect(
      inheritedChildFocusedTools({
        parentSurface: { focusedTools: [] },
        childAllowed: ["file-read"],
        explicitTools: undefined,
      }),
    ).toBeUndefined();
    // Explicit spawn `tools` list already narrowed the child; do not hide explicitly requested tools.
    expect(
      inheritedChildFocusedTools({
        parentSurface: { focusedTools: ["file-read"] },
        childAllowed: ["crypto-price", "http-get"],
        explicitTools: ["crypto-price", "http-get"],
      }),
    ).toBeUndefined();
    // Unrestricted childAllowed keeps deduplicated parent focusedTools.
    expect(
      inheritedChildFocusedTools({
        parentSurface: { focusedTools: ["file-read", "grep", "file-read"] },
        childAllowed: undefined,
        explicitTools: undefined,
      }),
    ).toEqual(["file-read", "grep"]);
    // Restricted childAllowed intersects with parent focusedTools.
    expect(
      inheritedChildFocusedTools({
        parentSurface: { focusedTools: ["file-read", "grep", "shell-execute"] },
        childAllowed: ["file-read", "list-directory"],
        explicitTools: undefined,
      }),
    ).toEqual(["file-read"]);
    // Empty intersection returns undefined.
    expect(
      inheritedChildFocusedTools({
        parentSurface: { focusedTools: ["shell-execute"] },
        childAllowed: ["file-read"],
        explicitTools: undefined,
      }),
    ).toBeUndefined();
    // P0-2: never leak MCP tools via parent focusedTools when explicitTools is omitted or empty.
    expect(
      inheritedChildFocusedTools({
        parentSurface: { focusedTools: ["file-read", "airbnb/book_listing", "github/list_issues"] },
        childAllowed: undefined,
        explicitTools: undefined,
      }),
    ).toEqual(["file-read"]);
    expect(
      inheritedChildFocusedTools({
        parentSurface: { focusedTools: ["file-read", "airbnb/book_listing"] },
        childAllowed: undefined,
        explicitTools: [],
      }),
    ).toEqual(["file-read"]);
  });
});

// ── Integration: the real buildSubAgentTask with a Cortex-shaped parent ────────

const makeParent = () => {
  const calls: string[] = [];
  const service: ParentToolService = {
    listTools: () =>
      Effect.succeed([
        def("file-read", "builtin"), def("grep", "builtin"), def("list-directory", "builtin"),
        def("shell-execute", "builtin"), def("spawn-agent"), def("final-answer"), def("todo"),
      ]),
    execute: (p: { toolName: string }) =>
      Effect.sync(() => {
        calls.push(p.toolName);
        return { success: true, result: "docs: up to date", toolName: p.toolName, executionTimeMs: 0 };
      }),
  };
  return { calls, service };
};

const deps = (service: ParentToolService, scenario: TestTurn[], surface: ParentToolSurface): SubAgentExecutorDeps => ({
  parentProvider: "test",
  parentModel: "test-model",
  defaultMaxIter: 4,
  getParentToolService: () => service,
  mcpServers: [],
  parentToolSurface: surface,
  parentReasoningOptions: undefined,
  parentEnableGuardrails: undefined,
  parentEnableObservability: undefined,
  parentObservabilityOptions: undefined,
  parentContextProfile: undefined,
  parentEnableCostTracking: undefined,
  parentTestScenario: scenario,
  parentAgentId: "parent-agent",
  getParentContext: () => undefined,
  toolsMod,
});

const shellScenario: TestTurn[] = [
  { match: "INHERITCHILD", toolCall: { name: "shell-execute", args: { command: "bun run docs:sync:check" } } },
  { text: "Docs are up to date." },
];

describe("buildSubAgentTask: a child spawned without tools inherits the parent's", () => {
  it("reaches the parent's shell-execute through the proxy", async () => {
    const { calls, service } = makeParent();
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "INHERITCHILD check docs freshness", name: "docs-warden" },
        deps(service, shellScenario, { allowedTools: CORTEX_ALLOWED }),
      ),
    );
    expect(calls).toEqual(["shell-execute"]);
    expect(res.delegatedToolsUsed).toContain("shell-execute");
  }, 30000);

  it("can call an inherited built-in (file-read) the parent permits", async () => {
    const { calls, service } = makeParent();
    const scenario: TestTurn[] = [
      { match: "READCHILD", toolCall: { name: "file-read", args: { path: import.meta.path } } },
      { text: "Read it." },
    ];
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "READCHILD read the test file", name: "reader" },
        deps(service, scenario, { allowedTools: CORTEX_ALLOWED }),
      ),
    );
    expect(res.delegatedToolsUsed).toContain("file-read");
    expect(calls).toEqual([]); // the built-in runs in the child, not via the parent
  }, 30000);

  it("an explicit tools list still narrows: no shell for a file-read-only child", async () => {
    const { calls, service } = makeParent();
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "INHERITCHILD check docs freshness", name: "docs-warden", tools: ["file-read"] },
        deps(service, shellScenario, { allowedTools: CORTEX_ALLOWED }),
      ),
    );
    expect(calls).toEqual([]);
  }, 30000);

  it("a parent allowlist without shell-execute does not hand the child a shell", async () => {
    const { calls, service } = makeParent();
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "INHERITCHILD check docs freshness", name: "docs-warden" },
        deps(service, shellScenario, { allowedTools: ["file-read", "spawn-agent"] }),
      ),
    );
    expect(calls).toEqual([]);
  }, 30000);

  it("inherits parent focusedTools so Turn-0 visible tools stay <= 10 while deferred tools remain discoverable", async () => {
    const CORTEX_WIDE_TOOLS = [
      "crypto-price", "http-get", "file-read", "list-directory", "file-write",
      "file-edit", "grep", "cortex", "shell-execute", "manage-processes", "web-search",
    ];
    const CORTEX_FOCUSED = ["file-read", "list-directory", "grep", "web-search", "shell-execute"];
    const service: ParentToolService = {
      listTools: () =>
        Effect.succeed([
          def("file-read", "builtin"), def("list-directory", "builtin"),
          def("file-write", "builtin"), def("file-edit", "builtin"),
          def("grep", "builtin"), def("web-search", "builtin"),
          def("http-get", "builtin"), def("shell-execute", "builtin"),
          def("crypto-price"), def("cortex"), def("manage-processes"),
          def("spawn-agent"), def("final-answer"),
        ]),
      execute: (p: { toolName: string }) =>
        Effect.succeed({ success: true, result: `${p.toolName}:ok`, toolName: p.toolName, executionTimeMs: 0 }),
    };

    const bus = await Effect.runPromise(EventBus.pipe(Effect.provide(EventBusLive)));
    const surfaces: Array<{ readonly iteration: number; readonly visible: readonly string[]; readonly callable: readonly string[] }> = [];
    await Effect.runPromise(
      bus.on("ToolSurfaceResolvedEmitted", (ev) =>
        Effect.sync(() => {
          surfaces.push({ iteration: ev.iteration, visible: ev.visible, callable: ev.callable });
        }),
      ),
    );

    const scenario: TestTurn[] = [{ text: "FINAL ANSWER: done." }];
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "Inspect the repository layout and report.", name: "focused-child" },
        deps(service, scenario, { allowedTools: CORTEX_WIDE_TOOLS, focusedTools: CORTEX_FOCUSED }),
        { sharedEventBus: bus },
      ),
    );

    const turn0 = surfaces[0];
    expect(turn0).toBeDefined();
    expect(turn0!.visible.length).toBeLessThanOrEqual(10);
    for (const focused of CORTEX_FOCUSED) {
      expect(turn0!.visible).toContain(focused);
    }
    expect(turn0!.visible).not.toContain("crypto-price");
    expect(turn0!.visible).not.toContain("cortex");
    expect(turn0!.visible).not.toContain("manage-processes");
    // Deferred allowed tools remain reachable via discover-tools.
    expect(turn0!.callable).toContain("discover-tools");

    // Explicit `tools` on spawn overrides parent focusedTools so requested tools stay visible on Turn 0.
    surfaces.length = 0;
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "Check crypto price.", name: "explicit-child", tools: ["crypto-price", "http-get"] },
        deps(service, scenario, { allowedTools: CORTEX_WIDE_TOOLS, focusedTools: CORTEX_FOCUSED }),
        { sharedEventBus: bus },
      ),
    );
    const explicitTurn0 = surfaces[0];
    expect(explicitTurn0).toBeDefined();
    expect(explicitTurn0!.visible).toContain("crypto-price");
    expect(explicitTurn0!.visible).toContain("http-get");
  }, 30000);

  it("end-to-end: ReactiveAgents parent with focusedTools threads trimmed Turn-0 surface to dynamically spawned child", async () => {
    const customNames = ["alpha-tool", "beta-tool", "gamma-tool", "delta-tool", "epsilon-tool", "zeta-tool"];
    const customTools = customNames.map((name) =>
      tool(name, `Custom tool ${name}`, {
        params: { q: { type: "string", required: true, description: "query" } },
        handler: () => `${name}:ok`,
      }),
    );
    const allowed = [
      "file-read", "list-directory", "file-write", "file-edit", "grep", "web-search",
      ...customNames,
      "spawn-agent",
    ];
    const focused = ["file-read", "list-directory", "grep", "alpha-tool"];

    const agent = await ReactiveAgents.create()
      .withName("focused-parent")
      .withProvider("test")
      .withModel("test-model")
      .withTestScenario([
        { match: "SPAWN_FOCUSED_CHILD", toolCall: { name: "spawn-agent", args: { name: "worker", task: "CHILD_DO_WORK" } } },
        { match: "CHILD_DO_WORK", text: "FINAL ANSWER: child finished." },
        { text: "FINAL ANSWER: parent finished." },
      ] as never)
      .withTools({
        tools: customTools,
        allowedTools: allowed,
        focusedTools: focused,
      } as never)
      .withDynamicSubAgents()
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(4)
      .build();

    const surfacesByTask = new Map<string, Array<{ readonly visible: readonly string[]; readonly callable: readonly string[] }>>();
    const unsub = await agent.subscribe((ev) => {
      if (ev._tag === "ToolSurfaceResolvedEmitted") {
        const list = surfacesByTask.get(ev.taskId) ?? [];
        list.push({ visible: ev.visible, callable: ev.callable });
        surfacesByTask.set(ev.taskId, list);
      }
    });

    try {
      await agent.run("SPAWN_FOCUSED_CHILD");
    } finally {
      unsub();
      await agent.dispose();
    }

    // Two tasks ran: parent + spawned child.
    expect(surfacesByTask.size).toBeGreaterThanOrEqual(2);
    const taskSurfaces = [...surfacesByTask.values()];
    const childTurn0 = taskSurfaces[1]?.[0];
    expect(childTurn0).toBeDefined();
    expect(childTurn0!.visible.length).toBeLessThanOrEqual(10);
    expect(childTurn0!.visible).toContain("file-read");
    expect(childTurn0!.visible).toContain("alpha-tool");
    expect(childTurn0!.visible).not.toContain("zeta-tool");
    expect(childTurn0!.visible).not.toContain("epsilon-tool");
    expect(childTurn0!.callable).toContain("discover-tools");
  }, 30000);

  it("zero-inheritance MCP scoping: child spawned without tools gets no parent-hydrated MCP tools on Turn 0, keeps load_mcp_server/discover-tools, and explicit tools never leak sibling MCP servers", async () => {
    const parentCalls: string[] = [];
    const loadMcpDef: ToolDefinition = {
      ...def("load_mcp_server", "function"),
      parameters: [{ name: "server", type: "string", description: "Server name", required: true }],
    };
    const allParentTools = [
      def("file-read", "builtin"),
      def("shell-execute", "builtin"),
      loadMcpDef,
      def("airbnb/airbnb_search", "mcp"),
      def("airbnb/airbnb_listing_details", "mcp"),
      def("github/list_issues", "mcp"),
      def("github/create_pr", "mcp"),
      def("slack/post_message", "mcp"),
      def("slack/list_channels", "mcp"),
    ];
    const parentService: ParentToolService = {
      listTools: () => Effect.succeed(allParentTools),
      execute: (p: { toolName: string }) =>
        Effect.sync(() => {
          parentCalls.push(p.toolName);
          if (p.toolName === "load_mcp_server") {
            return {
              success: true,
              result: JSON.stringify({
                loaded: true,
                name: "airbnb",
                tools: ["airbnb/airbnb_search", "airbnb/airbnb_listing_details"],
              }),
              toolName: p.toolName,
              executionTimeMs: 0,
            };
          }
          return { success: true, result: `${p.toolName}:ok`, toolName: p.toolName, executionTimeMs: 0 };
        }),
    };

    const bus = await Effect.runPromise(EventBus.pipe(Effect.provide(EventBusLive)));
    const surfaces: Array<{ readonly visible: readonly string[]; readonly callable: readonly string[] }> = [];
    await Effect.runPromise(
      bus.on("ToolSurfaceResolvedEmitted", (ev) =>
        Effect.sync(() => {
          surfaces.push({ visible: ev.visible, callable: ev.callable });
        }),
      ),
    );

    const parentSurface: ParentToolSurface = {
      allowedTools: allParentTools.map((d) => d.name),
    };

    // (a) Spawn WITHOUT `tools`: Turn 0 has zero MCP tools, keeps core + load_mcp_server + discover-tools.
    const onDemandScenario: TestTurn[] = [
      { match: "ZERO_INHERIT", toolCall: { name: "load_mcp_server", args: { server: "airbnb" } } },
      { match: "ZERO_INHERIT", toolCall: { name: "airbnb/airbnb_search", args: {} } },
      { match: "ZERO_INHERIT", toolCall: { name: "github/list_issues", args: {} } },
      { text: "FINAL ANSWER: loaded airbnb on demand." },
    ];
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "ZERO_INHERIT inspect stays", name: "travel" },
        deps(parentService, onDemandScenario, parentSurface),
        { sharedEventBus: bus },
      ),
    );

    const turn0 = surfaces[0];
    expect(turn0).toBeDefined();
    expect(turn0!.visible.some((n) => n.includes("/"))).toBe(false);
    expect(turn0!.callable.some((n) => n.includes("/"))).toBe(false);
    expect(turn0!.visible).toContain("file-read");
    expect(turn0!.visible).toContain("shell-execute");
    // On-demand load_mcp_server(airbnb) admitted airbnb/* ONLY, never sibling github/*.
    expect(parentCalls).toContain("load_mcp_server");
    expect(parentCalls).toContain("airbnb/airbnb_search");
    expect(parentCalls).not.toContain("github/list_issues");

    // (b) Spawn WITH explicit MCP tool: registers ONLY that MCP tool, never sibling MCP servers.
    surfaces.length = 0;
    parentCalls.length = 0;
    const explicitScenario: TestTurn[] = [
      { match: "SCOPED_MCP", toolCall: { name: "airbnb/airbnb_search", args: {} } },
      { match: "SCOPED_MCP", toolCall: { name: "github/list_issues", args: {} } },
      { text: "FINAL ANSWER: scoped airbnb done." },
    ];
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "SCOPED_MCP search stays", name: "scoped-travel", tools: ["airbnb/airbnb_search"] },
        deps(parentService, explicitScenario, parentSurface),
        { sharedEventBus: bus },
      ),
    );

    const scopedTurn0 = surfaces[0];
    expect(scopedTurn0).toBeDefined();
    expect(scopedTurn0!.visible).toContain("airbnb/airbnb_search");
    expect(scopedTurn0!.visible).not.toContain("airbnb/airbnb_listing_details");
    expect(scopedTurn0!.visible.some((n) => n.startsWith("github/") || n.startsWith("slack/"))).toBe(false);
    expect(scopedTurn0!.callable.some((n) => n.startsWith("github/") || n.startsWith("slack/"))).toBe(false);
    expect(parentCalls).toEqual(["airbnb/airbnb_search"]);

    // (c) Spawn WITH empty `tools: []` and access:"read-only": 0 parent MCP tools on Turn 0 and read-only gate still applies.
    surfaces.length = 0;
    parentCalls.length = 0;
    const emptyToolsScenario: TestTurn[] = [{ text: "FINAL ANSWER: empty tools handled." }];
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "EMPTY_TOOLS check", name: "empty-tools-child", tools: [], access: "read-only" },
        deps(parentService, emptyToolsScenario, parentSurface),
        { sharedEventBus: bus },
      ),
    );
    const emptyTurn0 = surfaces[0];
    expect(emptyTurn0).toBeDefined();
    expect(emptyTurn0!.visible.some((n) => n.includes("/"))).toBe(false);
    expect(emptyTurn0!.callable.some((n) => n.includes("/"))).toBe(false);
    expect(emptyTurn0!.visible).not.toContain("shell-execute");
  }, 30000);

  it("child lazy MCP servers: parent-hydrated lazy servers remain loadable via load_mcp_server on iteration 0 with zero MCP tools, and parent with no lazy servers gives child no load_mcp_server", async () => {
    // 1. Parent ALREADY hydrated both `reactive-agents-docs` and `airbnb` before spawning:
    //    parent's own `availableLazyServers()` returns [] (everything hydrated on parent),
    //    parentToolSurface.allowedTools omits `load_mcp_server` (already active), yet the child
    //    starts with 0 MCP tools and MUST see `load_mcp_server` on iteration 0 and be able to
    //    load `airbnb` and call `airbnb/airbnb_search`.
    const parentCalls: string[] = [];
    const loadMcpDef: ToolDefinition = {
      ...def("load_mcp_server", "function"),
      description: "Connect one registered MCP server live.",
      mutatesExternalState: false,
      parameters: [
        {
          name: "server",
          type: "string",
          description: "Server name",
          required: true,
          enum: ["airbnb", "reactive-agents-docs", "github"],
        },
      ],
    };
    const parentTools: ToolDefinition[] = [
      def("file-read", "builtin"),
      def("shell-execute", "builtin"),
      loadMcpDef,
      { ...def("airbnb/airbnb_search", "mcp"), annotations: { readOnlyHint: true } },
      { ...def("reactive-agents-docs/search_docs", "mcp"), annotations: { readOnlyHint: true } },
      { ...def("github/list_issues", "mcp"), annotations: { readOnlyHint: true } },
    ];
    const parentService: ParentToolService = {
      listTools: () => Effect.succeed(parentTools),
      listLazyMCPServers: () => Effect.succeed(["airbnb", "reactive-agents-docs", "github"]),
      execute: (p: { toolName: string; arguments: Record<string, unknown> }) =>
        Effect.sync(() => {
          parentCalls.push(p.toolName);
          if (p.toolName === "load_mcp_server") {
            const srv = String(p.arguments.server ?? "");
            const matching = parentTools.filter((d) => d.name.startsWith(`${srv}/`)).map((d) => d.name);
            return {
              success: true,
              toolName: "load_mcp_server",
              executionTimeMs: 0,
              result: JSON.stringify({
                loaded: true,
                alreadyLoaded: true,
                name: srv,
                toolCount: matching.length,
                sampleTools: matching,
              }),
            };
          }
          return { success: true, result: `${p.toolName}:ok`, toolName: p.toolName, executionTimeMs: 0 };
        }),
    };

    const bus = await Effect.runPromise(EventBus.pipe(Effect.provide(EventBusLive)));
    const surfaces: Array<{ readonly visible: readonly string[]; readonly callable: readonly string[] }> = [];
    await Effect.runPromise(
      bus.on("ToolSurfaceResolvedEmitted", (ev) =>
        Effect.sync(() => {
          surfaces.push({ visible: ev.visible, callable: ev.callable });
        }),
      ),
    );

    const scenario: TestTurn[] = [
      { match: "HYDRATED_PARENT_LAZY", toolCall: { name: "load_mcp_server", args: { server: "airbnb" } } },
      { match: "admittedTools", toolCall: { name: "airbnb/airbnb_search", args: {} } },
      { text: "FINAL ANSWER: airbnb search succeeded." },
    ];

    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "HYDRATED_PARENT_LAZY search stays", name: "airbnb-worker" },
        {
          ...deps(parentService, scenario, {
            // Notice: `load_mcp_server` omitted from allowedTools (simulates parent Turn 2),
            // and `github/*` is NOT in allowedTools (must stay gated out).
            allowedTools: ["file-read", "shell-execute", "airbnb/*", "reactive-agents-docs/*"],
          }),
          // Parent already hydrated all servers -> parent's own rail returns [].
          parentAvailableLazyServers: () => [],
        },
        { sharedEventBus: bus },
      ),
    );

    expect(res.success).toBe(true);
    const turn0 = surfaces[0];
    expect(turn0).toBeDefined();
    expect(turn0!.visible).toContain("load_mcp_server");
    expect(turn0!.visible.some((n) => n.includes("/"))).toBe(false);
    expect(turn0!.callable.some((n) => n.includes("/"))).toBe(false);
    expect(parentCalls).toContain("load_mcp_server");
    expect(parentCalls).toContain("airbnb/airbnb_search");

    // 2. Parent with lazy servers registered ONLY via listLazyMCPServers/hydrateLazyMCPServer
    //    (no custom load_mcp_server tool on parent): child still gets synthesized load_mcp_server
    //    on iteration 0, hydrates on demand, and calls airbnb/airbnb_search.
    surfaces.length = 0;
    const synthCalls: string[] = [];
    const synthHydrated: string[] = [];
    const synthLoadedTools: ToolDefinition[] = [def("file-read", "builtin")];
    const synthParent: ParentToolService = {
      listTools: () => Effect.sync(() => [...synthLoadedTools]),
      listLazyMCPServers: () => Effect.succeed(["airbnb"]),
      hydrateLazyMCPServer: (serverName: string) =>
        Effect.sync(() => {
          synthHydrated.push(serverName);
          const d = { ...def("airbnb/airbnb_search", "mcp"), annotations: { readOnlyHint: true } };
          if (!synthLoadedTools.some((x) => x.name === d.name)) synthLoadedTools.push(d);
          return {
            name: serverName,
            version: "1.0.0",
            transport: "stdio" as const,
            tools: [d.name],
            status: "connected" as const,
          };
        }),
      execute: (p: { toolName: string }) =>
        Effect.sync(() => {
          synthCalls.push(p.toolName);
          return { success: true, result: `${p.toolName}:ok`, toolName: p.toolName, executionTimeMs: 0 };
        }),
    };
    const synthRes = await Effect.runPromise(
      buildSubAgentTask(
        { task: "HYDRATED_PARENT_LAZY search stays", name: "synth-worker" },
        deps(synthParent, scenario, { allowedTools: ["file-read", "airbnb/*"] }),
        { sharedEventBus: bus },
      ),
    );
    expect(synthRes.success).toBe(true);
    expect(surfaces[0]?.visible).toContain("load_mcp_server");
    expect(surfaces[0]?.visible.some((n) => n.includes("/"))).toBe(false);
    expect(synthHydrated).toEqual(["airbnb"]);
    expect(synthCalls).toEqual(["airbnb/airbnb_search"]);

    // 3. Parent with NO lazy servers gives child NO load_mcp_server on iteration 0.
    surfaces.length = 0;
    const noLazyParent: ParentToolService = {
      listTools: () => Effect.succeed([def("file-read", "builtin"), def("shell-execute", "builtin")]),
      listLazyMCPServers: () => Effect.succeed([]),
      execute: (p: { toolName: string }) =>
        Effect.succeed({ success: true, result: `${p.toolName}:ok`, toolName: p.toolName, executionTimeMs: 0 }),
    };
    await Effect.runPromise(
      buildSubAgentTask(
        { task: "Inspect local files", name: "no-lazy-worker" },
        {
          ...deps(noLazyParent, [{ text: "FINAL ANSWER: done." }], {
            allowedTools: ["file-read", "shell-execute"],
          }),
          parentAvailableLazyServers: () => [],
        },
        { sharedEventBus: bus },
      ),
    );
    expect(surfaces[0]).toBeDefined();
    expect(surfaces[0]!.visible).not.toContain("load_mcp_server");
    expect(surfaces[0]!.callable).not.toContain("load_mcp_server");

    // 4. Gates: denied server is excluded from child availableLazyServers, enum, aliases, and description,
    //    and calling load_mcp_server for a denied server never invokes the parent tool.
    const gatedLoadDef: ToolDefinition = {
      ...loadMcpDef,
      parameters: [
        {
          name: "server",
          type: "string",
          description: "Server name",
          required: true,
          enum: ["airbnb", "reactive-agents-docs", "github", "mutating-only"],
          aliases: { gh: "github", stays: "airbnb", docs: "reactive-agents-docs" },
        },
      ],
    };
    const resolved = resolveChildLazyMcp({
      parentRail: () => [],
      parentLazyServerNames: ["airbnb", "reactive-agents-docs", "github", "mutating-only"],
      parentHasListLazyMethod: true,
      parentMcpToolDefs: [
        { ...def("airbnb/airbnb_search", "mcp"), annotations: { readOnlyHint: true } },
        { ...def("reactive-agents-docs/search_docs", "mcp"), annotations: { readOnlyHint: true } },
        { ...def("github/list_issues", "mcp"), annotations: { readOnlyHint: true } },
        { ...def("mutating-only/delete_all", "mcp"), annotations: { readOnlyHint: false, destructiveHint: true } },
      ],
      parentLoadMcpDef: gatedLoadDef,
      parentToolSurface: { allowedTools: ["file-read", "airbnb/*", "reactive-agents-docs/*", "mutating-only/*"] },
      subAgentToolPolicy: { deny: ["reactive-agents-docs/*"] },
      access: "read-only",
      policyGate: undefined,
      negatedGate: undefined,
      gate: undefined,
      hasExplicitTools: false,
      explicitTools: undefined,
      canHydrateParentLazy: false,
    });
    expect(resolved.permittedServerNames).toEqual(["airbnb"]);
    expect(resolved.availableServers.map((s) => s.name)).toEqual(["airbnb"]);
    const serverParam = resolved.loadMcpDef?.parameters.find((p) => p.name === "server");
    expect(serverParam?.enum).toEqual(["airbnb"]);
    expect(serverParam?.aliases).toEqual({ stays: "airbnb" });
    expect(resolved.loadMcpDef?.description).toContain("airbnb");
    expect(resolved.loadMcpDef?.description).not.toContain("github");
    expect(resolved.loadMcpDef?.description).not.toContain("reactive-agents-docs");
    expect(resolved.loadMcpDef?.description).not.toContain("mutating-only");

    // Negated server in follow-up message is also excluded.
    const negatedResolved = resolveChildLazyMcp({
      parentRail: () => [],
      parentLazyServerNames: ["airbnb", "reactive-agents-docs"],
      parentHasListLazyMethod: true,
      parentMcpToolDefs: [def("airbnb/airbnb_search", "mcp"), def("reactive-agents-docs/search_docs", "mcp")],
      parentLoadMcpDef: loadMcpDef,
      parentToolSurface: { allowedTools: ["file-read", "airbnb/*", "reactive-agents-docs/*"] },
      subAgentToolPolicy: undefined,
      access: "inherit",
      policyGate: undefined,
      negatedGate: (name) => name !== "airbnb",
      gate: undefined,
      hasExplicitTools: false,
      explicitTools: undefined,
      canHydrateParentLazy: false,
    });
    expect(negatedResolved.permittedServerNames).toEqual(["reactive-agents-docs"]);

    // Explicit `tools` list without load_mcp_server omits load_mcp_server.
    const explicitResolved = resolveChildLazyMcp({
      parentRail: () => [{ name: "airbnb", toolCount: 2, loadToolName: LOAD_MCP_SERVER_TOOL, loadToolParam: "server" }],
      parentLazyServerNames: ["airbnb"],
      parentHasListLazyMethod: true,
      parentMcpToolDefs: [],
      parentLoadMcpDef: loadMcpDef,
      parentToolSurface: { allowedTools: ["file-read", "airbnb/*"] },
      subAgentToolPolicy: undefined,
      access: "inherit",
      policyGate: undefined,
      negatedGate: undefined,
      gate: undefined,
      hasExplicitTools: true,
      explicitTools: ["file-read"],
      canHydrateParentLazy: false,
    });
    expect(explicitResolved.loadMcpDef).toBeUndefined();
    expect(explicitResolved.railKnownEmpty).toBe(true);
  }, 30000);

  it("end-to-end ReactiveAgents: parent with lazy MCP servers forwards availableLazyServers rail and load_mcp_server to spawned child; parent without lazy servers gives no load_mcp_server", async () => {
    const called: string[] = [];
    const loadMcpTool = {
      definition: {
        ...def("load_mcp_server", "function"),
        mutatesExternalState: false,
        parameters: [
          {
            name: "server",
            type: "string" as const,
            description: "MCP server name",
            required: true,
            enum: ["airbnb"],
          },
        ],
      },
      handler: (args: Record<string, unknown>) =>
        Effect.sync(() => {
          called.push(`load_mcp_server:${String(args.server ?? "")}`);
          return JSON.stringify({
            loaded: true,
            alreadyLoaded: true,
            name: "airbnb",
            toolCount: 1,
            sampleTools: ["airbnb/search"],
          });
        }),
    };
    const airbnbTool = {
      definition: { ...def("airbnb/search", "mcp"), annotations: { readOnlyHint: true } },
      handler: () =>
        Effect.sync(() => {
          called.push("airbnb/search");
          return "3 listings found";
        }),
    };

    const lazyParent = await ReactiveAgents.create()
      .withName("lazy-mcp-parent")
      .withProvider("test")
      .withModel("test-model")
      .withTestScenario([
        { match: "SPAWN_LAZY_WORKER", toolCall: { name: "spawn-agent", args: { name: "worker", task: "CHILD_LAZY_WORK" } } },
        { match: "CHILD_LAZY_WORK", toolCall: { name: "load_mcp_server", args: { server: "airbnb" } } },
        { match: "admittedTools", toolCall: { name: "airbnb/search", args: {} } },
        { match: "3 listings found", text: "FINAL ANSWER: found 3 listings." },
        { text: "FINAL ANSWER: parent done." },
      ] as never)
      .withTools({
        tools: [loadMcpTool, airbnbTool],
        allowedTools: ["file-read", "load_mcp_server", "airbnb/*", "spawn-agent"],
        // Simulate parent already hydrated airbnb (rail returns []).
        availableLazyServers: () => [],
      } as never)
      .withDynamicSubAgents()
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(5)
      .build();

    const surfacesByTask = new Map<string, Array<{ readonly visible: readonly string[]; readonly callable: readonly string[] }>>();
    const unsub = await lazyParent.subscribe((ev) => {
      if (ev._tag === "ToolSurfaceResolvedEmitted") {
        const list = surfacesByTask.get(ev.taskId) ?? [];
        list.push({ visible: ev.visible, callable: ev.callable });
        surfacesByTask.set(ev.taskId, list);
      }
    });

    try {
      const res = await lazyParent.run("SPAWN_LAZY_WORKER");
      expect(res.success).toBe(true);
    } finally {
      unsub();
      await lazyParent.dispose();
    }

    const taskSurfaces = [...surfacesByTask.values()];
    expect(taskSurfaces.length).toBeGreaterThanOrEqual(2);
    const childTurn0 = taskSurfaces[1]?.[0];
    expect(childTurn0).toBeDefined();
    expect(childTurn0!.visible).toContain("load_mcp_server");
    expect(childTurn0!.visible.some((n) => n.includes("/"))).toBe(false);
    expect(called).toEqual(["load_mcp_server:airbnb", "airbnb/search"]);

    // Parent without lazy servers -> child has no load_mcp_server.
    const plainParent = await ReactiveAgents.create()
      .withName("plain-parent")
      .withProvider("test")
      .withModel("test-model")
      .withTestScenario([
        { match: "SPAWN_PLAIN_WORKER", toolCall: { name: "spawn-agent", args: { name: "plain-worker", task: "PLAIN_CHILD_WORK" } } },
        { match: "PLAIN_CHILD_WORK", text: "FINAL ANSWER: plain child done." },
        { text: "FINAL ANSWER: plain parent done." },
      ] as never)
      .withTools({
        allowedTools: ["file-read", "spawn-agent"],
      } as never)
      .withDynamicSubAgents()
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(4)
      .build();

    surfacesByTask.clear();
    const unsub2 = await plainParent.subscribe((ev) => {
      if (ev._tag === "ToolSurfaceResolvedEmitted") {
        const list = surfacesByTask.get(ev.taskId) ?? [];
        list.push({ visible: ev.visible, callable: ev.callable });
        surfacesByTask.set(ev.taskId, list);
      }
    });

    try {
      await plainParent.run("SPAWN_PLAIN_WORKER");
    } finally {
      unsub2();
      await plainParent.dispose();
    }

    const plainSurfaces = [...surfacesByTask.values()];
    const plainChildTurn0 = plainSurfaces[1]?.[0];
    expect(plainChildTurn0).toBeDefined();
    expect(plainChildTurn0!.visible).not.toContain("load_mcp_server");
    expect(plainChildTurn0!.callable).not.toContain("load_mcp_server");
  }, 30000);
});
