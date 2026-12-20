import { describe, expect, it } from "bun:test";
import { CORTEX_DEFAULT_MAX_ITERATIONS } from "../services/cortex-agent-config.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { CHAT_DEFAULT_MAX_ITERATIONS } from "../services/chat-session-service.js";
import { launchParamsToBuildParams } from "../services/runner-service.js";
import { gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";
import { UTILITY_AGENT_PARAMS } from "../services/utility-agent.js";

describe("unified Cortex default maxIterations", () => {
  it("shares a single generous default constant across Cortex server services", () => {
    expect(CORTEX_DEFAULT_MAX_ITERATIONS).toBe(25);
    expect(CHAT_DEFAULT_MAX_ITERATIONS).toBe(CORTEX_DEFAULT_MAX_ITERATIONS);
  });

  it("applies the unified default when maxIterations is omitted or 0 in cortexParamsToAgentConfig", () => {
    const omitted = cortexParamsToAgentConfig({ provider: "anthropic" });
    expect(omitted.execution?.maxIterations).toBe(25);

    const zero = cortexParamsToAgentConfig({ provider: "ollama", maxIterations: 0 });
    expect(zero.execution?.maxIterations).toBe(25);
  });

  it("applies the unified default across Lab/Desk runner and Gateway builds when omitted", () => {
    const runnerBuild = launchParamsToBuildParams(
      { prompt: "hello" },
      "anthropic",
      [],
    );
    expect(cortexParamsToAgentConfig(runnerBuild).execution?.maxIterations).toBe(25);

    const gatewayBuild = gatewayConfigToBuildParams({
      agentId: "g1",
      name: "gw",
      config: { provider: "anthropic" },
      mcpConfigs: [],
    });
    expect(cortexParamsToAgentConfig(gatewayBuild).execution?.maxIterations).toBe(25);
  });

  it("preserves explicit maxIterations values everywhere (never overwrites user caps or utility agents)", () => {
    expect(cortexParamsToAgentConfig({ provider: "anthropic", maxIterations: 7 }).execution?.maxIterations).toBe(7);
    expect(cortexParamsToAgentConfig({ provider: "anthropic", maxIterations: 60 }).execution?.maxIterations).toBe(60);
    expect(cortexParamsToAgentConfig({ provider: "anthropic", ...UTILITY_AGENT_PARAMS }).execution?.maxIterations).toBe(1);
  });

  it("preserves explicit rawConfig.execution.maxIterations when params.maxIterations is omitted", () => {
    const cfg = cortexParamsToAgentConfig({
      provider: "anthropic",
      rawConfig: { execution: { maxIterations: 42 } },
    });
    expect(cfg.execution?.maxIterations).toBe(42);
  });
});
