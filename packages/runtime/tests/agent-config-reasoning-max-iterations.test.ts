// Run: bun test packages/runtime/tests/agent-config-reasoning-max-iterations.test.ts --timeout 15000
//
// Pins "same API" for the iteration cap: `createAgent({ reasoning: { maxIterations } })`
// is accepted and behaves like the builder's `.withReasoning({ maxIterations })`.
// Before the fix the AgentConfig reasoning schema had no `maxIterations` key, so
// the declarative form was a type error and an exact decode rejected it.
//
// Effective cap = the builder's `_maxIterations`, which `toConfig()` emits as
// `execution.maxIterations`. Precedence when a config sets both
// `reasoning.maxIterations` and `execution.maxIterations`: the execution value
// wins (it maps to `.withMaxIterations()`, applied after `.withReasoning()`).
import { describe, expect, it } from "bun:test";
import { Schema } from "effect";
import {
  AgentConfigSchema,
  agentConfigToBuilder,
  agentConfigToJSON,
  type AgentConfig,
} from "../src/agent-config.js";
import { agentConfigToBuilderCalls } from "../src/builder/config-calls.js";
import { agentConfigToSource } from "../src/builder/config-source.js";
import { ReactiveAgents } from "../src/builder.js";

const exactDecode = (input: unknown): AgentConfig =>
  Schema.decodeUnknownSync(AgentConfigSchema)(input, { errors: "all", onExcessProperty: "error" });

const reasoningCapConfig: AgentConfig = {
  name: "cap-config",
  provider: "anthropic",
  reasoning: { maxIterations: 7 },
};

describe("AgentConfig reasoning.maxIterations", () => {
  it("the exact decode createAgent uses accepts reasoning.maxIterations", () => {
    const decoded = exactDecode(reasoningCapConfig);
    expect(decoded.reasoning?.maxIterations).toBe(7);
  });

  it("config path sets the same effective cap as .withReasoning({ maxIterations })", async () => {
    const fromConfig = (await agentConfigToBuilder(reasoningCapConfig)).toConfig();
    const fromBuilder = ReactiveAgents.create()
      .withName("cap-config")
      .withProvider("anthropic")
      .withReasoning({ maxIterations: 7 })
      .toConfig();
    expect(fromConfig.execution?.maxIterations).toBe(7);
    expect(fromConfig.execution?.maxIterations).toBe(fromBuilder.execution?.maxIterations);
    expect(fromConfig.reasoning?.maxIterations).toBe(7);
    expect(fromConfig.reasoning?.maxIterations).toBe(fromBuilder.reasoning?.maxIterations);
  });

  it("maps to .withReasoning({ maxIterations }) and agentConfigToSource prints it", () => {
    const calls = agentConfigToBuilderCalls(reasoningCapConfig);
    const reasoningCall = calls.find((c) => c.method === "withReasoning");
    expect(reasoningCall?.args[0]).toEqual({ maxIterations: 7 });
    const source = agentConfigToSource(reasoningCapConfig, { build: false });
    expect(source).toContain(".withReasoning({ maxIterations: 7 })");
  });

  it("round-trips: toConfig() output re-decodes and rebuilds to the same config", async () => {
    const out = (await agentConfigToBuilder(reasoningCapConfig)).toConfig();
    expect(() => exactDecode(out)).not.toThrow();
    const again = (await agentConfigToBuilder(exactDecode(out))).toConfig();
    expect(again.reasoning?.maxIterations).toBe(7);
    expect(again.execution?.maxIterations).toBe(7);
    expect(agentConfigToJSON(again)).toBe(agentConfigToJSON(out));
  });

  it("when both are set, execution.maxIterations wins (documented precedence)", async () => {
    const both: AgentConfig = {
      name: "cap-both",
      provider: "anthropic",
      reasoning: { maxIterations: 7 },
      execution: { maxIterations: 12 },
    };
    const calls = agentConfigToBuilderCalls(both).map((c) => c.method);
    expect(calls.indexOf("withReasoning")).toBeLessThan(calls.indexOf("withMaxIterations"));
    const out = (await agentConfigToBuilder(both)).toConfig();
    expect(out.execution?.maxIterations).toBe(12);
    // The reasoning value is kept as declared, so the config still round-trips.
    expect(out.reasoning?.maxIterations).toBe(7);
  });
});
