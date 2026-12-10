// Run: bun test packages/runtime/tests/subagent/spawn-timeout.test.ts --timeout 30000
//
// `.withDynamicSubAgents({ timeoutMs })` reaches the registered spawn-agent /
// spawn-agents tool definitions (parent and nested children). Unset keeps the
// tools defaults.
import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import { readFileSync } from "node:fs";
import {
  DEFAULT_SPAWN_AGENT_TIMEOUT_MS,
  DEFAULT_SPAWN_AGENTS_TIMEOUT_MS,
  createManageAgentsTool,
  createSpawnAgentTool,
  createSpawnAgentsTool,
} from "@reactive-agents/tools";
import { AgentConfigSchema, agentConfigToBuilder } from "../../src/agent-config.js";
import { ReactiveAgents } from "../../src/builder.js";
import { createDynamicSpawnRegistrations } from "../../src/builder/build-effect/local-agent-tools.js";

const toolsMod = { createSpawnAgentTool, createSpawnAgentsTool, createManageAgentsTool };
const buildSubAgentTask = () => Effect.die("unused");

const timeouts = (timeoutMs?: number) => {
  const regs = createDynamicSpawnRegistrations({
    toolsMod,
    buildSubAgentTask,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  const byName = (n: string) => regs.find((r) => r.def.name === n)?.def.timeoutMs;
  return { agent: byName("spawn-agent"), agents: byName("spawn-agents") };
};

describe("dynamic sub-agent spawn timeout", () => {
  it("timeoutMs sets both spawn tool timeouts", () => {
    expect(timeouts(42_000)).toEqual({ agent: 42_000, agents: 42_000 });
  });

  it("unset keeps the tools defaults", () => {
    expect(timeouts()).toEqual({
      agent: DEFAULT_SPAWN_AGENT_TIMEOUT_MS,
      agents: DEFAULT_SPAWN_AGENTS_TIMEOUT_MS,
    });
  });

  it("round-trips through the agent file and toConfig()", async () => {
    const cfg = Schema.decodeUnknownSync(AgentConfigSchema)(
      { name: "p", provider: "test", dynamicSubAgents: { timeoutMs: 5000 } },
      { onExcessProperty: "error" },
    );
    expect((await agentConfigToBuilder(cfg)).toConfig().dynamicSubAgents).toEqual({ timeoutMs: 5000 });
    expect(
      ReactiveAgents.create().withName("p").withProvider("test").withDynamicSubAgents({ timeoutMs: 7 }).toConfig()
        .dynamicSubAgents,
    ).toEqual({ timeoutMs: 7 });
  });

  it("the build path threads the option to the parent registrations and nested children", () => {
    const dir = new URL("../../src/builder/build-effect/", import.meta.url);
    const reg = readFileSync(new URL("tool-mcp-registrations.ts", dir), "utf8");
    const exec = readFileSync(new URL("sub-agent-executor.ts", dir), "utf8");
    expect(reg).toContain("timeoutMs: spawnTimeoutMs");
    expect(reg).toContain("{ spawnTimeoutMs }");
    expect(exec).toContain("createSpawnAgentTool(allowedModels, childSpawnOptions)");
    expect(exec).toContain("createSpawnAgentsTool(allowedModels, childSpawnOptions)");
  });
});
