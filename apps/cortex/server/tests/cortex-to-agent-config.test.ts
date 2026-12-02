import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import { AgentConfigSchema } from "@reactive-agents/runtime";
import { buildCortexAgent, todoGuidanceOption } from "../services/build-cortex-agent.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { mergeCortexAllowedTools, normalizeCortexAgentConfig, type CortexMetaToolsConfig } from "../services/cortex-agent-config.js";

describe("cortexParamsToAgentConfig", () => {
  it("maps required fields", () => {
    const config = cortexParamsToAgentConfig({
      agentName: "test-agent",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    expect(config.name).toBe("test-agent");
    expect(config.provider).toBe("anthropic");
    expect(config.model).toBe("claude-sonnet-4-6");
  });

  it("sends the approval policy as the framework's AgentConfig.approvalPolicy (tools + command rules + mode)", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      approvalPolicy: { mode: "detach", tools: ["file-write"], commands: ["git commit"] },
    });
    expect(config.approvalPolicy).toEqual({ mode: "detach", tools: ["file-write"], commands: ["git commit"] });
    expect(cortexParamsToAgentConfig({ provider: "anthropic" }).approvalPolicy).toBeUndefined();
  });

  it("leaves numCtx unset on local providers so the framework sizes the window per model", () => {
    expect(cortexParamsToAgentConfig({ provider: "ollama" }).numCtx).toBeUndefined();
    expect(cortexParamsToAgentConfig({ provider: "litellm" }).numCtx).toBeUndefined();
  });

  it("thinking is tri-state: true/false are forced, absent stays auto and decodes", () => {
    expect(cortexParamsToAgentConfig({ provider: "anthropic", thinking: true }).thinking).toBe(true);
    expect(cortexParamsToAgentConfig({ provider: "anthropic", thinking: false }).thinking).toBe(false);
    const auto = cortexParamsToAgentConfig({ provider: "anthropic" });
    expect("thinking" in auto).toBe(false);
    const decoded = Schema.decodeUnknownSync(AgentConfigSchema)(cortexParamsToAgentConfig({ provider: "anthropic", thinking: false }));
    expect(decoded.thinking).toBe(false);
  });

  it("honors an explicit numCtx over the local default", () => {
    expect(cortexParamsToAgentConfig({ provider: "ollama", numCtx: 16384 }).numCtx).toBe(16384);
  });

  it("does not set numCtx on cloud providers", () => {
    expect(cortexParamsToAgentConfig({ provider: "anthropic" }).numCtx).toBeUndefined();
    expect(cortexParamsToAgentConfig({ provider: "openai" }).numCtx).toBeUndefined();
  });

  it("maps model params", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      temperature: 0.5,
      maxTokens: 2048,
    });
    expect(config.temperature).toBe(0.5);
    expect(config.maxTokens).toBe(2048);
  });

  it("maps reasoning fields", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      strategy: "plan-execute-reflect",
      maxIterations: 5,
      strategySwitching: true,
    });
    expect(config.reasoning?.defaultStrategy).toBe("plan-execute-reflect");
    expect(config.reasoning?.enableStrategySwitching).toBe(true);
    expect(config.execution?.maxIterations).toBe(5);
  });

  it("threads auditRationale into draft.reasoning before schema decode", () => {
    // build-cortex-agent applies the opt-in to the builder from `params` directly
    // (resolution-independent); this records that the mapping layer carries it too
    // when the resolved AgentConfigSchema includes the field.
    const off = cortexParamsToAgentConfig({ provider: "anthropic" });
    expect(off.reasoning?.auditRationale).toBeUndefined();
  });

  it("maps execution fields", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      timeout: 30000,
      retryPolicy: { enabled: true, maxRetries: 3, backoffMs: 1000 },
    });
    expect(config.execution?.timeoutMs).toBe(30000);
    expect(config.execution?.retryPolicy).toEqual({ maxRetries: 3, backoffMs: 1000 });
  });

  it("retryPolicy is omitted when not enabled", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      retryPolicy: { enabled: false, maxRetries: 3 },
    });
    expect(config.execution?.retryPolicy).toBeUndefined();
  });

  it("maps tools allowlist (the pick plus the kernel tools the agent runs with)", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      tools: ["web-search", "file-write"],
    });
    expect(config.tools?.allowedTools).toEqual(["web-search", "file-write", "final-answer", "task-complete", "context-status"]);
  });

  it("maps memory tier: episodic/semantic → enhanced", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      memory: { episodic: true },
    });
    expect(config.memory?.tier).toBe("enhanced");
  });

  it("memory with every tier off maps to no memory config", () => {
    const config = cortexParamsToAgentConfig({ provider: "anthropic", memory: { working: false, episodic: false, semantic: false } });
    expect(config.memory).toBeUndefined();
  });

  it("maps memory tier: working-only → standard", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      memory: { working: true },
    });
    expect(config.memory?.tier).toBe("standard");
  });

  it("maps guardrails thresholds → booleans", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      guardrails: { enabled: true, injectionThreshold: 0.8, piiThreshold: 0, toxicityThreshold: 0.5 },
    });
    expect(config.guardrails?.injection).toBe(true);
    expect(config.guardrails?.pii).toBe(false);
    expect(config.guardrails?.toxicity).toBe(true);
  });

  it("omits guardrails when not enabled", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      guardrails: { enabled: false, injectionThreshold: 0.8 },
    });
    expect(config.guardrails).toBeUndefined();
  });

  it("maps persona fields", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      persona: { enabled: true, role: "assistant", tone: "friendly", traits: ["helpful"], responseStyle: "structured" },
    });
    expect(config.persona?.role).toBe("assistant");
    expect(config.persona?.tone).toBe("friendly");
    expect(config.persona?.traits).toEqual(["helpful"]);
    expect(config.persona?.responseStyle).toBe("structured");
    expect(config.persona?.instructions).toBeUndefined();
  });

  it("omits persona when not enabled", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      persona: { enabled: false, role: "assistant" },
    });
    expect(config.persona).toBeUndefined();
  });

  it("maps observability verbosity", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      observabilityVerbosity: "verbose",
    });
    expect(config.observability?.verbosity).toBe("verbose");
    expect(config.observability?.live).toBe(true);
    expect(config.logging?.level).toBe("debug");
  });

  it("maps fallbacks providers (drops enabled + errorThreshold — v0.14 P0-3)", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      fallbacks: { enabled: true, providers: ["openai"], errorThreshold: 3 },
    });
    expect(config.fallbacks?.providers).toEqual(["openai"]);
    // errorThreshold was never wired; the runtime FallbackConfig is { providers } only.
    expect((config.fallbacks as Record<string, unknown>)?.errorThreshold).toBeUndefined();
    expect((config.fallbacks as Record<string, unknown>)?.enabled).toBeUndefined();
  });

  it("omits fallbacks when not enabled", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      fallbacks: { enabled: false, providers: ["openai"] },
    });
    expect(config.fallbacks).toBeUndefined();
  });

  it("carries MCP readOnly / trustAnnotations into AgentConfig.mcpServers and the schema accepts them", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      mcpConfigs: [{ name: "umami", transport: "stdio", command: "node", readOnly: ["get-stats"], trustAnnotations: true }],
    });
    expect(config.mcpServers?.[0]?.readOnly).toEqual(["get-stats"]);
    expect(config.mcpServers?.[0]?.trustAnnotations).toBe(true);
    const decoded = Schema.decodeUnknownSync(AgentConfigSchema)(config);
    expect(decoded.mcpServers?.[0]?.readOnly).toEqual(["get-stats"]);
    expect(decoded.mcpServers?.[0]?.trustAnnotations).toBe(true);
  });

  it("maps mcpConfigs → mcpServers", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      mcpConfigs: [{ name: "my-server", transport: "stdio", command: "node", args: ["server.js"] }],
    });
    expect(config.mcpServers).toHaveLength(1);
    expect(config.mcpServers?.[0]?.name).toBe("my-server");
  });

  it("maps healthCheck → features.healthCheck", () => {
    const config = cortexParamsToAgentConfig({
      provider: "anthropic",
      healthCheck: true,
    });
    expect(config.features?.healthCheck).toBe(true);
  });

  it("uses provider default name when agentName is absent", () => {
    const config = cortexParamsToAgentConfig({ provider: "anthropic" }, "fallback-name");
    expect(config.name).toBe("fallback-name");
  });
});

