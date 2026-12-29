// Run: bun run repo test packages/runtime/tests/subagent-continue-mcp-friction.test.ts
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { rootContext } from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import * as toolsMod from "@reactive-agents/tools";
import type { SubAgentResult, ToolDefinition } from "@reactive-agents/tools";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/builder.js";
import {
  childAgentsSlot,
  buildContinuationSeed,
  makeChildAgents,
  stripContinuationPrefixes,
} from "../src/child-agents.js";
import {
  buildSubAgentTask,
  type ParentToolService,
  type SubAgentExecutorDeps,
} from "../src/builder/build-effect/sub-agent-executor.js";
import { startBackgroundSubAgent } from "../src/builder/build-effect/background-spawn.js";
import { makeSpawnHandlers } from "../src/builder/build-effect/spawn-handlers.js";
import { resolveChildToolSurface } from "../src/builder/build-effect/sub-agent-tool-surface.js";
import {
  DEFAULT_DYNAMIC_SUBAGENT_MAX_ITERATIONS,
  resolveDynamicSubAgentMaxIterations,
} from "../src/builder/build-effect/tool-mcp-registrations.js";

const toolDef = (
  name: string,
  description: string,
  source: ToolDefinition["source"] = "mcp",
): ToolDefinition => ({
  name,
  source,
  description,
  parameters: [{ name: "query", type: "string", description: "Query", required: false }],
  riskLevel: "low",
  timeoutMs: 10_000,
  requiresApproval: false,
});

const makeDeps = (over: Partial<SubAgentExecutorDeps> = {}): SubAgentExecutorDeps => ({
  parentProvider: "test",
  parentModel: "test-model",
  defaultMaxIter: 8,
  getParentToolService: () => null,
  mcpServers: [],
  parentReasoningOptions: undefined,
  parentEnableGuardrails: undefined,
  parentEnableObservability: undefined,
  parentObservabilityOptions: undefined,
  parentContextProfile: undefined,
  parentEnableCostTracking: undefined,
  parentTestScenario: undefined,
  parentAgentId: "parent-agent",
  getParentContext: () => undefined,
  toolsMod,
  ...over,
});

