import { describe, expect, it } from "bun:test";
import { Effect, ParseResult } from "effect";
import {
  ReactiveAgents,
  compileBuilderToAgentConfig,
  agentConfigToBuilder,
  buildLightRuntimeConfig,
  FULL_RUNTIME_PROFILE,
  LIGHT_RUNTIME_PROFILE,
  RUNTIME_PROFILES,
} from "../src/index.js";
import type { BuilderStateForSerialization } from "../src/builder/to-config.js";
import { serializeBuilder } from "../src/builder/to-config.js";
import { asBuilderState } from "../src/builder/withers/_state.js";

describe("compileBuilderToAgentConfig (§6.10 canonical Effect.Schema AST)", () => {
  it("compiles fluent builder state into a validated canonical AgentConfig", async () => {
    const builder = ReactiveAgents.create()
      .withName("slice1-agent")
      .withProvider("test")
      .withModel("test-model")
      .withSystemPrompt("You are concise.")
      .withReasoning({ defaultStrategy: "reactive", maxIterations: 6 })
      .withTools({ builtins: ["file-read"], maxCallsPerTool: { "file-read": 3 } })
      .withMemory("1");

    const state = asBuilderState(builder);
    const compiled = await Effect.runPromise(compileBuilderToAgentConfig(state));

    expect(compiled).toEqual(serializeBuilder(state));
    expect(compiled.name).toBe("slice1-agent");
    expect(compiled.provider).toBe("test");
    expect(compiled.model).toBe("test-model");
    expect(compiled.systemPrompt).toBe("You are concise.");
    expect(compiled.reasoning?.defaultStrategy).toBe("reactive");
    expect(compiled.tools?.maxCallsPerTool).toEqual({ "file-read": 3 });
    expect(compiled.memory?.tier).toBe("standard");

    // Ensure internal AgentConfig stays free of Open Agent Spec 26.1.2 envelope fields
    expect("specVersion" in compiled).toBe(false);
    expect("openAgentSpec" in compiled).toBe(false);
  });

  it("round-trips cleanly through agentConfigToBuilder -> compileBuilderToAgentConfig", async () => {
    const builder = ReactiveAgents.create()
      .withName("roundtrip-agent")
      .withProvider("anthropic")
      .withModel("claude-sonnet-4-6")
      .withMaxIterations(7)
      .withGuardrails({ injection: true, pii: false })
      .withObservability({ verbosity: "minimal" });

    const first = await Effect.runPromise(
      compileBuilderToAgentConfig(asBuilderState(builder)),
    );
    const rebuilt = await agentConfigToBuilder(first);
    const second = await Effect.runPromise(
      compileBuilderToAgentConfig(asBuilderState(rebuilt)),
    );

    expect(second).toEqual(first);
  });

  it("rejects invalid provider with ParseResult.ParseError via Effect.flip", async () => {
    const builder = ReactiveAgents.create()
      .withName("invalid-provider")
      .withProvider("test");
    const state: BuilderStateForSerialization = {
      ...asBuilderState(builder),
      _provider: "custom",
    };

    const err = await Effect.runPromise(
      Effect.flip(compileBuilderToAgentConfig(state)),
    );

    expect(ParseResult.isParseError(err)).toBe(true);
  });

  it("rejects invalid field types with ParseResult.ParseError via Effect.flip", async () => {
    const builder = ReactiveAgents.create()
      .withName("invalid-field")
      .withProvider("test");
    const state: BuilderStateForSerialization = { ...asBuilderState(builder) };
    Reflect.set(state, "_temperature", "not-a-number");

    const err = await Effect.runPromise(
      Effect.flip(compileBuilderToAgentConfig(state)),
    );

    expect(ParseResult.isParseError(err)).toBe(true);
  });
});