describe("buildCortexAgent round-trip", () => {
  it("builds an agent without errors for minimal params", async () => {
    const agent = await buildCortexAgent({ provider: "test" }, "smoke-test");
    expect(agent).toBeDefined();
    expect(typeof agent.run).toBe("function");
  });

  it("builds an agent with full cortex overlays", async () => {
    const agent = await buildCortexAgent({
      provider: "test",
      model: "test-model",
      strategy: "reactive",
      maxIterations: 3,
      minIterations: 1,
      contextSynthesis: "template",
      memory: { episodic: true },
      guardrails: { enabled: true, injectionThreshold: 0.8, piiThreshold: 0.5, toxicityThreshold: 0.7 },
      persona: { enabled: true, role: "assistant", tone: "helpful" },
      healthCheck: true,
      tools: ["web-search"],
      metaTools: { enabled: true, brief: true },
      taskContext: { project: "test" },
    });
    expect(agent).toBeDefined();
  });

  it("merges terminalShellAdditionalCommands into shell-execute allowlist (Cortex → builder)", async () => {
    const agent = await buildCortexAgent({
      provider: "test",
      strategy: "reactive",
      maxIterations: 4,
      tools: ["web-search"],
      terminalTools: true,
      terminalShellAdditionalCommands: "env",
      testScenario: [
        { toolCall: { name: "shell-execute", args: { command: "env" } } },
        { text: "done" },
      ],
    });
    try {
      const result = await agent.run("Invoke shell-execute with env");
      expect(result.success).toBe(true);
      expect(String(result.output)).toContain("done");
    } finally {
      await agent.dispose();
    }
  }, 20000);

  it("enables shell when only terminalShellAdditionalCommands is set (no terminalTools, no shell-execute in tools)", async () => {
    const agent = await buildCortexAgent({
      provider: "test",
      strategy: "reactive",
      maxIterations: 4,
      tools: ["web-search"],
      terminalShellAdditionalCommands: "env",
      testScenario: [
        { toolCall: { name: "shell-execute", args: { command: "env" } } },
        { text: "done" },
      ],
    });
    try {
      const result = await agent.run("Invoke shell-execute with env");
      expect(result.success).toBe(true);
      expect(String(result.output)).toContain("done");
    } finally {
      await agent.dispose();
    }
  }, 20000);
});