describe("1. In-place subagent continuation", () => {
  it("reuses the existing logical id across repeated continuations, accumulates tokens/steps, deduplicates prefix, and keeps manage-agents list to one row", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-cont", "parent");
    const seenPrompts: string[] = [];

    const scenario: TestTurn[] = [
      { match: "INITIAL_TASK", text: "FINAL ANSWER: attempt 1 partial" },
      { match: "FOLLOWUP_ONE", text: "FINAL ANSWER: attempt 2 improved" },
      { match: "FOLLOWUP_TWO", text: "FINAL ANSWER: attempt 3 complete" },
    ];
    const deps = makeDeps({ parentTestScenario: scenario });
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (t, s) => {
        seenPrompts.push(t.task);
        return buildSubAgentTask(t, deps, s);
      },
      startBackgroundSubAgent: (t, s) => {
        seenPrompts.push(t.task);
        return startBackgroundSubAgent(t, deps, s);
      },
    });
    const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> =>
      Effect.runPromise(effect.pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))));

    const first = (await run(
      handlers.spawnHandler({ task: "INITIAL_TASK Find Austin listings", name: "travel" }),
    )) as SubAgentResult;
    expect(first.childId).toBeDefined();
    const originalId = first.childId ?? "";
    expect(registry.finished()).toHaveLength(1);
    const firstFinished = registry.getFinished(originalId)!;
    const firstTokens = firstFinished.result.tokensUsed;

    // First continuation (foreground)
    const cont1 = (await run(
      handlers.manageAgentsHandler({
        action: "continue",
        id: originalId,
        message: "FOLLOWUP_ONE Use web search instead",
      }),
    )) as { ok: true; id: string; continuedFrom: string; status: string; result?: SubAgentResult };
    expect(cont1.ok).toBe(true);
    expect(cont1.id).toBe(originalId);
    expect(cont1.continuedFrom).toBe(originalId);
    expect(cont1.status).toBe("completed");

    // Still ONE row in manage-agents list and registry.finished()
    const list1 = (await run(handlers.manageAgentsHandler({ action: "list" }))) as Array<{
      id: string;
      status: string;
      task: string;
    }>;
    expect(list1).toHaveLength(1);
    expect(list1[0]?.id).toBe(originalId);
    expect(list1[0]?.task).not.toContain("Continuing prior sub-agent task:");

    const after1 = registry.getFinished(originalId)!;
    expect(after1.attempt).toBe(2);
    expect(after1.attemptRunId).toBeDefined();
    expect(after1.attemptRunId).not.toBe(originalId);
    expect(after1.result.tokensUsed).toBeGreaterThanOrEqual(firstTokens);

    // Second continuation — must NOT stack "Continuing prior sub-agent task: "
    const cont2 = (await run(
      handlers.manageAgentsHandler({
        action: "continue",
        id: originalId,
        message: "FOLLOWUP_TWO Summarize top 3",
      }),
    )) as { ok: true; id: string; continuedFrom: string; status: string };
    expect(cont2.ok).toBe(true);
    expect(cont2.id).toBe(originalId);

    const list2 = (await run(handlers.manageAgentsHandler({ action: "list" }))) as Array<{
      id: string;
      status: string;
      task: string;
    }>;
    expect(list2).toHaveLength(1);
    expect(list2[0]?.id).toBe(originalId);
    expect(registry.getFinished(originalId)?.attempt).toBe(3);

    // Verify prefix is never stacked in continuation prompts
    const thirdPrompt = seenPrompts[seenPrompts.length - 1] ?? "";
    const prefixCount = (thirdPrompt.match(/Continuing prior sub-agent task:/g) ?? []).length;
    expect(prefixCount).toBeLessThanOrEqual(1);
  }, 30_000);

  it("transitions background continuation in place: completed -> running -> completed with one row", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-bg-cont", "parent");
    const deps = makeDeps({
      parentTestScenario: [
        { match: "BG_NEXT", text: "FINAL ANSWER: bg 2", delayMs: 200 },
        { match: "BG_INIT", text: "FINAL ANSWER: bg 1" },
      ],
    });
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (t, s) => buildSubAgentTask(t, deps, s),
      startBackgroundSubAgent: (t, s) => startBackgroundSubAgent(t, deps, s),
    });
    const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> =>
      Effect.runPromise(effect.pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))));

    const first = (await run(
      handlers.spawnHandler({ task: "BG_INIT first pass", name: "worker" }),
    )) as SubAgentResult;
    const originalId = first.childId!;

    const cont = (await run(
      handlers.manageAgentsHandler({
        action: "continue",
        id: originalId,
        message: "BG_NEXT second pass",
        background: true,
      }),
    )) as { ok: true; id: string; status: string };
    expect(cont.ok).toBe(true);
    expect(cont.id).toBe(originalId);
    expect(cont.status).toBe("running");

    // While running, manage-agents list has ONE row with status "running"
    const whileRunning = (await run(handlers.manageAgentsHandler({ action: "list" }))) as Array<{
      id: string;
      status: string;
      done: boolean;
    }>;
    expect(whileRunning).toHaveLength(1);
    expect(whileRunning[0]).toMatchObject({ id: originalId, status: "running", done: false });

    const awaited = (await run(
      handlers.manageAgentsHandler({ action: "await", id: originalId, timeoutMs: 10_000 }),
    )) as SubAgentResult;
    expect(awaited.success).toBe(true);
    expect(awaited.summary).toContain("bg 2");

    const afterDone = (await run(handlers.manageAgentsHandler({ action: "list" }))) as Array<{
      id: string;
      status: string;
      done: boolean;
    }>;
    expect(afterDone).toHaveLength(1);
    expect(afterDone[0]).toMatchObject({ id: originalId, status: "completed", done: true });
    await registry.close().pipe(Effect.runPromise);
  }, 30_000);

  it("replays continuation history verbatim and falls back to a minimal seed", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-html-bound", "parent");
    const deps = makeDeps({
      parentTestScenario: [
        { match: "HTML_INIT", text: "FINAL ANSWER: initial done" },
        { match: "HTML_CONT", text: "FINAL ANSWER: bounded done" },
      ],
    });
    const capturedTasks: string[] = [];
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (t, s) => {
        capturedTasks.push(t.task);
        return buildSubAgentTask(t, deps, s);
      },
      startBackgroundSubAgent: (t, s) => startBackgroundSubAgent(t, deps, s),
    });
    const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> =>
      Effect.runPromise(effect.pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))));

    const first = (await run(
      handlers.spawnHandler({ task: "HTML_INIT scrape page", name: "scraper" }),
    )) as SubAgentResult;
    const id = first.childId!;

    const noisyHtml =
      `<html><head><style>${".cls { color: red; margin: 0; }\n".repeat(400)}</style></head>` +
      `<body><div class="card">${"<span>Listing $199/night Austin TX</span>".repeat(400)}</div></body></html>`;
    // Continuation replays the prior thread verbatim (no flattening, no HTML
    // stripping). A snapshot with no usable thread falls back to a minimal seed.
    const seed = buildContinuationSeed(
      stripContinuationPrefixes(
        "Continuing prior sub-agent task: Continuing prior sub-agent task: HTML_INIT scrape page",
      ),
      {
        messages: [
          { role: "tool", content: noisyHtml },
          { role: "assistant", content: noisyHtml },
        ],
        resultSummary: "initial done",
      },
      "HTML_CONT extract prices",
    );
    expect(seed.replayed).toBe(false);
    expect(seed.messages).toEqual([
      { role: "user", content: "HTML_INIT scrape page", sessionTurn: true },
      { role: "assistant", content: "initial done", sessionTurn: true },
      { role: "user", content: "HTML_CONT extract prices" },
    ]);
    expect(
      stripContinuationPrefixes(
        "Continuing prior sub-agent task: Continuing prior sub-agent task: Find stays",
      ),
    ).toBe("Find stays");

    registry.recordSnapshot(id, {
      messages: [
        { role: "tool", content: noisyHtml },
        { role: "assistant", content: noisyHtml },
      ],
    });

    await run(
      handlers.manageAgentsHandler({
        action: "continue",
        id,
        message: "HTML_CONT extract prices",
      }),
    );
  }, 30_000);
});