describe("light runtime profile derivation", () => {
  it("exposes immutable full and light runtime profile descriptors", () => {
    expect(RUNTIME_PROFILES.full).toBe(FULL_RUNTIME_PROFILE);
    expect(RUNTIME_PROFILES.light).toBe(LIGHT_RUNTIME_PROFILE);
    expect(FULL_RUNTIME_PROFILE.id).toBe("full");
    expect(LIGHT_RUNTIME_PROFILE.id).toBe("light");
    expect(LIGHT_RUNTIME_PROFILE.defaultMaxIterations).toBe(4);
    expect(LIGHT_RUNTIME_PROFILE.memoryTier).toBe("1");
    expect(LIGHT_RUNTIME_PROFILE.fixedOverrides).toEqual({
      enableVerification: false,
      enableAudit: false,
      enableKillSwitch: false,
      enableBehavioralContracts: false,
      enableSelfImprovement: false,
      adaptiveToolFiltering: false,
      enableExperienceLearning: false,
      enableMemoryConsolidation: false,
    });
  });

  it("buildLightRuntimeConfig matches LIGHT_RUNTIME_PROFILE defaults and fixed overrides", () => {
    const config = buildLightRuntimeConfig({
      agentId: "sub-test-1",
      provider: "test",
      agentDisplayName: "researcher",
    });

    expect(config.agentId).toBe("sub-test-1");
    expect(config.agentDisplayName).toBe("researcher");
    expect(config.memoryTier).toBe(LIGHT_RUNTIME_PROFILE.memoryTier);
    expect(config.maxIterations).toBe(LIGHT_RUNTIME_PROFILE.defaultMaxIterations);
    expect(config.enableVerification).toBe(LIGHT_RUNTIME_PROFILE.fixedOverrides.enableVerification);
    expect(config.enableAudit).toBe(LIGHT_RUNTIME_PROFILE.fixedOverrides.enableAudit);
    expect(config.enableKillSwitch).toBe(LIGHT_RUNTIME_PROFILE.fixedOverrides.enableKillSwitch);
    expect(config.enableBehavioralContracts).toBe(
      LIGHT_RUNTIME_PROFILE.fixedOverrides.enableBehavioralContracts,
    );
    expect(config.enableSelfImprovement).toBe(
      LIGHT_RUNTIME_PROFILE.fixedOverrides.enableSelfImprovement,
    );
    expect(config.adaptiveToolFiltering).toBe(
      LIGHT_RUNTIME_PROFILE.fixedOverrides.adaptiveToolFiltering,
    );
    expect(config.enableExperienceLearning).toBe(
      LIGHT_RUNTIME_PROFILE.fixedOverrides.enableExperienceLearning,
    );
    expect(config.enableMemoryConsolidation).toBe(
      LIGHT_RUNTIME_PROFILE.fixedOverrides.enableMemoryConsolidation,
    );

    // Parent-toggleable capabilities default to false
    expect(config.enableGuardrails).toBe(false);
    expect(config.enableCostTracking).toBe(false);
    expect(config.enableMemory).toBe(false);
  });

  it("preserves parent-toggleable and cross-cutting inheritance fields on the light profile", () => {
    const config = buildLightRuntimeConfig({
      agentId: "sub-test-2",
      provider: "test",
      maxIterations: 9,
      enableGuardrails: true,
      enableCostTracking: true,
      enableMemory: true,
      allowedTools: ["file-read"],
      maxCallsPerTool: { "file-read": 2 },
      fabricationGuard: "block",
      grounding: { mode: "warn", tolerance: 0.05 },
      budgetLimits: { tokenLimit: 5000, costLimit: 0.25 },
    });

    expect(config.maxIterations).toBe(9);
    expect(config.enableGuardrails).toBe(true);
    expect(config.enableCostTracking).toBe(true);
    expect(config.enableMemory).toBe(true);
    expect(config.allowedTools).toEqual(["file-read"]);
    expect(config.maxCallsPerTool).toEqual({ "file-read": 2 });
    expect(config.fabricationGuard).toBe("block");
    expect(config.grounding).toEqual({ mode: "warn", tolerance: 0.05 });
    expect(config.budgetLimits).toEqual({ tokenLimit: 5000, costLimit: 0.25 });
  });
});
