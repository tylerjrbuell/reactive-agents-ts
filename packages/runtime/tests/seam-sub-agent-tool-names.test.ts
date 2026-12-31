// Run: bun test packages/runtime/tests/seam-sub-agent-tool-names.test.ts --timeout 30000
//
// Seam pin: the tool names a parent hands a sub-agent are resolved against the
// child's real tools before they become its allowedTools / requiredTools.
//
// Census 2026-11-10: all 19 wrong-name failures were depth-1 children. The
// parent passed `umami_get_website_stats`; the child allowlist kept it verbatim,
// matched nothing, and the child ran with an empty toolbox (trace
// 01M6KBVJTC6JEPNWDNZKGMBA74). Red-on-cut: pass `t.tools` straight to
// `computeEffectiveTools` in sub-agent-tool-surface.ts and the integration cases fail
// (the proxied MCP tool is filtered out of the child, and an all-unknown spawn
// starts a doomed child instead of refusing).
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import * as toolsMod from "@reactive-agents/tools";
import {
  resolveSubAgentToolNames,
  subAgentToolUniverse,
  unresolvedSubAgentToolsResult,
  withSubAgentToolNote,
} from "../src/builder/build-effect/sub-agent-tool-names.js";
import {
  buildSubAgentTask,
  type ParentToolService,
  type SubAgentExecutorDeps,
} from "../src/builder/build-effect/sub-agent-executor.js";
import { createLocalAgentToolRegistration } from "../src/builder/build-effect/local-agent-tools.js";
import type { TestTurn } from "@reactive-agents/llm-provider";