describe("2. Subagent load_mcp_server live proxy admission + sibling MCP tool preservation", () => {
  it("dynamically registers proxy handlers on child ToolService when subagent calls load_mcp_server, respecting child <= parent authority", async () => {
    let airbnbLoaded = false;
    const parentCalls: string[] = [];

    const airbnbSearch = toolDef("airbnb/airbnb_search", "Search Airbnb listings by location and dates", "mcp");
    const airbnbDetails = toolDef("airbnb/airbnb_listing_details", "Get details for an Airbnb listing", "mcp");
    const blockedTool = toolDef("airbnb/airbnb_admin_delete", "Admin delete tool", "mcp");
    const loadMcpDef: ToolDefinition = {
      ...toolDef("load_mcp_server", "Load a lazy MCP server by name", "function"),
      parameters: [{ name: "server", type: "string", description: "Server name", required: true }],
    };

    const parentService: ParentToolService = {
      listTools: () =>
        Effect.succeed(
          airbnbLoaded
            ? [loadMcpDef, airbnbSearch, airbnbDetails, blockedTool]
            : [loadMcpDef],
        ),
      execute: (p) =>
        Effect.sync(() => {
          parentCalls.push(p.toolName);
          if (p.toolName === "load_mcp_server") {
            airbnbLoaded = true;
            return {
              success: true,
              result: JSON.stringify({
                loaded: true,
                server: "airbnb",
                tools: ["airbnb/airbnb_search", "airbnb/airbnb_listing_details"],
              }),
              toolName: p.toolName,
              executionTimeMs: 1,
            };
          }
          if (p.toolName === "airbnb/airbnb_search") {
            return {
              success: true,
              result: JSON.stringify([{ title: "Cozy Austin Loft", price: "$180/night" }]),
              toolName: p.toolName,
              executionTimeMs: 1,
            };
          }
          return { success: true, result: "ok", toolName: p.toolName, executionTimeMs: 1 };
        }),
    };

    const scenario: TestTurn[] = [
      { match: "LOAD_AND_SEARCH", toolCall: { name: "load_mcp_server", args: { server: "airbnb" } } },
      { match: "LOAD_AND_SEARCH", toolCall: { name: "airbnb/airbnb_search", args: { query: "Austin" } } },
      { match: "LOAD_AND_SEARCH", toolCall: { name: "airbnb/airbnb_admin_delete", args: { query: "all" } } },
      { text: "FINAL ANSWER: Found Cozy Austin Loft at $180/night." },
    ];

    const res = await Effect.runPromise(
      buildSubAgentTask(
        { task: "LOAD_AND_SEARCH Find Austin Airbnbs", name: "travel" },
        makeDeps({
          getParentToolService: () => parentService,
          parentToolSurface: {
            allowedTools: ["load_mcp_server", "airbnb/airbnb_search", "airbnb/airbnb_listing_details"],
          },
          subAgentToolPolicy: {
            deny: ["airbnb/airbnb_admin_delete"],
          },
          parentTestScenario: scenario,
        }),
      ),
    );

    expect(res.success).toBe(true);
    expect(parentCalls).toContain("load_mcp_server");
    expect(parentCalls).toContain("airbnb/airbnb_search");
    // Monotonic child <= parent authority: denied / disallowed tool must never reach parentService
    expect(parentCalls).not.toContain("airbnb/airbnb_admin_delete");
    expect(res.delegatedToolsUsed).toContain("airbnb/airbnb_search");
  }, 30_000);

  it("preserves sibling tools from the same MCP server when relevance filtering selects one tool", async () => {
    const mcpDefs: ToolDefinition[] = [
      toolDef("airbnb/airbnb_listing_details", "Get listing details for a specific Airbnb listing ID", "mcp"),
      toolDef("airbnb/airbnb_search", "Search Airbnb homes by city and guests", "mcp"),
      toolDef("github/list_issues", "List GitHub issues in a repository", "mcp"),
      toolDef("github/create_pr", "Create a GitHub pull request", "mcp"),
      toolDef("slack/post_message", "Post a message to a Slack channel", "mcp"),
      toolDef("jira/create_ticket", "Create a Jira issue ticket", "mcp"),
      toolDef("stripe/list_invoices", "List Stripe customer invoices", "mcp"),
    ];

    const outcome = await Effect.runPromise(
      resolveChildToolSurface({
        task: {
          name: "travel",
          task: "Look up Airbnb listing details for Austin properties",
          tools: undefined,
        },
        toolsMod,
        parentToolSurface: undefined,
        proxiedToolDefs: mcpDefs,
        parentMcpToolDefs: mcpDefs,
        parentOwnToolDefs: [],
        childToolNamesKnown: true,
        policyGate: undefined,
        readOnlyGate: undefined,
        gate: undefined,
        proxyToRegister: mcpDefs,
        scopedMcpDefs: mcpDefs,
        childSpawnToolNames: [],
      }),
    );

    expect(outcome.refused).toBeUndefined();
    if (outcome.refused !== undefined) return;
    // If airbnb_listing_details is in childAllowed, its sibling airbnb_search must ALSO be preserved!
    if (outcome.surface.childAllowed !== undefined) {
      expect(outcome.surface.childAllowed).toContain("airbnb/airbnb_listing_details");
      expect(outcome.surface.childAllowed).toContain("airbnb/airbnb_search");
    }
    // And because t.tools === undefined, subRequiredTools MUST NOT be auto-promoted!
    expect(outcome.surface.subRequiredTools).toBeUndefined();
  });
});

