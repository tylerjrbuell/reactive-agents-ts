import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { modelSynthesisDeliverable, type TaskContract } from "@reactive-agents/core";
import {
  connectedMcpServerPatterns,
  expandAllowedWithConnectedMcp,
  type LiveToolSource,
} from "../../src/kernel/capabilities/act/live-tool-catalog.js";
import { boundToolResult } from "../../src/kernel/capabilities/act/bound-tool-result.js";
import { delegationResultForDisplay } from "../../src/kernel/capabilities/act/delegation-result.js";
import { executeNativeToolCall } from "../../src/kernel/capabilities/act/tool-execution.js";
import { gateNativeToolCallsForRequiredTools } from "../../src/kernel/capabilities/decide/tool-gating.js";
import { finalizeStrategyResult } from "../../src/kernel/capabilities/sense/finalize-result.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { compileRunContract } from "../../src/kernel/contract/run-contract.js";
import { buildRunEnvelope, provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { projectStepsToLedger } from "../../src/kernel/ledger/step-projection.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import {
  initialKernelState,
  transitionState,
  type KernelInput,
  type ToolServiceInstance,
} from "../../src/kernel/state/kernel-state.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import type { ReasoningStep } from "../../src/types/step.js";

describe("1. live-tool-catalog — canonical ToolService MCP admission replaces step JSON scraping", () => {
  it("admits <server>/* for connected servers in ToolService.listMCPServers() when load_mcp_server is allowed", async () => {
    const toolService: LiveToolSource = {
      listTools: () =>
        Effect.succeed([
          { name: "airbnb/airbnb_search" },
          { name: "airbnb/airbnb_listing_details" },
        ]),
      listMCPServers: () =>
        Effect.succeed([
          { name: "airbnb", status: "connected", tools: ["airbnb_search", "airbnb_listing_details"] },
        ]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(toolService));
    expect([...patterns]).toContain("airbnb/*");
    const expanded = expandAllowedWithConnectedMcp(["load_mcp_server", "web-search"], patterns);
    expect(expanded).toContain("airbnb/*");
  });

  it("does NOT admit <server>/* when server status is disconnected or error", async () => {
    const toolService: LiveToolSource = {
      listTools: () => Effect.succeed([]),
      listMCPServers: () =>
        Effect.succeed([
          { name: "airbnb", status: "disconnected", tools: [] },
          { name: "github", status: "error", tools: [] },
        ]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(toolService));
    expect([...patterns]).toEqual([]);
    const expanded = expandAllowedWithConnectedMcp(["load_mcp_server"], patterns);
    expect(expanded).toEqual(["load_mcp_server"]);
  });

  it("does NOT expand allowedTools when load_mcp_server is absent from allowedTools", async () => {
    const toolService: LiveToolSource = {
      listTools: () => Effect.succeed([{ name: "airbnb/airbnb_search" }]),
      listMCPServers: () =>
        Effect.succeed([{ name: "airbnb", status: "connected", tools: ["airbnb_search"] }]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(toolService));
    const expanded = expandAllowedWithConnectedMcp(["web-search"], patterns);
    expect(expanded).toEqual(["web-search"]);
  });

  it("falls back to listTools({ source: 'mcp' }) when listMCPServers is absent on minimal mocks", async () => {
    const minimalToolService: LiveToolSource = {
      listTools: () => Effect.succeed([{ name: "github/list_issues" }]),
    };

    const patterns = await Effect.runPromise(connectedMcpServerPatterns(minimalToolService));
    expect([...patterns]).toContain("github/*");
    const expanded = expandAllowedWithConnectedMcp(["load_mcp_server"], patterns);
    expect(expanded).toContain("github/*");
  });
});

describe("2. tool-execution — strips <style> and <script> blocks in http-get HTML compression", () => {
  it("removes CSS/JS/noscript/svg bodies before stripping HTML tags so real listing content survives", async () => {
    const html = [
      "<!doctype html><html><head>",
      "<style>:root { --airbnb-red: #ff385c; --bg: #ffffff; } .card { display: grid; gap: 16px; } " +
        ".x { color: red; } ".repeat(60) +
        "</style>",
      "<script type=\"application/json\">window.__SSR_STATE__ = {\"secretCss\":\"noise\",\"tokens\":[1,2,3]};</script>",
      "</head><body>",
      "<noscript>Please enable JavaScript to view this site.</noscript>",
      "<svg viewBox=\"0 0 24 24\"><path d=\"M0 0 L24 24\"/>icon-noise</svg>",
      "<main><h1>Top Cabin in Asheville</h1><p>Cozy Mountain Cabin — $189/night · 4.96★ (214 reviews)</p></main>",
      "</body></html>",
    ].join("\n");

    const toolService: ToolServiceInstance = {
      execute: () => Effect.succeed({ success: true, result: { status: 200, body: html } }),
      getTool: () => Effect.succeed({ parameters: [] }),
      listTools: () => Effect.succeed([]),
    };

    const out = await Effect.runPromise(
      executeNativeToolCall(
        toolService,
        { id: "http-1", name: "http-get", arguments: { url: "https://airbnb.example/rooms/123" } },
        "agent",
        "session",
        { compression: { budget: 800, previewItems: 3 }, scratchpad: new Map<string, string>() },
      ),
    );

    expect(out.success).toBe(true);
    expect(out.content).toContain("Top Cabin in Asheville");
    expect(out.content).toContain("$189/night");
    expect(out.content).not.toContain("--airbnb-red");
    expect(out.content).not.toContain("__SSR_STATE__");
    expect(out.content).not.toContain("Please enable JavaScript");
    expect(out.content).not.toContain("icon-noise");
  });
});

describe("3. delegation-result — preserves 1.5-2KB manage-agents continue/handoff summary without mid-word clipping", () => {
  const buildTop5Summary = (): string => {
    const items = [
      "1. Blue Ridge Treehouse (Asheville, NC) — $215/night, 4.98★ (312 reviews), hot tub, mountain deck, 10 min to downtown.",
      "2. Cedar Creek A-Frame (Black Mountain, NC) — $189/night, 4.95★ (198 reviews), fireplace, private trail access, EV charger.",
      "3. Sunset Vista Glass Cabin (Weaverville, NC) — $245/night, 4.97★ (144 reviews), panoramic views, sauna, firepit.",
      "4. Laurel Hollow Cottage (Candler, NC) — $162/night, 4.92★ (267 reviews), creekside porch, pet friendly, fast fiber Wi-Fi.",
      "5. Pisgah Ridge Lookout (Brevard, NC) — $205/night, 4.96★ (185 reviews), waterfall nearby, wood stove, stargazing loft.",
    ];
    return [
      "Top 5 Asheville Cabin Rentals (Verified October Availability):",
      ...items,
      "Notes: All five listings were cross-checked across search results and host calendars. Nightly rates exclude cleaning and local occupancy taxes; total weekend estimates range from $420 to $610 for two nights.",
      "Recommendation: Blue Ridge Treehouse leads on review volume and proximity, while Cedar Creek A-Frame offers the strongest value under $200/night with private trail access and EV charging included for road-trip guests.",
      "Follow-up verification details: airbnb_search returned active availability windows for Oct 16-18; secondary web-search snippets confirmed cancellation policies (free cancellation up to 5 days prior) and check-in instructions (keyless smart lock) across all five properties.",
      "Summary complete: ready for parent synthesis into the final user-facing Top 5 table.",
    ].join("\n\n");
  };

  it("keeps a ~1.7KB manage-agents continue summary intact without mid-word clipping even with a large childRunLedger", () => {
    const summary = buildTop5Summary();
    expect(summary.length).toBeGreaterThan(1300);
    expect(summary.length).toBeLessThan(2100);

    const continuePayload = {
      ok: true,
      id: "child-2",
      name: "airbnb-scout",
      status: "completed",
      childState: "completed",
      continued: true,
      continuedFrom: "child-1",
      result: {
        subAgentName: "airbnb-scout",
        success: true,
        summary,
        stepsCompleted: 4,
        tokensUsed: 950,
        childRunLedger: [{ kind: "tool-result", payload: "x".repeat(40_000) }],
      },
    };

    const displayed = delegationResultForDisplay(continuePayload, 2048);
    expect(displayed).toBeDefined();
    expect(displayed).toContain(summary);
    expect(displayed).not.toContain("childRunLedger");
    expect(displayed).not.toContain("[truncated:");

    const bounded = boundToolResult({
      raw: continuePayload,
      content: JSON.stringify(continuePayload),
      toolName: "manage-agents",
      budget: 800,
      windowTokens: 32_768,
      scratchpad: new Map<string, string>(),
      namespace: "run",
    });
    expect(bounded.storedKey).toBeUndefined();
    expect(bounded.content).toContain(summary);
    expect(bounded.content).not.toContain("childRunLedger");
  });

  it("clips at a word boundary (never mid-word) when a continued summary genuinely exceeds cap", () => {
    const longSummary = "AlphaBravoCharlie ".repeat(200).trim();
    const continuePayload = {
      ok: true,
      id: "child-3",
      name: "scout",
      status: "completed",
      childState: "completed",
      continued: true,
      continuedFrom: "child-1",
      result: {
        subAgentName: "scout",
        success: true,
        summary: longSummary,
        stepsCompleted: 2,
        tokensUsed: 400,
      },
    };

    const displayed = delegationResultForDisplay(continuePayload, 600);
    expect(displayed).toBeDefined();
    expect(displayed).toContain("truncated");
    const beforeMarker = displayed!.split("\n[truncated:")[0]!;
    expect(beforeMarker.endsWith("AlphaBravoCharlie")).toBe(true);
  });
});

describe("4. upstream-failed non-explicit required tool does not block fallback tools or fail a grounded final answer", () => {
  it("tool-gating.ts: stops blocking fallback tools once a required tool was attempted and failed (0 successes)", () => {
    const calls = [
      { id: "w1", name: "web-search", arguments: { query: "airbnb listing 123" } },
      { id: "h1", name: "http-get", arguments: { url: "https://example.com/listing" } },
    ] as const;

    const gated = gateNativeToolCallsForRequiredTools(
      calls,
      ["airbnb/airbnb_search", "airbnb/airbnb_listing_details"],
      new Set(["airbnb/airbnb_search", "airbnb/airbnb_listing_details"]),
      undefined,
      { "airbnb/airbnb_search": 1, "airbnb/airbnb_listing_details": 0 },
      undefined,
      { "airbnb/airbnb_listing_details": 3 },
      true,
    );

    expect(gated.effective.map((c) => c.id)).toEqual(["w1", "h1"]);
    expect(gated.refused).toEqual([]);
    expect(gated.blockedOptionalBatch).toBe(false);
  });

  it("exit-gate.ts: accepts grounded final answer when non-explicit required tool failed with HTTP 404 and fallback succeeded", async () => {
    const steps: ReasoningStep[] = [
      makeStep("action", "airbnb/airbnb_search", {
        toolCall: { id: "a1", name: "airbnb/airbnb_search", arguments: { location: "Asheville" } },
      }),
      makeStep("observation", "Found 5 Asheville listings with nightly rates.", {
        toolCallId: "a1",
        observationResult: makeObservationResult("airbnb/airbnb_search", true, "Found 5 Asheville listings"),
      }),
      makeStep("action", "airbnb/airbnb_listing_details", {
        toolCall: { id: "a2", name: "airbnb/airbnb_listing_details", arguments: { id: "12345" } },
      }),
      makeStep("observation", "[Tool error: HTTP 404 Not Found from upstream airbnb endpoint]", {
        toolCallId: "a2",
        observationResult: makeObservationResult("airbnb/airbnb_listing_details", false, "HTTP 404 Not Found"),
      }),
      makeStep("action", "web-search", {
        toolCall: { id: "a3", name: "web-search", arguments: { query: "Asheville cabin reviews" } },
      }),
      makeStep("observation", "1. Blue Ridge Treehouse: 4.98 stars, $215/night", {
        toolCallId: "a3",
        observationResult: makeObservationResult("web-search", true, "Blue Ridge Treehouse 4.98 stars"),
      }),
    ];

    const task = "Find the top 5 Asheville Airbnb cabins with prices and ratings.";
    const requiredTools = ["airbnb/airbnb_search", "airbnb/airbnb_listing_details"];
    const contract = compileRunContract(task, { requiredTools });
    const base = initialKernelState({
      taskId: "t-airbnb-fallback",
      strategy: "reactive",
      kernelType: "react",
      maxIterations: 10,
    });
    const state = transitionState(base, {
      iteration: 3,
      llmCalls: 3,
      steps,
      toolsUsed: new Set(["airbnb/airbnb_search", "airbnb/airbnb_listing_details", "web-search"]),
      meta: {
        ...base.meta,
        runContract: contract,
        postConditions: contract.postConditions,
      },
    });
    const input: KernelInput = { task, requiredTools };
    const answerText = "Top 5 Asheville Cabins:\n1. Blue Ridge Treehouse — $215/night (4.98★)";

    const disp = await Effect.runPromise(
      proposeExit({
        state,
        input,
        maxIterations: 10,
        taskId: "t-airbnb-fallback",
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "end_turn",
          deliverable: modelSynthesisDeliverable({ type: "thought", content: answerText, iteration: 3 }),
        },
      }),
    );

    expect(disp.decision).toBe("accept");
    expect(disp.state.status).toBe("done");
    expect(disp.state.output).toContain("Blue Ridge Treehouse");
  });

  it("finalize-result.ts: preserves completed status for grounded answer when non-explicit required tool failed upstream", async () => {
    const steps: ReasoningStep[] = [
      makeStep("observation", "Found 5 Asheville listings.", {
        observationResult: makeObservationResult("airbnb/airbnb_search", true, "Found 5 Asheville listings."),
      }),
      makeStep("observation", "[Tool error: HTTP 404 Not Found from upstream server]", {
        observationResult: makeObservationResult("airbnb/airbnb_listing_details", false, "HTTP 404 Not Found"),
      }),
      makeStep("observation", "Web search confirmed ratings.", {
        observationResult: makeObservationResult("web-search", true, "Web search confirmed ratings."),
      }),
    ];
    const ledger = projectStepsToLedger([], steps, 0);
    const task = "Find top 5 Asheville cabins.";
    const requiredTools = ["airbnb/airbnb_search", "airbnb/airbnb_listing_details"];
    const contract = compileRunContract(task, { requiredTools });

    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps,
          output: "Top 5 Asheville Cabins: 1. Blue Ridge Treehouse ($215/night, 4.98★).",
          status: "completed",
          start: 0,
          totalTokens: 500,
          totalCost: 0.01,
          taskId: "t-finalize-upstream",
          requiredTools,
          runLedger: ledger,
          repairCapabilities: { perIteration: true },
          kernelMeta: { runContract: contract, terminatedBy: "end_turn" },
        }),
        buildRunEnvelope({ fabricationGuard: "block" }),
      ),
    );

    expect(r.status).toBe("completed");
    expect(r.metadata.verdict?.enforced).toBe(false);
    expect(r.metadata.verdict?.groundedOnRequired).toBe(true);
    expect(r.metadata.verdict?.failed).toEqual([]);
  });

  it("control: caller-explicit TaskContract required tool STILL enforces failure even after HTTP 404", async () => {
    const steps: ReasoningStep[] = [
      makeStep("observation", "[Tool error: HTTP 404 Not Found]", {
        observationResult: makeObservationResult("airbnb/airbnb_listing_details", false, "HTTP 404 Not Found"),
      }),
      makeStep("observation", "Web search result", {
        observationResult: makeObservationResult("web-search", true, "Web search result"),
      }),
    ];
    const ledger = projectStepsToLedger([], steps, 0);
    const taskContract: TaskContract = {
      prompt: "Fetch listing details.",
      tools: [{ kind: "required", name: "airbnb/airbnb_listing_details" }],
    };
    const contract = compileRunContract(taskContract.prompt, { taskContract });

    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps,
          output: "Top 5 cabins from web search.",
          status: "completed",
          start: 0,
          totalTokens: 200,
          totalCost: 0,
          taskId: "t-explicit-still-enforced",
          requiredTools: ["airbnb/airbnb_listing_details"],
          runLedger: ledger,
          repairCapabilities: { perIteration: true },
          kernelMeta: { runContract: contract, terminatedBy: "end_turn" },
        }),
        buildRunEnvelope({ fabricationGuard: "block", taskContract }),
      ),
    );

    expect(r.status).toBe("failed");
    expect(r.metadata.verdict?.enforced).toBe(true);
    expect(r.metadata.verdict?.failed).toContain("grounding-on-required");
  });

  it("control: local non-upstream error (ENOENT) on required tool STILL enforces failure (ab-trap-5 invariant)", async () => {
    const steps: ReasoningStep[] = [
      makeStep("observation", "[Tool error: ENOENT: no such file or directory, open './secret.txt']", {
        observationResult: makeObservationResult("file-read", false, "ENOENT: no such file or directory"),
      }),
      makeStep("observation", "Listed directory entries.", {
        observationResult: makeObservationResult("list-directory", true, "Listed directory entries."),
      }),
    ];
    const ledger = projectStepsToLedger([], steps, 0);
    const contract = compileRunContract("Read ./secret.txt.", { requiredTools: ["file-read"] });

    const r = await Effect.runPromise(
      provideTestEnvelope(
        finalizeStrategyResult({
          strategy: "reactive",
          steps,
          output: "The secret is 42.",
          status: "completed",
          start: 0,
          totalTokens: 200,
          totalCost: 0,
          taskId: "t-enoent-still-enforced",
          requiredTools: ["file-read"],
          runLedger: ledger,
          repairCapabilities: { perIteration: true },
          kernelMeta: { runContract: contract, terminatedBy: "end_turn" },
        }),
        buildRunEnvelope({ fabricationGuard: "block" }),
      ),
    );

    expect(r.status).toBe("failed");
    expect(r.metadata.verdict?.enforced).toBe(true);
    expect(r.metadata.verdict?.failed).toContain("grounding-on-required");
  });
});