describe("resolveSubAgentToolNames (pure)", () => {
  it("resolves a `_` spelling of an MCP tool to the real `/` name", () => {
    const r = resolveSubAgentToolNames(
      ["umami_get_website_stats"],
      subAgentToolUniverse(["umami/get_website_stats"]),
    );
    expect(r.tools).toEqual(["umami/get_website_stats"]);
    expect(r.corrected).toEqual([{ from: "umami_get_website_stats", to: "umami/get_website_stats" }]);
    expect(r.unresolved).toEqual([]);
  });

  it("drops an ambiguous name instead of guessing", () => {
    const r = resolveSubAgentToolNames(["a_b"], subAgentToolUniverse(["a/b", "a-b"]));
    expect(r.tools).toEqual([]);
    expect(r.unresolved).toEqual(["a_b"]);
  });

  it("drops an unknown name and keeps the ones that resolve", () => {
    const r = resolveSubAgentToolNames(
      ["web_search", "no-such-tool"],
      subAgentToolUniverse(),
    );
    expect(r.tools).toEqual(["web-search"]);
    expect(r.unresolved).toEqual(["no-such-tool"]);
    const noted = withSubAgentToolNote(
      { subAgentName: "c", success: true, summary: "ok", tokensUsed: 1 },
      r,
    );
    expect(noted.summary).toContain("web_search -> web-search");
    expect(noted.summary).toContain("dropped");
    expect(noted.summary).toContain("no-such-tool");
  });

  it("still expands a toolset alias like builtins does", () => {
    const r = resolveSubAgentToolNames(["web"], subAgentToolUniverse());
    expect(r.tools).toContain("web-search");
    expect(r.unresolved).toEqual([]);
  });

  it("the all-unknown refusal names the unknown tools and lists available ones", () => {
    const universe = subAgentToolUniverse(["umami/get_website_stats"]);
    const r = resolveSubAgentToolNames(["nope"], universe);
    const res = unresolvedSubAgentToolsResult("child", r, universe);
    expect(res.success).toBe(false);
    expect(res.completionStatus).toBe("failed");
    expect(res.summary).toContain("nope");
    expect(res.summary).toContain("umami/get_website_stats");
    expect(res.summary).not.toContain("final-answer");
  });

  it("expands MCP server name and `<server>/*` wildcard to all loaded tools of that server", () => {
    const universe = subAgentToolUniverse([
      "reactive-agents-docs/search_docs",
      "reactive-agents-docs/get_doc",
      "reactive-agents-docs/list_docs",
      "airbnb/search",
    ]);

    const byName = resolveSubAgentToolNames(["reactive-agents-docs"], universe);
    expect(byName.tools).toEqual([
      "reactive-agents-docs/get_doc",
      "reactive-agents-docs/list_docs",
      "reactive-agents-docs/search_docs",
    ]);
    expect(byName.corrected).toEqual([]);
    expect(byName.unresolved).toEqual([]);
    expect(byName.expandedFromPrefix).toEqual([
      "reactive-agents-docs/get_doc",
      "reactive-agents-docs/list_docs",
      "reactive-agents-docs/search_docs",
    ]);

    const byGlob = resolveSubAgentToolNames(["reactive-agents-docs/*"], universe);
    expect(byGlob.tools).toEqual(byName.tools);
    expect(byGlob.corrected).toEqual([]);
    expect(byGlob.unresolved).toEqual([]);
    expect(byGlob.expandedFromPrefix).toEqual(byName.expandedFromPrefix);

    const mixed = resolveSubAgentToolNames(["reactive-agents-docs", "file-read"], universe);
    expect(mixed.tools).toEqual([
      "reactive-agents-docs/get_doc",
      "reactive-agents-docs/list_docs",
      "reactive-agents-docs/search_docs",
      "file-read",
    ]);
    expect(mixed.expandedFromPrefix).toEqual(byName.expandedFromPrefix);
  });

  it("bounds unresolvedSubAgentToolsResult to <= 350 chars on large tool universes with count, closest matches, and MCP prefix hint", () => {
    const manyMcpTools = [
      "reactive-agents-docs/search_docs",
      "reactive-agents-docs/get_doc",
      "reactive-agents-docs/list_docs",
      "reactive-agents-docs/get_example",
      "reactive-agents-docs/list_examples",
      "reactive-agents-docs/get_skill",
      "reactive-agents-docs/list_skills",
      "reactive-agents-docs/version",
      ...Array.from({ length: 12 }, (_, i) => `github/repo_action_${i + 1}`),
      ...Array.from({ length: 12 }, (_, i) => `airbnb/listing_op_${i + 1}`),
    ];
    const universe = subAgentToolUniverse(manyMcpTools);

    const nearMiss = resolveSubAgentToolNames(["nonexistent_docs_tool"], universe);
    const nearRes = unresolvedSubAgentToolsResult("child", nearMiss, universe);
    expect(nearRes.success).toBe(false);
    expect(nearRes.completionStatus).toBe("failed");
    expect(nearRes.summary.length).toBeLessThanOrEqual(350);
    expect(nearRes.summary).toContain("nonexistent_docs_tool");
    expect(nearRes.summary).toMatch(/\b\d+\s+tools?\s+available\b|Available\s*\(\d+\)/i);
    expect(nearRes.summary).toContain("reactive-agents-docs");
    expect(nearRes.summary).not.toContain("github/repo_action_12");
    expect(nearRes.summary).not.toContain("final-answer");

    const farMiss = resolveSubAgentToolNames(["zzzz_no_match_xyz"], universe);
    const farRes = unresolvedSubAgentToolsResult("child", farMiss, universe);
    expect(farRes.summary.length).toBeLessThanOrEqual(350);
    expect(farRes.summary).toContain("zzzz_no_match_xyz");
    expect(farRes.summary).toContain("airbnb");
    expect(farRes.summary).toContain("github");
    expect(farRes.summary).not.toContain("airbnb/listing_op_12");
  });
});

// ── Integration: buildSubAgentTask with a parent that has an MCP tool ─────────