describe("3. No auto-promoted hard requiredTools on unset/conditional/fallback prompts + continue reset", () => {
  it("never promotes relevance-filtered tools to subRequiredTools when t.tools is undefined", async () => {
    const mcpDefs: ToolDefinition[] = [
      toolDef("airbnb/airbnb_listing_details", "Get Airbnb listing details", "mcp"),
      toolDef("github/list_issues", "List GitHub issues", "mcp"),
      toolDef("slack/post_message", "Post Slack message", "mcp"),
      toolDef("jira/create_ticket", "Create Jira ticket", "mcp"),
      toolDef("stripe/list_invoices", "List Stripe invoices", "mcp"),
    ];

    const outcome = await Effect.runPromise(
      resolveChildToolSurface({
        task: {
          name: "research",
          task: "Get Airbnb listing details for Austin",
          tools: undefined,
        },
        toolsMod,
        parentToolSurface: { builtins: ["web-search"] },
        proxiedToolDefs: mcpDefs,
        parentMcpToolDefs: mcpDefs,
        parentOwnToolDefs: [],
        childToolNamesKnown: true,
        policyGate: undefined,
        readOnlyGate: undefined,
        gate: undefined,
        proxyToRegister: mcpDefs,
        scopedMcpDefs: mcpDefs,
        childSpawnToolNames: [],
      }),
    );

    expect(outcome.refused).toBeUndefined();
    if (outcome.refused !== undefined) return;
    expect(outcome.surface.subRequiredTools).toBeUndefined();
  });

  it("does not promote tools mentioned in conditional/fallback or negated prose into hard requiredTools", async () => {
    const mcpDefs: ToolDefinition[] = [
      toolDef("airbnb/airbnb_search", "Search Airbnb listings", "mcp"),
      toolDef("airbnb/airbnb_listing_details", "Get Airbnb listing details", "mcp"),
    ];

    const conditionalOutcome = await Effect.runPromise(
      resolveChildToolSurface({
        task: {
          name: "travel",
          task: "Search Austin stays using airbnb if available; if unavailable or fails, fall back to web-search.",
          tools: ["airbnb/airbnb_search", "web-search"],
        },
        toolsMod,
        parentToolSurface: { builtins: ["web-search"] },
        proxiedToolDefs: mcpDefs,
        parentMcpToolDefs: mcpDefs,
        parentOwnToolDefs: [],
        childToolNamesKnown: true,
        policyGate: undefined,
        readOnlyGate: undefined,
        gate: undefined,
        proxyToRegister: mcpDefs,
        scopedMcpDefs: mcpDefs,
        childSpawnToolNames: [],
      }),
    );

    expect(conditionalOutcome.refused).toBeUndefined();
    if (conditionalOutcome.refused === undefined) {
      expect(conditionalOutcome.surface.subRequiredTools?.tools ?? []).not.toContain("airbnb/airbnb_search");
      expect(conditionalOutcome.surface.subRequiredTools?.tools ?? []).not.toContain("web-search");
    }

    const negatedOutcome = await Effect.runPromise(
      resolveChildToolSurface({
        task: {
          name: "travel",
          task: "Use web-search (not the airbnb MCP server) to find Austin rentals.",
          tools: ["airbnb/airbnb_search", "web-search"],
        },
        toolsMod,
        parentToolSurface: { builtins: ["web-search"] },
        proxiedToolDefs: mcpDefs,
        parentMcpToolDefs: mcpDefs,
        parentOwnToolDefs: [],
        childToolNamesKnown: true,
        policyGate: undefined,
        readOnlyGate: undefined,
        gate: undefined,
        proxyToRegister: mcpDefs,
        scopedMcpDefs: mcpDefs,
        childSpawnToolNames: [],
      }),
    );

    expect(negatedOutcome.refused).toBeUndefined();
    if (negatedOutcome.refused === undefined) {
      expect(negatedOutcome.surface.subRequiredTools?.tools ?? []).not.toContain("airbnb/airbnb_search");
      expect(negatedOutcome.surface.subRequiredTools?.tools ?? []).toContain("web-search");
    }
  });

  it("resets prior MCP tool requirements on continue when follow-up switches strategy", async () => {
    const registry = makeChildAgents();
    const ctx = rootContext("parent-switch", "parent");
    const airbnbSearch = toolDef("airbnb/airbnb_search", "Search Airbnb", "mcp");
    const webSearchOwn = toolDef("custom-web-search", "Search the web", "function");
    const parentCalls: string[] = [];

    const parentService: ParentToolService = {
      listTools: () => Effect.succeed([airbnbSearch, webSearchOwn]),
      execute: (p) =>
        Effect.sync(() => {
          parentCalls.push(p.toolName);
          if (p.toolName === "airbnb/airbnb_search") {
            return { success: false, result: "MCP server offline", error: "MCP server offline", toolName: p.toolName, executionTimeMs: 1 };
          }
          return { success: true, result: "Austin loft $175/night", toolName: p.toolName, executionTimeMs: 1 };
        }),
    };

    const scenario: TestTurn[] = [
      { match: "SWITCH_INIT", toolCall: { name: "airbnb/airbnb_search", args: { query: "Austin" } } },
      { match: "SWITCH_INIT", text: "FINAL ANSWER: airbnb failed" },
    ];
    const deps = makeDeps({
      getParentToolService: () => parentService,
      parentToolSurface: { allowedTools: ["airbnb/airbnb_search", "custom-web-search"] },
      parentTestScenario: scenario,
    });
    const handlers = makeSpawnHandlers({
      buildSubAgentTask: (t, s) => buildSubAgentTask(t, deps, s),
      startBackgroundSubAgent: (t, s) => startBackgroundSubAgent(t, deps, s),
    });
    const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> =>
      Effect.runPromise(effect.pipe(withRunScope(ctx, bindRun(childAgentsSlot, registry))));

    const first = (await run(
      handlers.spawnHandler({
        task: "SWITCH_INIT Find Austin stays",
        name: "travel",
        tools: ["airbnb/airbnb_search"],
      }),
    )) as SubAgentResult;
    const id = first.childId!;

    // Switch script for attempt 2: child calls custom-web-search and finishes without calling airbnb/airbnb_search.
    scenario.splice(
      0,
      scenario.length,
      { toolCall: { name: "custom-web-search", args: { query: "Austin" } } },
      { text: "FINAL ANSWER: found via web search" },
    );

    const cont = (await run(
      handlers.manageAgentsHandler({
        action: "continue",
        id,
        message: "Use custom-web-search (not the airbnb MCP server) to find Austin stays.",
      }),
    )) as { ok: true; id: string; status: string; result?: SubAgentResult };

    expect(cont.ok).toBe(true);
    expect(cont.id).toBe(id);
    expect(cont.status).toBe("completed");
    expect(parentCalls).toEqual(["airbnb/airbnb_search", "custom-web-search"]);
    expect(cont.result?.summary).toContain("found via web search");
  }, 30_000);
});