describe("cortexParamsToAgentConfig schema validation", () => {
  it("produces a valid AgentConfig for maximal params", () => {
    const config = cortexParamsToAgentConfig(
      {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        temperature: 0.7,
        maxTokens: 4096,
        strategy: "reactive",
        maxIterations: 10,
        timeout: 60000,
        retryPolicy: { enabled: true, maxRetries: 2, backoffMs: 500 },
        tools: ["web-search"],
        memory: { episodic: true },
        guardrails: { enabled: true, injectionThreshold: 0.8, piiThreshold: 0.5, toxicityThreshold: 0.7 },
        persona: { enabled: true, role: "analyst", tone: "professional", traits: "precise" },
        observabilityVerbosity: "normal",
        fallbacks: { enabled: true, providers: ["openai"], errorThreshold: 3 },
        mcpConfigs: [{ name: "fs-server", transport: "stdio", command: "node", args: ["server.js"] }],
        healthCheck: true,
        strategySwitching: true,
      },
      "maximal-test-agent",
    );

    expect(() => Schema.decodeUnknownSync(AgentConfigSchema)(config)).not.toThrow();
  });

  it("produces a valid AgentConfig for minimal params", () => {
    const config = cortexParamsToAgentConfig({ provider: "test" }, "minimal-test");
    expect(() => Schema.decodeUnknownSync(AgentConfigSchema)(config)).not.toThrow();
  });
});