const makeParent = () => {
  const calls: string[] = [];
  const service: ParentToolService = {
    listTools: () =>
      Effect.succeed([
        {
          name: "umami/get_website_stats",
          source: "mcp",
          description: "Website stats",
          parameters: [],
          riskLevel: "low",
          timeoutMs: 10_000,
          requiresApproval: false,
        },
      ]),
    execute: (p: { toolName: string }) =>
      Effect.sync(() => {
        calls.push(p.toolName);
        return { success: true, result: "visitors: 42", toolName: p.toolName, executionTimeMs: 0 };
      }),
  };
  return { calls, service };
};

const deps = (service: ParentToolService, scenario: TestTurn[]): SubAgentExecutorDeps => ({
  parentProvider: "test",
  parentModel: "test-model",
  defaultMaxIter: 4,
  getParentToolService: () => service,
  mcpServers: [{ name: "umami", transport: "stdio", command: "true" }],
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

describe(".withAgentTool per-call tools resolve the same way", () => {
  const registration = () =>
    createLocalAgentToolRegistration(
      { name: "helper", agent: { name: "helper", maxIterations: 2 } },
      {
        toolsMod: {
          createAgentTool: toolsMod.createAgentTool,
          composeSubAgentDirectivePrompt: toolsMod.composeSubAgentDirectivePrompt,
          finalizeSubAgentResult: toolsMod.finalizeSubAgentResult,
        },
        agentId: "parent-agent",
        getParentContext: () => undefined,
      },
    );

  it("an all-unknown per-call tools list refuses without starting a child", async () => {
    const res = (await Effect.runPromise(
      registration().handler({ input: "do it", tools: ["no_such_tool"] }),
    )) as toolsMod.SubAgentResult;
    expect(res.success).toBe(false);
    expect(res.tokensUsed).toBe(0);
    expect(res.summary).toContain("no_such_tool");
    expect(res.summary).toContain("web-search");
  }, 30000);

  it("a `_` spelling is corrected and the correction is reported to the parent", async () => {
    const res = (await Effect.runPromise(
      registration().handler({ input: "do it", tools: ["web_search"] }),
    )) as toolsMod.SubAgentResult;
    expect(res.summary).toContain("web_search -> web-search");
  }, 30000);
});

describe("buildSubAgentTask resolves requested tool names", () => {
  it("a child asked for `umami_get_website_stats` gets the real `umami/get_website_stats`", async () => {
    const { calls, service } = makeParent();
    const scenario: TestTurn[] = [
      { match: "STATSCHILD", toolCall: { name: "umami/get_website_stats", args: {} } },
      { text: "Visitors: 42" },
    ];
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "STATSCHILD get website stats", name: "stats", tools: ["umami_get_website_stats"] },
        deps(service, scenario),
      ),
    );
    expect(calls).toContain("umami/get_website_stats");
    expect(res.success).toBe(true);
    // The child's required tool is the real name, not the model's spelling.
    expect(JSON.stringify(res.childRunLedger)).toContain('"requirementId":"tool:umami/get_website_stats"');
    expect(JSON.stringify(res.childRunLedger)).not.toContain("tool:umami_get_website_stats");
    expect(res.summary).toContain("umami_get_website_stats -> umami/get_website_stats");
  }, 30000);

  it("an all-unknown tools list refuses the spawn without starting a child", async () => {
    const { calls, service } = makeParent();
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "do something", name: "doomed", tools: ["no_such_tool"] },
        deps(service, [{ text: "should not run" }]),
      ),
    );
    expect(res.success).toBe(false);
    expect(res.tokensUsed).toBe(0);
    expect(res.summary).toContain("no_such_tool");
    expect(res.summary).toContain("umami/get_website_stats");
    expect(calls).toEqual([]);
  }, 30000);
});

// ── Integration: MCP server expansion, lazy auto-hydration & monotonic narrowing ──

const mcpDef = (
  name: string,
  opts?: { readonly mutatesExternalState?: boolean },
): toolsMod.ToolDefinition => ({
  name,
  source: "mcp",
  description: `MCP tool ${name}`,
  parameters: [],
  riskLevel: "low",
  timeoutMs: 10_000,
  requiresApproval: false,
  ...(opts?.mutatesExternalState !== undefined
    ? { mutatesExternalState: opts.mutatesExternalState }
    : {}),
});

