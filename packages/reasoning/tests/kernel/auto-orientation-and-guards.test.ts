import { describe, it, expect } from "bun:test";
import { Effect, Layer, Option, Stream } from "effect";
import type { AvailableLazyServer } from "@reactive-agents/tools";
import { NativeFCDriver } from "@reactive-agents/tools";
import { LLMService, type StreamEvent } from "@reactive-agents/llm-provider";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { fromDisclosureMode, resolveHarnessConfig } from "../../src/harness-config.js";
import { resolveExecutableToolCapabilities } from "../../src/kernel/capabilities/act/tool-capabilities.js";
import { resolveToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { DEFAULT_TOOL_SCHEMA_BUDGET } from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { schemaCostFor } from "../../src/kernel/capabilities/reason/wire-parameter-schema.js";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { buildSystemPrompt } from "../../src/kernel/capabilities/attend/context-utils.js";
import { buildPreActOrientation, formatDeferredBuiltinsLine } from "../../src/kernel/capabilities/attend/pre-act-orientation.js";
import { buildPlanGenerationPrompt } from "../../src/strategies/planning/plan-prompts.js";
import {
  detectZeroCallFabrication,
  detectZeroCallToolIntentNarration,
  isZeroCallIntentRetryTurn,
} from "../../src/kernel/capabilities/decide/zero-call-fabrication.js";
import { disposeModelExit } from "../../src/kernel/capabilities/decide/model-exit-proposal.js";
import { initialKernelState, noopHooks, type KernelContext, type KernelInput } from "../../src/kernel/state/kernel-state.js";
import { RunEnvelope, buildRunEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { hashPromptPrefix, hashToolSurface } from "../../src/kernel/utils/prefix-hash.js";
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

  describe("5. Pre-Act Orientation KV-cache prefix stability (trailing request-only guidance)", () => {
    const streamEvents: readonly StreamEvent[] = [
      { type: "text_delta", text: "Done." },
      { type: "content_complete", content: "Done." },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 } },
    ];
    const captureLLM = (sink: { systemPrompt?: string; messages?: unknown; tools?: readonly { name: string }[] }) =>
      Layer.succeed(LLMService, {
        complete: () => Effect.succeed({ content: "ok", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 }, model: "m" }) as never,
        stream: (req: { systemPrompt?: string; messages?: unknown; tools?: readonly { name: string }[] }) => {
          sink.systemPrompt = req.systemPrompt;
          sink.messages = req.messages;
          sink.tools = req.tools;
          return Effect.succeed(Stream.fromIterable(streamEvents) as never);
        },
        completeStructured: () => Effect.succeed({ ok: true }) as never,
        embed: () => Effect.succeed([]),
        countTokens: () => Effect.succeed(0),
        getModelConfig: () => Effect.succeed({} as never),
        getStructuredOutputCapabilities: () => Effect.succeed({} as never),
        capabilities: () => Effect.succeed({} as never),
      } as never);

    it("keeps systemPrompt and promptPrefixHash 100% byte-identical between iter 0 and iter 1 while delivering Pre-Act Orientation in iter-0 trailing guidance", async () => {
      const lazyUnloaded: readonly AvailableLazyServer[] = [
        { name: "context7", status: "unloaded", toolCount: 2, sampleTools: ["resolve-library-id", "query-docs"] },
      ];
      const lazyLoaded: readonly AvailableLazyServer[] = [
        { name: "context7", status: "loaded", toolCount: 2, sampleTools: ["resolve-library-id", "query-docs"] },
      ];
      const baseInput: KernelInput = {
        task: "Check the latest commits in this repo.",
        availableToolSchemas: [tool("web-search"), tool("shell-execute")],
        allToolSchemas: [tool("web-search"), tool("shell-execute"), tool("file-read")],
        harness: resolveHarnessConfig(fromDisclosureMode("auto")),
      };
      const mkCtx = (): KernelContext => ({
        input: baseInput,
        profile: CONTEXT_PROFILES.mid,
        compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
        toolService: Option.none(),
        hooks: noopHooks,
        toolCallingDriver: new NativeFCDriver(),
        memoryService: Option.none(),
      });

      const iter0Sink: { systemPrompt?: string; messages?: unknown } = {};
      const state0 = {
        ...initialKernelState({ taskId: "t-kv-0", strategy: "reactive", kernelType: "react", maxIterations: 5 }),
        iteration: 0,
        messages: [{ role: "user" as const, content: baseInput.task }],
      };
      await Effect.runPromise(
        handleThinking(state0, mkCtx()).pipe(
          Effect.provide(Layer.merge(
            captureLLM(iter0Sink),
            Layer.succeed(RunEnvelope, buildRunEnvelope({ availableLazyServers: () => lazyUnloaded })),
          )),
        ),
      );

      const iter1Sink: { systemPrompt?: string; messages?: unknown } = {};
      const state1 = {
        ...state0,
        iteration: 1,
        toolsUsed: new Set(["shell-execute"]),
      };
      await Effect.runPromise(
        handleThinking(state1, mkCtx()).pipe(
          Effect.provide(Layer.merge(
            captureLLM(iter1Sink),
            Layer.succeed(RunEnvelope, buildRunEnvelope({ availableLazyServers: () => lazyLoaded })),
          )),
        ),
      );

      expect(iter0Sink.systemPrompt).toBeDefined();
      expect(iter0Sink.systemPrompt).not.toContain("Pre-Act Orientation:");
      expect(iter1Sink.systemPrompt).not.toContain("Pre-Act Orientation:");
      expect(iter0Sink.systemPrompt).toBe(iter1Sink.systemPrompt);
      expect(hashPromptPrefix(iter0Sink.systemPrompt)).toBe(hashPromptPrefix(iter1Sink.systemPrompt));

      const iter0Tail = JSON.stringify(iter0Sink.messages);
      const iter1Tail = JSON.stringify(iter1Sink.messages);
      expect(iter0Tail).toContain("Pre-Act Orientation:");
      expect(iter0Tail).toContain("context7 (2 tools: resolve-library-id, query-docs)");
      expect(iter1Tail).not.toContain("Pre-Act Orientation:");
    });
  });

  describe("6. Short-horizon todo deferral, constant toolSurfaceHash & WIRE-01 parity", () => {
    const todoSchema: ToolSchema = { ...tool("todo", "Task checklist"), scope: "domain" };
    const baseSchemas = [tool("web-search"), tool("file-read"), todoSchema];
    const autoHarness = resolveHarnessConfig(fromDisclosureMode("auto"));

    const resolveWith = (overrides: Partial<Parameters<typeof resolveToolSurface>[0]>) =>
      resolveToolSurface({
        augmented: baseSchemas,
        catalog: baseSchemas,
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
        harness: autoHarness,
        iteration: 0,
        taskText: "What is the current Node LTS version?",
        taskHorizon: "short",
        ...overrides,
      });

    it("defers todo on short-horizon tasks while keeping it in universe/catalog and preserving WIRE-01 parity", () => {
      const s0 = resolveWith({ iteration: 0 });
      const s1 = resolveWith({ iteration: 1, toolsUsed: new Set(["web-search"]) });

      expect(s0.visible.map((t) => t.name)).not.toContain("todo");
      expect(s0.callable.map((t) => t.name)).not.toContain("todo");
      expect(s0.universe.map((t) => t.name)).toContain("todo");
      expect(s0.allocation?.entries.has("todo")).toBe(false);
      expect(s0.reasons.get("todo")).toContain("deferred on short-horizon");

      // Constant toolSurfaceHash across iterations (no mid-run auto-injection)
      expect(hashToolSurface(s0.callable.map((t) => t.name))).toBe(
        hashToolSurface(s1.callable.map((t) => t.name)),
      );
      // WIRE-01 parity: visible === schema-carrying allocation entries
      const shippedFromAlloc = [...(s0.allocation?.entries.entries() ?? [])]
        .filter(([, e]) => e.presentation === "full" || e.presentation === "compact")
        .map(([n]) => n)
        .sort();
      expect(s0.visible.map((t) => t.name).sort()).toEqual(shippedFromAlloc);
    });

    it("keeps todo eager on long-horizon tasks and when explicitly requested", () => {
      expect(resolveWith({ taskHorizon: "long" }).visible.map((t) => t.name)).toContain("todo");
      expect(resolveWith({ allowedTools: ["web-search", "todo"] }).visible.map((t) => t.name)).toContain("todo");
      expect(resolveWith({ requiredTools: ["todo"] }).visible.map((t) => t.name)).toContain("todo");
      expect(resolveWith({ taskText: "Use todo to track the 3 steps" }).visible.map((t) => t.name)).toContain("todo");
      expect(resolveWith({ discovered: new Set(["todo"]) }).visible.map((t) => t.name)).toContain("todo");
      expect(resolveWith({ toolsUsed: new Set(["todo"]) }).visible.map((t) => t.name)).toContain("todo");
    });
  });

  describe("7. Path C Wave 4 — 29-skill compact catalog prefix stability, activate-skill omission & brief/find Turn-0 deferral", () => {
    const streamEvents: readonly StreamEvent[] = [
      { type: "text_delta", text: "Done." },
      { type: "content_complete", content: "Done." },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, estimatedCost: 0 } },
    ];
    const captureLLM = (sink: { systemPrompt?: string; tools?: readonly { name: string }[] }) =>
      Layer.succeed(LLMService, {
        complete: () => Effect.succeed({ content: "ok", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 }, model: "m" }) as never,
        stream: (req: { systemPrompt?: string; tools?: readonly { name: string }[] }) => {
          sink.systemPrompt = req.systemPrompt;
          sink.tools = req.tools;
          return Effect.succeed(Stream.fromIterable(streamEvents) as never);
        },
        completeStructured: () => Effect.succeed({ ok: true }) as never,
        embed: () => Effect.succeed([]),
        countTokens: () => Effect.succeed(0),
        getModelConfig: () => Effect.succeed({} as never),
        getStructuredOutputCapabilities: () => Effect.succeed({} as never),
        capabilities: () => Effect.succeed({} as never),
      } as never);

    it("keeps promptPrefixHash byte-identical across iter 0 and iter 1 with compact 29-skill catalogXml", async () => {
      const skillNames = Array.from({ length: 29 }, (_, i) => `repo-skill-${String(i + 1).padStart(2, "0")}`);
      const compactCatalogXml = `<available_skills count="29">activate-skill accepts any of: ${skillNames.join(", ")}</available_skills>`;
      const skillsMap = new Map(
        skillNames.map((name) => [name, { body: `# ${name}`, sha256: "abc", version: 1, source: "installed" as const }]),
      );
      const baseInput: KernelInput = {
        task: "Check the latest commits in this repo.",
        availableToolSchemas: [tool("web-search"), tool("shell-execute"), tool("activate-skill")],
        allToolSchemas: [tool("web-search"), tool("shell-execute"), tool("activate-skill")],
        harness: resolveHarnessConfig(fromDisclosureMode("auto")),
        skillsContext: { catalogXml: compactCatalogXml, skills: skillsMap },
      };
      const mkCtx = (): KernelContext => ({
        input: baseInput,
        profile: CONTEXT_PROFILES.local,
        compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
        toolService: Option.none(),
        hooks: noopHooks,
        toolCallingDriver: new NativeFCDriver(),
        memoryService: Option.none(),
      });

      const iter0Sink: { systemPrompt?: string } = {};
      const state0 = {
        ...initialKernelState({ taskId: "t-skill-kv-0", strategy: "reactive", kernelType: "react", maxIterations: 5 }),
        iteration: 0,
        skillsContext: baseInput.skillsContext,
        messages: [{ role: "user" as const, content: baseInput.task }],
      };
      await Effect.runPromise(handleThinking(state0, mkCtx()).pipe(Effect.provide(captureLLM(iter0Sink))));

      const iter1Sink: { systemPrompt?: string } = {};
      const state1 = { ...state0, iteration: 1, toolsUsed: new Set(["shell-execute"]) };
      await Effect.runPromise(handleThinking(state1, mkCtx()).pipe(Effect.provide(captureLLM(iter1Sink))));

      expect(iter0Sink.systemPrompt).toContain(compactCatalogXml);
      expect(iter0Sink.systemPrompt).toBe(iter1Sink.systemPrompt);
      expect(hashPromptPrefix(iter0Sink.systemPrompt)).toBe(hashPromptPrefix(iter1Sink.systemPrompt));
    });

    it("omits activate-skill from Turn-0 surface when zero skills are activatable and keeps it when skills exist", () => {
      const autoHarness = resolveHarnessConfig(fromDisclosureMode("auto"));
      const schemas = [tool("web-search"), tool("activate-skill")];
      const resolveWith = (overrides: Partial<Parameters<typeof resolveToolSurface>[0]>) =>
        resolveToolSurface({
          augmented: schemas,
          catalog: schemas,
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
          harness: autoHarness,
          iteration: 0,
          taskText: "What is the current Node LTS version?",
          taskHorizon: "short",
          ...overrides,
        });

      const zeroSkills = resolveWith({ hasActivatableSkills: false });
      expect(zeroSkills.visible.map((t) => t.name)).not.toContain("activate-skill");
      expect(zeroSkills.callable.map((t) => t.name)).not.toContain("activate-skill");
      expect(zeroSkills.allocation?.entries.has("activate-skill")).toBe(false);
      expect(zeroSkills.reasons.get("activate-skill")).toBe("hidden: no activatable skills available");

      const withSkills = resolveWith({ hasActivatableSkills: true });
      expect(withSkills.visible.map((t) => t.name)).toContain("activate-skill");

      const requiredOverride = resolveWith({ hasActivatableSkills: false, requiredTools: ["activate-skill"] });
      expect(requiredOverride.visible.map((t) => t.name)).toContain("activate-skill");
    });

    it("omits load_mcp_server when 0 lazy MCP servers are configured and omits both activate-skill and load_mcp_server on Turn-0 wire", async () => {
      const autoHarness = resolveHarnessConfig(fromDisclosureMode("auto"));
      const schemas = [tool("web-search"), tool("load_mcp_server"), tool("discover-tools")];
      const resolveWith = (overrides: Partial<Parameters<typeof resolveToolSurface>[0]>) =>
        resolveToolSurface({
          augmented: schemas,
          catalog: schemas,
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
          harness: autoHarness,
          iteration: 0,
          taskText: "What is the current Node LTS version?",
          taskHorizon: "short",
          ...overrides,
        });

      const zeroLazy = resolveWith({ hasLazyMcpServers: false });
      expect(zeroLazy.visible.map((t) => t.name)).not.toContain("load_mcp_server");
      expect(zeroLazy.callable.map((t) => t.name)).not.toContain("load_mcp_server");
      expect(zeroLazy.visible.map((t) => t.name)).not.toContain("discover-tools");
      expect(zeroLazy.allocation?.entries.has("load_mcp_server")).toBe(false);
      expect(zeroLazy.reasons.get("load_mcp_server")).toBe("hidden: no lazy MCP servers configured");

      const withLazy = resolveWith({ hasLazyMcpServers: true, lazyLoadTools: ["load_mcp_server"] });
      expect(withLazy.visible.map((t) => t.name)).toContain("load_mcp_server");

      const requiredOverride = resolveWith({ hasLazyMcpServers: false, requiredTools: ["load_mcp_server"] });
      expect(requiredOverride.visible.map((t) => t.name)).toContain("load_mcp_server");

      const wireSink: { systemPrompt?: string; tools?: readonly { name: string }[] } = {};
      const input: KernelInput = {
        task: "Check the latest commits in this repo.",
        availableToolSchemas: [tool("web-search"), tool("activate-skill"), tool("load_mcp_server")],
        allToolSchemas: [tool("web-search"), tool("activate-skill"), tool("load_mcp_server")],
        harness: autoHarness,
      };
      const ctx: KernelContext = {
        input,
        profile: CONTEXT_PROFILES.local,
        compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
        toolService: Option.none(),
        hooks: noopHooks,
        toolCallingDriver: new NativeFCDriver(),
        memoryService: Option.none(),
      };
      const state0 = {
        ...initialKernelState({ taskId: "t-zero-skills-lazy", strategy: "reactive", kernelType: "react", maxIterations: 5 }),
        iteration: 0,
        messages: [{ role: "user" as const, content: input.task }],
      };
      await Effect.runPromise(
        handleThinking(state0, ctx).pipe(
          Effect.provide(Layer.mergeAll(captureLLM(wireSink), Layer.succeed(RunEnvelope, buildRunEnvelope({ availableLazyServers: () => [] })))),
        ),
      );
      const wireNames = (wireSink.tools ?? []).map((t) => t.name);
      expect(wireNames).toContain("web-search");
      expect(wireNames).not.toContain("activate-skill");
      expect(wireNames).not.toContain("load_mcp_server");
    });

    it("defers brief and find on short-horizon auto-mode Turn 0 with constant toolSurfaceHash, WIRE-01 parity, and eagerness overrides", () => {
      const autoHarness = resolveHarnessConfig(fromDisclosureMode("auto"));
      const fullHarness = resolveHarnessConfig(fromDisclosureMode("full"));
      const schemas = [
        tool("web-search"),
        tool("file-read"),
        { ...tool("brief", "Context overview"), scope: "domain" as const },
        { ...tool("find", "Search indexed docs"), scope: "domain" as const },
      ];
      const resolveWith = (overrides: Partial<Parameters<typeof resolveToolSurface>[0]>) =>
        resolveToolSurface({
          augmented: schemas,
          catalog: schemas,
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
          harness: autoHarness,
          iteration: 0,
          taskText: "What is the current Node LTS version?",
          taskHorizon: "short",
          planPosture: false,
          documentsActive: false,
          ...overrides,
        });

      const s0 = resolveWith({ iteration: 0 });
      const s1 = resolveWith({ iteration: 1, toolsUsed: new Set(["web-search"]) });

      expect(s0.visible.map((t) => t.name)).not.toContain("brief");
      expect(s0.visible.map((t) => t.name)).not.toContain("find");
      expect(s0.callable.map((t) => t.name)).not.toContain("brief");
      expect(s0.callable.map((t) => t.name)).not.toContain("find");
      expect(s0.universe.map((t) => t.name)).toContain("brief");
      expect(s0.universe.map((t) => t.name)).toContain("find");
      expect(s0.allocation?.entries.has("brief")).toBe(false);
      expect(s0.allocation?.entries.has("find")).toBe(false);
      expect(s0.reasons.get("brief")).toContain("deferred on short-horizon");
      expect(s0.reasons.get("find")).toContain("deferred on short-horizon");

      // Constant toolSurfaceHash across iterations
      expect(hashToolSurface(s0.callable.map((t) => t.name))).toBe(
        hashToolSurface(s1.callable.map((t) => t.name)),
      );
      // WIRE-01 parity: visible === schema-carrying allocation entries
      const shippedFromAlloc = [...(s0.allocation?.entries.entries() ?? [])]
        .filter(([, e]) => e.presentation === "full" || e.presentation === "compact")
        .map(([n]) => n)
        .sort();
      expect(s0.visible.map((t) => t.name).sort()).toEqual(shippedFromAlloc);

      // Eagerness overrides for brief
      expect(resolveWith({ taskHorizon: "long" }).visible.map((t) => t.name)).toContain("brief");
      expect(resolveWith({ planPosture: true }).visible.map((t) => t.name)).toContain("brief");
      expect(resolveWith({ requiredTools: ["brief"] }).visible.map((t) => t.name)).toContain("brief");
      expect(resolveWith({ allowedTools: ["web-search", "brief"] }).visible.map((t) => t.name)).toContain("brief");
      expect(resolveWith({ taskText: "Call brief first to inspect context" }).visible.map((t) => t.name)).toContain("brief");
      expect(resolveWith({ discovered: new Set(["brief"]) }).visible.map((t) => t.name)).toContain("brief");
      expect(resolveWith({ toolsUsed: new Set(["brief"]) }).visible.map((t) => t.name)).toContain("brief");

      // Eagerness overrides for find
      expect(resolveWith({ taskHorizon: "long" }).visible.map((t) => t.name)).toContain("find");
      expect(resolveWith({ documentsActive: true }).visible.map((t) => t.name)).toContain("find");
      expect(resolveWith({ requiredTools: ["find"] }).visible.map((t) => t.name)).toContain("find");
      expect(resolveWith({ allowedTools: ["web-search", "find"] }).visible.map((t) => t.name)).toContain("find");
      expect(resolveWith({ taskText: "Use find to search the indexed docs" }).visible.map((t) => t.name)).toContain("find");
      expect(resolveWith({ discovered: new Set(["find"]) }).visible.map((t) => t.name)).toContain("find");
      expect(resolveWith({ toolsUsed: new Set(["find"]) }).visible.map((t) => t.name)).toContain("find");

      // Full-disclosure mode preserves explicit .withMetaTools() contracts
      const fullSurface = resolveWith({ lazyMode: false, harness: fullHarness });
      expect(fullSurface.visible.map((t) => t.name)).toContain("brief");
      expect(fullSurface.visible.map((t) => t.name)).toContain("find");

      // Meta-only surface (zero domain tools) keeps brief and find visible
      const metaOnlySchemas = [
        { ...tool("brief", "Context overview"), scope: "domain" as const },
        { ...tool("find", "Search indexed docs"), scope: "domain" as const },
        tool("pulse", "Quick pulse"),
      ];
      const metaOnlySurface = resolveWith({ augmented: metaOnlySchemas, catalog: metaOnlySchemas });
      expect(metaOnlySurface.visible.map((t) => t.name)).toContain("brief");
      expect(metaOnlySurface.visible.map((t) => t.name)).toContain("find");
    });

    it("defers manage-processes, spawn-agent, spawn-agents, manage-agents, request_user_input on bloated (>10 domain tools) short-horizon auto Turn 0 while keeping them discoverable and honoring overrides", () => {
      const autoHarness = resolveHarnessConfig(fromDisclosureMode("auto"));
      const schemas = [
        tool("web-search"),
        tool("file-read"),
        tool("file-write"),
        tool("http-get"),
        tool("shell-execute"),
        tool("code-execute"),
        tool("crypto-price"),
        tool("discover-tools"),
        tool("manage-processes"),
        tool("spawn-agent"),
        tool("spawn-agents"),
        tool("manage-agents"),
        tool("request_user_input"),
      ];
      const resolveWith = (overrides: Partial<Parameters<typeof resolveToolSurface>[0]>) =>
        resolveToolSurface({
          augmented: schemas,
          catalog: schemas,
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
          harness: autoHarness,
          iteration: 0,
          taskText: "What is the current Node LTS version?",
          taskHorizon: "short",
          ...overrides,
        });

      const s0 = resolveWith({});
      const visible0 = s0.visible.map((t) => t.name);
      for (const deferred of ["manage-processes", "spawn-agent", "spawn-agents", "manage-agents", "request_user_input"]) {
        expect(visible0).not.toContain(deferred);
        expect(s0.universe.map((t) => t.name)).toContain(deferred);
        expect(s0.reasons.get(deferred)).toContain("deferred on short-horizon");
      }
      expect(visible0).toContain("discover-tools");
      expect(visible0.length).toBeLessThanOrEqual(11);

      // Long horizon keeps all of them eager
      const longVisible = resolveWith({ taskHorizon: "long" }).visible.map((t) => t.name);
      for (const name of ["manage-processes", "spawn-agent", "spawn-agents", "manage-agents", "request_user_input"]) {
        expect(longVisible).toContain(name);
      }

      // Explicit task intent keeps the matching family eager
      const delegationIntent = resolveWith({ taskText: "Delegate this to a sub-agent in parallel" }).visible.map((t) => t.name);
      expect(delegationIntent).toContain("spawn-agent");
      expect(delegationIntent).toContain("spawn-agents");
      expect(delegationIntent).toContain("manage-agents");
      expect(delegationIntent).not.toContain("manage-processes");

      const processIntent = resolveWith({ taskText: "Check the background process logs" }).visible.map((t) => t.name);
      expect(processIntent).toContain("manage-processes");

      const userInputIntent = resolveWith({ taskText: "Ask the user which region they want" }).visible.map((t) => t.name);
      expect(userInputIntent).toContain("request_user_input");

      // Plan posture keeps request_user_input eager; explicit allowedTools/requiredTools keeps named tools eager
      expect(resolveWith({ planPosture: true }).visible.map((t) => t.name)).toContain("request_user_input");
      expect(resolveWith({ allowedTools: ["web-search", "manage-processes"] }).visible.map((t) => t.name)).toContain("manage-processes");
      const pinnedDelegation = resolveWith({ requiredTools: ["spawn-agent"] }).visible.map((t) => t.name);
      expect(pinnedDelegation).toContain("spawn-agent");
      expect(pinnedDelegation).toContain("manage-agents");
    });

    it("preserves spawn-agent, spawn-agents, and manage-agents on Turn 0 for small focused short-horizon auto surfaces", () => {
      const autoHarness = resolveHarnessConfig(fromDisclosureMode("auto"));
      const smallSchemas = [
        tool("file-read"),
        tool("spawn-agent"),
        tool("spawn-agents"),
        tool("manage-agents"),
      ];
      const surface = resolveToolSurface({
        augmented: smallSchemas,
        catalog: smallSchemas,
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
        harness: autoHarness,
        allocator: {
          focused: ["file-read"],
          budget: DEFAULT_TOOL_SCHEMA_BUDGET,
          tier: "mid",
          cost: schemaCostFor({ nativeFC: true }),
        },
        iteration: 0,
        taskText: "Do a quick check",
        taskHorizon: "short",
      });

      const visible = surface.visible.map((t) => t.name);
      expect(visible).toContain("file-read");
      expect(visible).toContain("spawn-agent");
      expect(visible).toContain("spawn-agents");
      expect(visible).toContain("manage-agents");
    });

    it("includes <=160-char single-line deferred built-in tools summary in Pre-Act Orientation trailing PendingGuidance while keeping systemPrompt byte-identical", async () => {
      const longList = Array.from({ length: 20 }, (_, i) => `builtin-tool-alpha-${i + 1}`);
      const line = formatDeferredBuiltinsLine(longList);
      expect(line.startsWith("Deferred built-in tools (call discover-tools): ")).toBe(true);
      expect(line).not.toContain("\n");
      expect(line.length).toBeLessThanOrEqual(160);
      expect(line).toMatch(/\+\d+ more$/);

      const block = buildPreActOrientation({
        schemas: [tool("web-search")],
        deferredBuiltins: ["crypto-price", "http-get"],
        tier: "mid",
        hasDeferredTools: true,
      });
      expect(block).toContain("Deferred built-in tools (call discover-tools): crypto-price, http-get");

      const baseInput: KernelInput = {
        task: "Check the latest commits in this repo.",
        availableToolSchemas: [tool("web-search"), tool("shell-execute")],
        allToolSchemas: [tool("web-search"), tool("shell-execute"), tool("crypto-price"), tool("http-get")],
        harness: resolveHarnessConfig(fromDisclosureMode("auto")),
      };
      const mkCtx = (): KernelContext => ({
        input: baseInput,
        profile: CONTEXT_PROFILES.mid,
        compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
        toolService: Option.none(),
        hooks: noopHooks,
        toolCallingDriver: new NativeFCDriver(),
        memoryService: Option.none(),
      });

      const iter0Sink: { systemPrompt?: string; messages?: unknown } = {};
      const iter1Sink: { systemPrompt?: string; messages?: unknown } = {};
      const captureWith = (sink: { systemPrompt?: string; messages?: unknown }) =>
        Layer.succeed(LLMService, {
          complete: () => Effect.succeed({ content: "ok", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 }, model: "m" }) as never,
          stream: (req: { systemPrompt?: string; messages?: unknown }) => {
            sink.systemPrompt = req.systemPrompt;
            sink.messages = req.messages;
            return Effect.succeed(Stream.fromIterable(streamEvents) as never);
          },
          completeStructured: () => Effect.succeed({ ok: true }) as never,
          embed: () => Effect.succeed([]),
          countTokens: () => Effect.succeed(0),
          getModelConfig: () => Effect.succeed({} as never),
          getStructuredOutputCapabilities: () => Effect.succeed({} as never),
          capabilities: () => Effect.succeed({} as never),
        } as never);

      const state0 = {
        ...initialKernelState({ taskId: "t-deferred-orient", strategy: "reactive", kernelType: "react", maxIterations: 5 }),
        iteration: 0,
        messages: [{ role: "user" as const, content: baseInput.task }],
      };
      await Effect.runPromise(handleThinking(state0, mkCtx()).pipe(Effect.provide(captureWith(iter0Sink))));
      await Effect.runPromise(
        handleThinking({ ...state0, iteration: 1, toolsUsed: new Set(["shell-execute"]) }, mkCtx()).pipe(
          Effect.provide(captureWith(iter1Sink)),
        ),
      );

      expect(iter0Sink.systemPrompt).toBe(iter1Sink.systemPrompt);
      expect(iter0Sink.systemPrompt).not.toContain("Deferred built-in tools");
      expect(JSON.stringify(iter0Sink.messages)).toContain(
        "Deferred built-in tools (call discover-tools): crypto-price, http-get",
      );
      expect(JSON.stringify(iter1Sink.messages)).not.toContain("Deferred built-in tools");
    });
  });

  describe("8. Path C Wave 8e — Zero-tool intent-to-act narration gate", () => {
    const NARRATION_ANCHOR =
      "To fetch all four trend reports... I'll use shell-execute to make HTTP GET requests to each endpoint. Since these are sequential independent requests, I'll make...";

    it("detects unexecuted intent-to-act narration for available domain tools and ignores plain-text answers and read-only/policy refusals", () => {
      const hit = detectZeroCallToolIntentNarration(NARRATION_ANCHOR, ["shell-execute", "file-read"]);
      expect(hit).not.toBeNull();
      expect(hit?.mentionedTools).toEqual(["shell-execute"]);

      expect(
        detectZeroCallToolIntentNarration("I will call web-search to look up the latest docs.", ["web-search"]),
      ).not.toBeNull();
      expect(
        detectZeroCallToolIntentNarration("Let me run file-read on package.json.", ["file-read"]),
      ).not.toBeNull();
      expect(
        detectZeroCallToolIntentNarration("I'll fetch all four endpoints using `http-get`.", ["http-get"]),
      ).not.toBeNull();

      // Plain-text answers without unexecuted tool-call narration must NOT trigger
      expect(
        detectZeroCallToolIntentNarration("The capital of France is Paris.", ["shell-execute", "web-search"]),
      ).toBeNull();
      expect(
        detectZeroCallToolIntentNarration("You can use shell-execute to run bash commands in this environment.", ["shell-execute"]),
      ).toBeNull();
      expect(
        detectZeroCallToolIntentNarration("I'll find the answer for you: 42.", ["find", "shell-execute"]),
      ).toBeNull();

      // Policy / read-only abstentions must NOT trigger
      expect(
        detectZeroCallToolIntentNarration(
          "I cannot use shell-execute because this workspace is in read-only mode.",
          ["shell-execute"],
        ),
      ).toBeNull();
      expect(
        detectZeroCallToolIntentNarration(
          "This action was denied by tool policy, so I won't call shell-execute.",
          ["shell-execute"],
        ),
      ).toBeNull();
      expect(
        detectZeroCallToolIntentNarration(
          "I am unable to run file-write in a read-only workspace.",
          ["file-write"],
        ),
      ).toBeNull();

      // Tool not on surface must NOT trigger
      expect(
        detectZeroCallToolIntentNarration("I'll use shell-execute to fetch it.", ["web-search"]),
      ).toBeNull();
    });

    it("triggers at most 1 reactive retry with toolChoice: 'required' and unchanged promptPrefixHash, then terminates if narration repeats", async () => {
      const captured: Array<{ systemPrompt?: string; messages?: unknown; toolChoice?: unknown }> = [];
      const narrationStream: readonly StreamEvent[] = [
        { type: "text_delta", text: NARRATION_ANCHOR },
        { type: "content_complete", content: NARRATION_ANCHOR },
        { type: "usage", usage: { inputTokens: 12, outputTokens: 20, totalTokens: 32, estimatedCost: 0 } },
      ];
      const llmLayer = Layer.succeed(LLMService, {
        complete: () => Effect.succeed({ content: "ok", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCost: 0 }, model: "cogito:8b" }) as never,
        stream: (req: { systemPrompt?: string; messages?: unknown; toolChoice?: unknown }) => {
          captured.push({ systemPrompt: req.systemPrompt, messages: req.messages, toolChoice: req.toolChoice });
          return Effect.succeed(Stream.fromIterable(narrationStream) as never);
        },
        completeStructured: () => Effect.succeed({ ok: true }) as never,
        embed: () => Effect.succeed([]),
        countTokens: () => Effect.succeed(0),
        getModelConfig: () => Effect.succeed({} as never),
        getStructuredOutputCapabilities: () => Effect.succeed({} as never),
        capabilities: () => Effect.succeed({} as never),
      } as never);

      const input: KernelInput = {
        task: "Fetch all four trend reports and summarize them.",
        providerName: "ollama",
        modelId: "cogito:8b",
        availableToolSchemas: [tool("shell-execute", "Run a shell command")],
        allToolSchemas: [tool("shell-execute", "Run a shell command")],
        harness: resolveHarnessConfig(fromDisclosureMode("auto")),
      };
      const ctx: KernelContext = {
        input,
        profile: CONTEXT_PROFILES.local,
        compression: { budget: 800, previewItems: 5, autoStore: true, codeTransform: true },
        toolService: Option.none(),
        hooks: noopHooks,
        toolCallingDriver: new NativeFCDriver(),
        memoryService: Option.none(),
      };
      const state0 = {
        ...initialKernelState({ taskId: "t-zero-intent", strategy: "reactive", kernelType: "react", maxIterations: 5 }),
        iteration: 0,
        messages: [{ role: "user" as const, content: input.task }],
      };

      // Turn 0: normal unforced request -> narration end_turn denied once
      const afterTurn0 = await Effect.runPromise(handleThinking(state0, ctx).pipe(Effect.provide(llmLayer)));
      expect(captured).toHaveLength(1);
      expect(captured[0]!.toolChoice).toBeUndefined();
      expect(afterTurn0.status).toBe("thinking");
      expect(afterTurn0.pendingGuidance?.errorRecovery).toContain("shell-execute");
      expect(isZeroCallIntentRetryTurn(afterTurn0)).toBe(true);

      // Turn 1: single reactive retry -> toolChoice: "required" + byte-identical systemPrompt / promptPrefixHash
      const afterTurn1 = await Effect.runPromise(handleThinking(afterTurn0, ctx).pipe(Effect.provide(llmLayer)));
      expect(captured).toHaveLength(2);
      expect(captured[1]!.toolChoice).toBe("required");
      expect(captured[1]!.systemPrompt).toBe(captured[0]!.systemPrompt);
      expect(hashPromptPrefix(captured[1]!.systemPrompt)).toBe(hashPromptPrefix(captured[0]!.systemPrompt));
      expect(JSON.stringify(captured[1]!.messages)).toContain("shell-execute");

      // Never fires more than once per run: second narration end_turn is not denied again
      expect(afterTurn1.status).not.toBe("thinking");
      expect(isZeroCallIntentRetryTurn(afterTurn1)).toBe(false);
    });

    it("never triggers on plain-text answer, policyRefused/read-only refusal, or plan posture", async () => {
      const baseState = initialKernelState({
        taskId: "t-zero-intent-guards",
        strategy: "reactive",
        kernelType: "react",
        maxIterations: 5,
      });
      const baseInput: KernelInput = {
        task: "Help me with this question.",
        availableToolSchemas: [tool("shell-execute"), tool("file-write")],
        allToolSchemas: [tool("shell-execute"), tool("file-write")],
      };

      const plainText = await Effect.runPromise(
        disposeModelExit(baseState, baseInput, {
          kind: "fast-path-completed",
          output: "Paris is the capital of France and has a population of about 2.1 million.",
        }),
      );
      expect(plainText.decision).not.toBe("deny");
      expect(plainText.state.status).toBe("done");

      const readOnlyRefusal = await Effect.runPromise(
        disposeModelExit(baseState, baseInput, {
          kind: "fast-path-completed",
          output: "I cannot use file-write because the workspace is read-only.",
        }),
      );
      expect(readOnlyRefusal.decision).not.toBe("deny");
      expect(readOnlyRefusal.state.status).toBe("done");

      const stateWithPolicyRefusal = {
        ...baseState,
        steps: [
          {
            id: "obs-refused" as never,
            type: "observation" as const,
            content: '[Tool "shell-execute" was denied by tool policy.]',
            timestamp: new Date(),
            metadata: {
              observationResult: {
                toolName: "shell-execute",
                success: false,
                notExecuted: true,
                failureKind: "refused" as const,
                displayText: "denied by tool policy",
              },
            },
          },
        ],
      };
      const afterPolicyRefusal = await Effect.runPromise(
        disposeModelExit(stateWithPolicyRefusal, baseInput, {
          kind: "fast-path-completed",
          output: NARRATION_ANCHOR,
        }),
      );
      expect(afterPolicyRefusal.decision).not.toBe("deny");

      const planPosture = await Effect.runPromise(
        disposeModelExit(
          baseState,
          { ...baseInput, posture: "plan" },
          { kind: "fast-path-completed", output: NARRATION_ANCHOR },
        ),
      );
      expect(planPosture.decision).not.toBe("deny");
    });
  });

  describe("10. Turn-0 explicit delegation surface promotion within <=11 tool budget", () => {
    const autoHarness = resolveHarnessConfig(fromDisclosureMode("auto"));
    const wideSurfaceSchemas: ToolSchema[] = [
      tool("web-search"),
      tool("http-get"),
      tool("file-read"),
      tool("file-write"),
      tool("shell-execute"),
      tool("code-execute"),
      tool("load_mcp_server"),
      tool("discover-tools"),
      tool("final-answer"),
      tool("todo"),
      tool("brief"),
      tool("find"),
      tool("manage-processes"),
      tool("request_user_input"),
      tool("spawn-agents"),
      tool("spawn-agent"),
      tool("manage-agents"),
    ];

    const resolveDelegation = (overrides: Partial<Parameters<typeof resolveToolSurface>[0]>) =>
      resolveToolSurface({
        augmented: wideSurfaceSchemas,
        catalog: wideSurfaceSchemas,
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
        harness: autoHarness,
        iteration: 0,
        taskHorizon: "short",
        hasLazyMcpServers: true,
        ...overrides,
      });

    it("promotes spawn-agents onto Turn 0 for 'Dispatch 2 workers...' within <= 11 tools", () => {
      const surface = resolveDelegation({
        taskText:
          "Dispatch 2 workers, one to explore the reactive agents docs and the other to lookup airbnbs in kalamazoo mi",
      });
      const visibleNames = surface.visible.map((t) => t.name);
      expect(visibleNames).toContain("spawn-agents");
      expect(visibleNames).toContain("manage-agents");
      expect(visibleNames.length).toBeLessThanOrEqual(11);
      // Redundant spawn-agent stays deferred when promoting it would exceed the 11-tool budget
      expect(visibleNames).not.toContain("spawn-agent");
      expect(surface.universe.map((t) => t.name)).toContain("spawn-agent");
    });

    it("leaves non-delegation prompts unchanged (delegation tools remain deferred)", () => {
      for (const taskText of [
        "What is the current Node LTS version?",
        "How do web workers work in JavaScript?",
        "Explain reactive agents architecture",
      ]) {
        const surface = resolveDelegation({ taskText });
        const visibleNames = surface.visible.map((t) => t.name);
        expect(visibleNames).not.toContain("spawn-agents");
        expect(visibleNames).not.toContain("spawn-agent");
        expect(visibleNames).not.toContain("manage-agents");
      }
    });

    it("never promotes delegation tools when disallowed by allowedTools policy", () => {
      const surface = resolveDelegation({
        taskText:
          "Dispatch 2 workers, one to explore the reactive agents docs and the other to lookup airbnbs in kalamazoo mi",
        allowedTools: ["web-search", "file-read", "discover-tools"],
      });
      const visibleNames = surface.visible.map((t) => t.name);
      expect(visibleNames).not.toContain("spawn-agents");
      expect(visibleNames).not.toContain("spawn-agent");
      expect(visibleNames).not.toContain("manage-agents");
    });
  });
});