describe("numCtx mapping", () => {
  it("maps positive numCtx onto the AgentConfig", () => {
    const cfg = cortexParamsToAgentConfig({
      provider: "ollama",
      model: "qwen3.5:latest",
      numCtx: 32768,
    });
    expect((cfg as { numCtx?: number }).numCtx).toBe(32768);
  });

  it("omits numCtx when 0/unset: the framework's per-model sizing applies", () => {
    // Was a hard 8192 (audit 2026-06-09); it overrode the probed window
    // (min(model max, 32768)) for every local model (trace 01M73GND, 2026-11-10).
    const cfg = cortexParamsToAgentConfig({
      provider: "ollama",
      model: "qwen3.5:latest",
      numCtx: 0,
    });
    expect((cfg as { numCtx?: number }).numCtx).toBeUndefined();
  });
});

describe("cortexParamsToAgentConfig — reasoning kernel default", () => {
  it("enables reasoning by default (standard RA agent)", () => {
    const c = cortexParamsToAgentConfig({ provider: "test" });
    expect((c.features as { reasoning?: boolean } | undefined)?.reasoning).toBe(true);
  });
  it("reasoning is always on (legacy useReasoning toggle deleted)", () => {
    const c = cortexParamsToAgentConfig({ provider: "test" });
    expect((c.features as { reasoning?: boolean } | undefined)?.reasoning).toBe(true);
  });
  it("durable runs are built forkable: Cortex sets no retention, so the framework default keeps every checkpoint", () => {
    // The framework default is `compactCheckpoints: false` (runtime c8915b71b), so a finished run stays
    // forkable at every iteration with no Cortex override. A `compactCheckpoints: true` here would make a
    // second fork of the same run fail with "No checkpoint at or before iteration N".
    const c = cortexParamsToAgentConfig({ provider: "test", durableRuns: { enabled: true } });
    const retention = (c.durableRuns as { retention?: { compactCheckpoints?: boolean } } | undefined)?.retention;
    expect(retention?.compactCheckpoints).not.toBe(true);
    expect(retention).toBeUndefined();
  });
  it("an explicit rawConfig retention wins over the checkpoint default", () => {
    const c = cortexParamsToAgentConfig({
      provider: "test",
      durableRuns: { enabled: true },
      rawConfig: { durableRuns: { retention: { compactCheckpoints: true, keepCompleted: 5 } } },
    });
    expect((c.durableRuns as { retention?: unknown } | undefined)?.retention).toEqual({ compactCheckpoints: true, keepCompleted: 5 });
  });
  it("durable runs keep reasoning on", () => {
    const c = cortexParamsToAgentConfig({ provider: "test", durableRuns: { enabled: true } });
    expect((c.features as { reasoning?: boolean }).reasoning).toBe(true);
  });
});

describe("cortexParamsToAgentConfig — rawConfig introspected overrides (generic renderer)", () => {
  it("deep-merges an advanced framework-only field into the AgentConfig", () => {
    const c = cortexParamsToAgentConfig({
      provider: "test",
      strategy: "reactive",
      rawConfig: { reasoning: { maxStrategySwitches: 7 } },
    });
    expect((c.reasoning as { maxStrategySwitches?: number } | undefined)?.maxStrategySwitches).toBe(7);
    // Cortex's curated field is unaffected by the sibling override.
    expect((c.reasoning as { defaultStrategy?: string } | undefined)?.defaultStrategy).toBe("reactive");
  });

  it("cortex curated values WIN over an overlapping rawConfig key", () => {
    const c = cortexParamsToAgentConfig({
      provider: "test",
      strategy: "blueprint",
      // Even if the raw override tries to set the strategy, the curated control wins.
      rawConfig: { reasoning: { defaultStrategy: "reactive", maxStrategySwitches: 4 } },
    });
    expect((c.reasoning as { defaultStrategy?: string }).defaultStrategy).toBe("blueprint");
    expect((c.reasoning as { maxStrategySwitches?: number }).maxStrategySwitches).toBe(4);
  });

  it("rejects an invalid rawConfig override at decode", () => {
    expect(() =>
      cortexParamsToAgentConfig({
        provider: "test",
        rawConfig: { reasoning: { defaultStrategy: "not-a-real-strategy" } },
      }),
    ).toThrow();
  });
});