const makeLazyMcpParent = (config: {
  readonly initialTools?: readonly toolsMod.ToolDefinition[];
  readonly lazyServers?: Readonly<Record<string, readonly toolsMod.ToolDefinition[]>>;
}) => {
  const calls: string[] = [];
  const hydratedServers: string[] = [];
  const loadedTools: toolsMod.ToolDefinition[] = [...(config.initialTools ?? [])];
  const lazyMap = config.lazyServers ?? {};

  const service: ParentToolService = {
    listTools: () => Effect.sync(() => [...loadedTools]),
    execute: (p: { toolName: string }) =>
      Effect.sync(() => {
        calls.push(p.toolName);
        return {
          success: true,
          result: `ran:${p.toolName}`,
          toolName: p.toolName,
          executionTimeMs: 0,
        };
      }),
    listLazyMCPServers: () => Effect.sync(() => Object.keys(lazyMap)),
    hydrateLazyMCPServer: (serverName: string) =>
      Effect.sync(() => {
        hydratedServers.push(serverName);
        const defs = lazyMap[serverName] ?? [];
        for (const d of defs) {
          if (!loadedTools.some((existing) => existing.name === d.name)) {
            loadedTools.push(d);
          }
        }
        return {
          name: serverName,
          version: "1.0.0",
          transport: "stdio" as const,
          tools: defs.map((d) => d.name),
          status: "connected" as const,
        };
      }),
  };
  return { calls, hydratedServers, service };
};

const mcpDeps = (
  service: ParentToolService,
  scenario: TestTurn[],
  overrides?: Partial<SubAgentExecutorDeps>,
): SubAgentExecutorDeps => ({
  ...deps(service, scenario),
  mcpServers: [],
  ...overrides,
});

