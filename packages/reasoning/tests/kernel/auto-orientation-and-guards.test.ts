import { describe, it, expect } from "bun:test";
import { Effect, Layer } from "effect";
import type { AvailableLazyServer } from "@reactive-agents/tools";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { fromDisclosureMode, resolveHarnessConfig } from "../../src/harness-config.js";
import { resolveExecutableToolCapabilities } from "../../src/kernel/capabilities/act/tool-capabilities.js";
import { resolveToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { buildSystemPrompt } from "../../src/kernel/capabilities/attend/context-utils.js";
import { buildPreActOrientation } from "../../src/kernel/capabilities/attend/pre-act-orientation.js";
import { buildPlanGenerationPrompt } from "../../src/strategies/planning/plan-prompts.js";
import { detectZeroCallFabrication } from "../../src/kernel/capabilities/decide/zero-call-fabrication.js";
import { disposeModelExit } from "../../src/kernel/capabilities/decide/model-exit-proposal.js";
import { initialKernelState, type KernelInput } from "../../src/kernel/state/kernel-state.js";
import { RunEnvelope, buildRunEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";

const tool = (name: string, description = `Tool ${name}`): ToolSchema => ({
  name,
  description,
  parameters: [{ name: "q", type: "string", description: "arg", required: true }],
});

const makeMockToolService = () => {
  let registerCalls = 0;
  return {
    layer: mockToolServiceLayer({
      register: () => Effect.sync(() => { registerCalls += 1; }),
      listTools: () => Effect.succeed([]),
    }),
    get registerCalls() { return registerCalls; },
  };
};

describe("Item 336 — Auto-mode discovery, iter-0 load_mcp_server, visible ordering, Pre-Act Orientation & calls=0 guard", () => {
  describe("1. fromDisclosureMode('auto') & discover-tools registration", () => {
    it("fromDisclosureMode('auto') does not force toolDiscovery to false", () => {
      const cfg = fromDisclosureMode("auto");
      expect(cfg.toolDiscovery).not.toBe(false);
      expect(resolveHarnessConfig(cfg).toolDiscovery).toBe(true);
    });

    it("registers discover-tools in auto mode when lazy MCP servers exist, and skips it when no extra/lazy tools exist", async () => {
      const autoHarness = resolveHarnessConfig(fromDisclosureMode("auto"));
      const lazyServers: readonly AvailableLazyServer[] = [
        { name: "context7", toolCount: 2, summary: "Library docs", sampleTools: ["resolve-library-id", "query-docs"] },
      ];

      // With lazy servers -> discover-tools IS registered
      const mockWithLazy = makeMockToolService();
      const envWithLazy = buildRunEnvelope({ availableLazyServers: () => lazyServers });
      const withLazy = await Effect.runPromise(
        resolveExecutableToolCapabilities({
          availableToolSchemas: [tool("web-search")],
          allToolSchemas: [tool("web-search")],
          harness: autoHarness,
        }).pipe(
          Effect.provide(Layer.merge(mockWithLazy.layer, Layer.succeed(RunEnvelope, envWithLazy))),
        ),
      );
      expect(withLazy.availableToolSchemas.some((t) => t.name === "discover-tools")).toBe(true);
      expect(mockWithLazy.registerCalls).toBeGreaterThan(0);

      // Lean 0-overhead: small toolset with no lazy servers and no deferred tools -> discover-tools NOT registered
      const mockLean = makeMockToolService();
      const lean = await Effect.runPromise(
        resolveExecutableToolCapabilities({
          availableToolSchemas: [tool("web-search"), tool("file-read")],
          allToolSchemas: [tool("web-search"), tool("file-read")],
          harness: autoHarness,
        }).pipe(Effect.provide(mockLean.layer)),
      );
      expect(lean.availableToolSchemas.some((t) => t.name === "discover-tools")).toBe(false);
    });
  });

  describe("2. load_mcp_server iter-0 visibility under strictDiscover & visible ordering", () => {
    it("keeps load_mcp_server visible on iter 0 under disclosure: 'discover' when unloaded lazy servers exist", () => {
      const surface = resolveToolSurface({
        augmented: [tool("web-search"), tool("load_mcp_server"), tool("discover-tools")],
        finalAnswerSchema: tool("final-answer"),
        lazyMode: true,
        pressureCritical: false,
        hasClassification: false,
        requiredTools: [],
        relevantTools: [],
        allowedTools: [],
        toolsUsed: new Set(),
        discovered: new Set(),
        gateBlockedTools: [],
        missingRequiredTools: [],
        pruneMinTools: 15,
        harness: resolveHarnessConfig(fromDisclosureMode("discover")),
        iteration: 0,
        lazyLoadTools: ["load_mcp_server"],
      });
      expect(surface.visible.map((t) => t.name)).toContain("load_mcp_server");
    });

    it("orders specialized/workspace/CLI and connected MCP tools ahead of generic web-search", () => {
      const surface = resolveToolSurface({
        augmented: [
          tool("web-search"),
          tool("shell-execute"),
          tool("file-read"),
          tool("context7/query-docs"),
          tool("discover-tools"),
        ],
        finalAnswerSchema: tool("final-answer"),
        lazyMode: false,
        pressureCritical: false,
        hasClassification: false,
        requiredTools: [],
        relevantTools: [],
        allowedTools: [],
        toolsUsed: new Set(),
        discovered: new Set(),
        gateBlockedTools: [],
        missingRequiredTools: [],
        pruneMinTools: 15,
        harness: resolveHarnessConfig(fromDisclosureMode("full")),
        iteration: 0,
      });
      const names = surface.visible.map((t) => t.name);
      expect(names[0]).not.toBe("web-search");
      expect(names.indexOf("shell-execute")).toBeLessThan(names.indexOf("web-search"));
      expect(names.indexOf("file-read")).toBeLessThan(names.indexOf("web-search"));
      expect(names.indexOf("context7/query-docs")).toBeLessThan(names.indexOf("web-search"));
    });
  });

  describe("3. Forced Pre-Act Orientation (ReAct & Plan-Execute-Reflect)", () => {
    it("emits concise Pre-Act Orientation with compact MCP directory when specialized/lazy tools exist, and 0 tokens when none exist", () => {
      const empty = buildPreActOrientation({
        schemas: [tool("web-search")],
        tier: "mid",
      });
      expect(empty).toBe("");

      const midBlock = buildPreActOrientation({
        schemas: [tool("web-search"), tool("shell-execute"), tool("file-read")],
        lazyServers: [
          { name: "context7", toolCount: 2, sampleTools: ["resolve-library-id", "query-docs"] },
        ],
        tier: "mid",
        hasDeferredTools: true,
      });
      expect(midBlock).toContain("Orientation");
      expect(midBlock).toContain("shell-execute");
      expect(midBlock).toContain("context7 (2 tools: resolve-library-id, query-docs)");
      expect(midBlock).toContain("web-search");
      expect(midBlock).toContain("discover-tools");

      // Local tier must NOT force 2-hop discover-tools/ToolSearch instructions
      const localBlock = buildPreActOrientation({
        schemas: [tool("web-search"), tool("shell-execute")],
        lazyServers: [
          { name: "context7", toolCount: 2, sampleTools: ["resolve-library-id", "query-docs"] },
        ],
        tier: "local",
        hasDeferredTools: true,
      });
      expect(localBlock).toContain("shell-execute");
      expect(localBlock).toContain("load_mcp_server");
      expect(localBlock).not.toContain("discover-tools");
    });

    it("buildSystemPrompt and buildPlanGenerationPrompt include Pre-Act Orientation when specialized/lazy tools exist", () => {
      const sys = buildSystemPrompt("Check recent git commits", undefined, "mid", true, {
        schemas: [tool("web-search"), tool("shell-execute")],
        lazyServers: [{ name: "context7", toolCount: 2, sampleTools: ["resolve-library-id", "query-docs"] }],
      });
      expect(sys).toContain("Orientation");
      expect(sys).toContain("context7 (2 tools: resolve-library-id, query-docs)");

      const sysEmpty = buildSystemPrompt("What is 2+2?", undefined, "mid", false);
      expect(sysEmpty).not.toContain("Orientation");

      const planPrompt = buildPlanGenerationPrompt({
        goal: "Check Effect-TS docs for Layer",
        tools: [
          { name: "web-search", signature: "(query: string)", description: "Web search" },
          { name: "shell-execute", signature: "(command: string)", description: "Run shell command" },
        ],
        pastPatterns: [],
        modelTier: "mid",
        lazyServers: [{ name: "context7", toolCount: 2, sampleTools: ["resolve-library-id", "query-docs"] }],
      });
      expect(planPrompt).toContain("Orientation");
      expect(planPrompt).toContain("context7 (2 tools: resolve-library-id, query-docs)");
    });

    it("steers agents toward 1-2 composed shell-execute commands over repetitive file-read fan-outs or multi-turn web-search loops when shell-execute is live", () => {
      const shellAndFile = buildPreActOrientation({
        schemas: [tool("shell-execute"), tool("file-read")],
        tier: "mid",
      });
      expect(shellAndFile).toContain("Shell-first");
      expect(shellAndFile).toContain("shell-execute");
      expect(shellAndFile).toContain("file-read");
      expect(shellAndFile).toMatch(/for\/while|loops/i);
      expect(shellAndFile).toContain("curl");

      const withoutShell = buildPreActOrientation({
        schemas: [tool("web-search"), tool("file-read")],
        tier: "mid",
      });
      expect(withoutShell).not.toContain("Shell-first");
    });
  });

  describe("4. Zero-token calls===0 fabrication guard", () => {
    it("catches unexecuted tool snippet and invented commit hashes when calls===0 on workspace tasks", () => {
      const snippetHit = detectZeroCallFabrication(
        "Show the last 5 git commits in this repo",
        "Here are the recent commits:\n$(shell-execute \"git log -n 5\")",
        ["shell-execute", "file-read"],
      );
      expect(snippetHit).not.toBeNull();

      const commitHit = detectZeroCallFabrication(
        "Check the last 3 git commits in this repository",
        "The latest commits are a1b2c3d fix auth, 9f8e7d6 add tests, and 4c5d6e7 update readme.",
        ["shell-execute", "file-read"],
      );
      expect(commitHit).not.toBeNull();
    });

    it("has zero false positives on conversational, math, and conceptual prompts", () => {
      expect(detectZeroCallFabrication("What is 17 * 23?", "17 * 23 = 391.", ["shell-execute", "web-search"])).toBeNull();
      expect(detectZeroCallFabrication("Explain closures in JavaScript", "A closure captures its lexical scope.", ["shell-execute", "file-read"])).toBeNull();
      expect(detectZeroCallFabrication("Hello! How are you?", "Hello! I'm doing well, how can I help?", ["shell-execute", "web-search"])).toBeNull();
    });

    it("disposeModelExit denies premature calls===0 fabrication once, then allows second pass without infinite loop", async () => {
      const state = initialKernelState({
        taskId: "t-fab",
        strategy: "reactive",
        kernelType: "react",
        maxIterations: 5,
      });
      const input: KernelInput = {
        task: "Check the last 5 git commits in this repo",
        availableToolSchemas: [tool("shell-execute"), tool("web-search")],
        allToolSchemas: [tool("shell-execute"), tool("web-search")],
      };
      const intent = {
        kind: "agent-final-answer" as const,
        output: "Recent commits: a1b2c3d feat: orientation, 9f8e7d6 fix: discovery.",
        via: "end_turn" as const,
      };

      const first = await Effect.runPromise(disposeModelExit(state, input, intent));
      expect(first.decision).toBe("deny");
      expect(first.state.status).toBe("thinking");
      expect(first.state.pendingGuidance?.errorRecovery).toContain("shell-execute");

      // Second attempt with the retry already spent must not loop forever
      const second = await Effect.runPromise(disposeModelExit(first.state, input, intent));
      expect(second.decision).not.toBe("deny");
    });
  });
});