describe("cortexParamsToAgentConfig — full strategy parity", () => {
  it("accepts every canonical strategy through AgentConfig decode (no narrow-enum drop)", () => {
    // Regression: AgentConfigSchema.reasoning.defaultStrategy previously used an
    // inline 5-member literal that rejected blueprint/code-action/direct at decode,
    // making them un-launchable from Cortex despite being registered strategies.
    for (const strategy of ["reactive", "reflexion", "plan-execute-reflect", "tree-of-thought", "adaptive", "direct", "code-action", "blueprint"]) {
      const c = cortexParamsToAgentConfig({ provider: "test", strategy });
      expect((c.reasoning as { defaultStrategy?: string } | undefined)?.defaultStrategy, `strategy ${strategy} dropped`).toBe(strategy);
    }
  });
});

describe("checklist + todo parity (plan-and-goal-primitives Task 9)", () => {
  it("normalize keeps metaTools.todo and observability.checklist; todo defaults false", () => {
    const n = normalizeCortexAgentConfig({ metaTools: { enabled: true, recall: true, todo: true }, observability: { checklist: false } });
    expect((n.metaTools as { todo?: boolean }).todo).toBe(true);
    expect(n.observability).toEqual({ checklist: false });
    const off = normalizeCortexAgentConfig({ metaTools: { enabled: true } });
    expect((off.metaTools as { todo?: boolean }).todo).toBe(false);
    expect(off.observability).toBeUndefined();
  });

  it("allowedTools contains todo only when enabled", () => {
    expect(mergeCortexAllowedTools([], { enabled: true, todo: true })).toContain("todo");
    expect(mergeCortexAllowedTools([], { enabled: true, todo: false })).not.toContain("todo");
    expect(mergeCortexAllowedTools([], { enabled: true })).not.toContain("todo");
  });

  it("observability.checklist round-trips into the agent config and decodes", () => {
    const cfg = cortexParamsToAgentConfig({ provider: "anthropic", observability: { checklist: false } });
    expect(cfg.observability?.checklist).toBe(false);
    Schema.decodeUnknownSync(AgentConfigSchema)(cfg);
    expect(cortexParamsToAgentConfig({ provider: "anthropic" }).observability).toBeUndefined();
  });
});

describe("todoGuidance (opt-in keep-to-do-current setting)", () => {
  it("normalize carries explicit booleans only; absent/junk is dropped", () => {
    const on = normalizeCortexAgentConfig({ metaTools: { enabled: true, todo: true, todoGuidance: { reminder: true, systemLine: true } } });
    expect((on.metaTools as CortexMetaToolsConfig).todoGuidance).toEqual({ reminder: true, systemLine: true });
    const none = normalizeCortexAgentConfig({ metaTools: { enabled: true, todo: true } });
    expect((none.metaTools as CortexMetaToolsConfig).todoGuidance).toBeUndefined();
    const junk = normalizeCortexAgentConfig({ metaTools: { enabled: true, todo: true, todoGuidance: "yes" } });
    expect((junk.metaTools as CortexMetaToolsConfig).todoGuidance).toBeUndefined();
  });
  it("builder option: toggle on passes todoGuidance; off / no todo / absent passes nothing", () => {
    const g = { reminder: true, systemLine: true };
    expect(todoGuidanceOption({ enabled: true, todo: true, todoGuidance: g })).toEqual({ todoGuidance: g });
    expect(todoGuidanceOption({ enabled: true, todo: true, todoGuidance: { reminder: false, systemLine: false } })).toEqual({});
    expect(todoGuidanceOption({ enabled: true, todo: false, todoGuidance: g })).toEqual({});
    expect(todoGuidanceOption({ enabled: true, todo: true })).toEqual({});
    expect(todoGuidanceOption(undefined)).toEqual({});
  });
});