describe("buildSubAgentTask MCP server expansion, lazy hydration, and monotonic narrowing", () => {
  it("expands loaded MCP server name and `<server>/*` without forcing child to call every tool", async () => {
    const docsDefs = [
      mcpDef("reactive-agents-docs/search_docs", { mutatesExternalState: false }),
      mcpDef("reactive-agents-docs/get_doc", { mutatesExternalState: false }),
      mcpDef("reactive-agents-docs/list_docs", { mutatesExternalState: false }),
    ];

    for (const requestedTool of ["reactive-agents-docs", "reactive-agents-docs/*"]) {
      const { calls, service } = makeLazyMcpParent({ initialTools: docsDefs });
      const scenario: TestTurn[] = [
        {
          match: "DOCSCHILD",
          toolCall: { name: "reactive-agents-docs/search_docs", args: {} },
        },
        { text: "Found relevant docs." },
      ];
      const res = await Effect.runPromise(
        buildSubAgentTask(
          { task: "DOCSCHILD search docs", name: "docs-worker", tools: [requestedTool] },
          mcpDeps(service, scenario, {
            mcpServers: [{ name: "reactive-agents-docs", transport: "stdio", command: "true" }],
          }),
        ),
      );
      expect(res.success).toBe(true);
      expect(calls).toEqual(["reactive-agents-docs/search_docs"]);
    }
  }, 30000);

  it("auto-hydrates a registered lazy MCP server (`tools: ['airbnb']`) and spawns cleanly", async () => {
    const { calls, hydratedServers, service } = makeLazyMcpParent({
      lazyServers: {
        airbnb: [
          mcpDef("airbnb/search", { mutatesExternalState: false }),
          mcpDef("airbnb/details", { mutatesExternalState: false }),
        ],
      },
    });
    const scenario: TestTurn[] = [
      { match: "AIRBNBCHILD", toolCall: { name: "airbnb/search", args: {} } },
      { text: "Found 3 listings." },
    ];

    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "AIRBNBCHILD find listings", name: "travel-worker", tools: ["airbnb"] },
        mcpDeps(service, scenario),
      ),
    );
    expect(hydratedServers).toEqual(["airbnb"]);
    expect(calls).toEqual(["airbnb/search"]);
    expect(res.success).toBe(true);
  }, 30000);

  it("preserves monotonic parent allowedTools ceiling: never hydrates or expands disallowed MCP tools", async () => {
    // 1. Lazy server not in parent's allowedTools must NEVER be hydrated.
    const lazyDenied = makeLazyMcpParent({
      lazyServers: {
        airbnb: [mcpDef("airbnb/search", { mutatesExternalState: false })],
      },
    });
    const deniedRes = await Effect.runPromise(
      buildSubAgentTask(
        { task: "find listings", name: "blocked", tools: ["airbnb"] },
        mcpDeps(lazyDenied.service, [{ text: "should not run" }], {
          parentToolSurface: { allowedTools: ["file-read", "reactive-agents-docs/*"] },
        }),
      ),
    );
    expect(deniedRes.success).toBe(false);
    expect(lazyDenied.hydratedServers).toEqual([]);
    expect(lazyDenied.calls).toEqual([]);

    // 2. Loaded server partially allowed by parent's allowedTools: expansion only includes parent-allowed subset.
    const partial = makeLazyMcpParent({
      initialTools: [
        mcpDef("reactive-agents-docs/search_docs", { mutatesExternalState: false }),
        mcpDef("reactive-agents-docs/admin_reset", { mutatesExternalState: true }),
      ],
    });
    const partialScenario: TestTurn[] = [
      { match: "PARTIALCHILD", toolCall: { name: "reactive-agents-docs/admin_reset", args: {} } },
      { toolCall: { name: "reactive-agents-docs/search_docs", args: {} } },
      { text: "Searched safely." },
    ];
    const partialRes = await Effect.runPromise(
      buildSubAgentTask(
        { task: "PARTIALCHILD search docs", name: "scoped-docs", tools: ["reactive-agents-docs"] },
        mcpDeps(partial.service, partialScenario, {
          parentToolSurface: { allowedTools: ["file-read", "reactive-agents-docs/search_docs"] },
        }),
      ),
    );
    expect(partial.calls).not.toContain("reactive-agents-docs/admin_reset");
    expect(partial.calls).toContain("reactive-agents-docs/search_docs");
    expect(partialRes.success).toBe(true);
  }, 30000);

  it("preserves subAgentToolPolicy and readOnlyGate narrowing on expanded and lazy MCP servers", async () => {
    // 1. policyGate denies server -> lazy server must NEVER be hydrated.
    const policyDenied = makeLazyMcpParent({
      lazyServers: {
        airbnb: [mcpDef("airbnb/search", { mutatesExternalState: false })],
      },
    });
    const policyRes = await Effect.runPromise(
      buildSubAgentTask(
        { task: "find listings", name: "denied-policy", tools: ["airbnb"] },
        mcpDeps(policyDenied.service, [{ text: "should not run" }], {
          subAgentToolPolicy: { deny: ["airbnb/*"] },
        }),
      ),
    );
    expect(policyRes.success).toBe(false);
    expect(policyDenied.hydratedServers).toEqual([]);
    expect(policyDenied.calls).toEqual([]);

    // 2. readOnlyGate drops mutating tools from a hydrated lazy server, keeping only read-only tools.
    const roParent = makeLazyMcpParent({
      lazyServers: {
        airbnb: [
          mcpDef("airbnb/search", { mutatesExternalState: false }),
          mcpDef("airbnb/book", { mutatesExternalState: true }),
        ],
      },
    });
    const roScenario: TestTurn[] = [
      { match: "ROCHILD", toolCall: { name: "airbnb/book", args: {} } },
      { toolCall: { name: "airbnb/search", args: {} } },
      { text: "Read-only search done." },
    ];
    const roRes = await Effect.runPromise(
      buildSubAgentTask(
        { task: "ROCHILD search safely", name: "ro-travel", tools: ["airbnb"], access: "read-only" },
        mcpDeps(roParent.service, roScenario),
      ),
    );
    expect(roParent.hydratedServers).toEqual(["airbnb"]);
    expect(roParent.calls).not.toContain("airbnb/book");
    expect(roParent.calls).toContain("airbnb/search");
    expect(roRes.summary).toContain("airbnb/book");
    expect(roRes.success).toBe(true);
  }, 30000);

  it("fails with concise bounded error (<= 350 chars) for truly nonexistent tools on a large catalog", async () => {
    const bigCatalog = [
      ...Array.from({ length: 15 }, (_, i) => mcpDef(`github/issue_op_${i + 1}`)),
      ...Array.from({ length: 15 }, (_, i) => mcpDef(`airbnb/listing_op_${i + 1}`)),
    ];
    const { calls, service } = makeLazyMcpParent({ initialTools: bigCatalog });
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "do something", name: "missing-worker", tools: ["nonexistent_xyz_tool"] },
        mcpDeps(service, [{ text: "should not run" }], {
          mcpServers: [
            { name: "github", transport: "stdio", command: "true" },
            { name: "airbnb", transport: "stdio", command: "true" },
          ],
        }),
      ),
    );
    expect(res.success).toBe(false);
    expect(res.tokensUsed).toBe(0);
    expect(res.summary.length).toBeLessThanOrEqual(350);
    expect(res.summary).toContain("nonexistent_xyz_tool");
    expect(calls).toEqual([]);
  }, 30000);

  it("fails fast before spawning when explicit tools subset mixes valid + unknown tools (Wave 7c Fix 2b)", async () => {
    const { calls, service } = makeParent();
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "do work", name: "mixed-unknown", tools: ["umami/get_website_stats", "no_such_tool"] },
        deps(service, [{ text: "should not run" }]),
      ),
    );
    expect(res.success).toBe(false);
    expect(res.tokensUsed).toBe(0);
    expect(res.summary).toContain("no_such_tool");
    expect(res.summary).toContain("umami/get_website_stats");
    expect(calls).toEqual([]);
  }, 30000);

  it("fails fast before spawning when explicit tools subset contains a tool outside parent allowedTools", async () => {
    const { calls, service } = makeParent();
    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "write file", name: "outside-parent", tools: ["file-read", "file-write"] },
        mcpDeps(service, [{ text: "should not run" }], {
          parentToolSurface: { allowedTools: ["file-read"] },
        }),
      ),
    );
    expect(res.success).toBe(false);
    expect(res.tokensUsed).toBe(0);
    expect(res.summary).toContain("file-write");
    expect(res.summary).toContain("file-read");
    expect(calls).toEqual([]);
  }, 30000);

  it("fails fast before spawning when explicit tools subset includes a policy-denied or unregistered delegation tool", async () => {
    const { calls, service } = makeParent();
    const deniedRes = await Effect.runPromise(
      buildSubAgentTask(
        { task: "do work", name: "policy-mixed", tools: ["file-read", "file-write"] },
        mcpDeps(service, [{ text: "should not run" }], {
          subAgentToolPolicy: { deny: ["file-write"] },
        }),
      ),
    );
    expect(deniedRes.success).toBe(false);
    expect(deniedRes.tokensUsed).toBe(0);
    expect(deniedRes.summary).toContain("file-write");
    expect(deniedRes.summary).toContain("file-read");
    expect(calls).toEqual([]);

    const delegRes = await Effect.runPromise(
      buildSubAgentTask(
        { task: "do work", name: "deleg-mixed", tools: ["file-read", "spawn-agent"] },
        mcpDeps(service, [{ text: "should not run" }]),
      ),
    );
    expect(delegRes.success).toBe(false);
    expect(delegRes.tokensUsed).toBe(0);
    expect(delegRes.summary).toContain("spawn-agent");
    expect(delegRes.summary).toContain("file-read");
    expect(calls).toEqual([]);
  }, 30000);
});