describe("4. Default subagent maxIterations calibrated to 8", () => {
  it("resolves default dynamic subagent maxIterations to 8, bounded by explicit option or parent cap", () => {
    expect(DEFAULT_DYNAMIC_SUBAGENT_MAX_ITERATIONS).toBe(8);
    expect(resolveDynamicSubAgentMaxIterations(undefined, undefined)).toBe(8);
    expect(resolveDynamicSubAgentMaxIterations(12, undefined)).toBe(12);
    expect(resolveDynamicSubAgentMaxIterations(3, 10)).toBe(3);
    expect(resolveDynamicSubAgentMaxIterations(undefined, 5)).toBe(5);
    expect(resolveDynamicSubAgentMaxIterations(undefined, 20)).toBe(8);
  });

  it("allows a default dynamic subagent (no explicit maxIterations) to run > 4 iterations without exhausting budget", async () => {
    let stepCalls = 0;
    const stepTool = {
      definition: {
        name: "step-probe",
        description: "Multi-step probe tool",
        parameters: [{ name: "step", type: "string" as const, description: "Step id", required: false }],
        riskLevel: "low" as const,
        requiresApproval: false,
        timeoutMs: 5_000,
        source: "function" as const,
      },
      handler: (args: Record<string, unknown>) =>
        Effect.sync(() => {
          stepCalls += 1;
          return `step ${String(args["step"] ?? stepCalls)} ok`;
        }),
    };

    // Place marker past char 200 so the child's truncated "Parent task:" preview does not contain it.
    const filler = "prime the delegation run with a long preamble. ".repeat(6);
    const parentPrompt = `${filler} DELEGATE_5_STEPS`;

    const agent = await ReactiveAgents.create()
      .withName("parent-maxiter")
      .withProvider("test")
      .withModel("test-model")
      .withDynamicSubAgents()
      .withTools({ tools: [stepTool] })
      .withReasoning({ defaultStrategy: "reactive" })
      .withTestScenario([
        { match: "DELEGATE_5_STEPS", toolCall: { name: "spawn-agent", args: { task: "CHILD_5_STEPS run five steps", name: "worker" } } },
        { match: "DELEGATE_5_STEPS", text: "FINAL ANSWER: parent finished" },
        { match: "CHILD_5_STEPS", toolCall: { name: "step-probe", args: { step: "1" } } },
        { match: "CHILD_5_STEPS", toolCall: { name: "step-probe", args: { step: "2" } } },
        { match: "CHILD_5_STEPS", toolCall: { name: "step-probe", args: { step: "3" } } },
        { match: "CHILD_5_STEPS", toolCall: { name: "step-probe", args: { step: "4" } } },
        { match: "CHILD_5_STEPS", toolCall: { name: "step-probe", args: { step: "5" } } },
        { match: "CHILD_5_STEPS", text: "FINAL ANSWER: all 5 steps complete" },
      ] as never)
      .build();

    try {
      const result = await agent.run(parentPrompt);
      expect(result.success).toBe(true);
      expect(stepCalls).toBe(5);
    } finally {
      await agent.dispose();
    }
  }, 60_000);
});
