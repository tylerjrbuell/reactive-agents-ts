// Run: bun run repo test packages/runtime/tests/run-config-fabrication-guard.test.ts
//
// GH #656: run-started config (`buildRunConfigSnapshot`) and the in-loop
// fabrication-guard check must share one canonical resolver
// (`resolveFabricationGuardMode`), so traces never record `"off"` while the
// in-loop guard runs in `"block"` mode.
import { describe, expect, it } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import { resolveFabricationGuardMode } from "@reactive-agents/reasoning";
import { ReactiveAgentBuilder } from "../src/builder.js";
import { buildRunConfigSnapshot } from "../src/engine/execute-run-config.js";
import type { ReactiveAgentsConfig } from "../src/types.js";

const BASE_CONFIG: ReactiveAgentsConfig = {
  agentId: "test-agent",
  provider: "test",
  defaultModel: "test-model",
  defaultStrategy: "reactive",
  maxIterations: 4,
  memoryTier: "1",
  enableGuardrails: false,
  enableVerification: false,
  enableCostTracking: false,
  enableAudit: false,
  enableMemory: false,
  enableReactiveIntelligence: false,
};

describe("GH #656: run-started config fabricationGuard matches in-loop resolver", () => {
  it("buildRunConfigSnapshot uses resolveFabricationGuardMode for unset, env, and explicit values", () => {
    const cases: Array<{
      readonly explicit: "off" | "warn" | "block" | undefined;
      readonly env: Record<string, string>;
    }> = [
      { explicit: undefined, env: {} },
      { explicit: undefined, env: { RA_FABRICATION_GUARD: "off" } },
      { explicit: undefined, env: { RA_FABRICATION_GUARD: "warn" } },
      { explicit: undefined, env: { RA_FABRICATION_GUARD: "block" } },
      { explicit: "off", env: { RA_FABRICATION_GUARD: "block" } },
      { explicit: "warn", env: {} },
      { explicit: "block", env: { RA_FABRICATION_GUARD: "off" } },
    ];

    for (const c of cases) {
      const snap = buildRunConfigSnapshot({
        config: { ...BASE_CONFIG, ...(c.explicit !== undefined ? { fabricationGuard: c.explicit } : {}) },
        provider: "test",
        model: "test-model",
        lean: false,
        env: c.env,
      });
      const expected = resolveFabricationGuardMode(c.explicit, c.env);
      expect(snap.mechanisms["fabricationGuard"]).toBe(expected);
    }
  });

  it("recorded AgentStarted config matches actual in-loop behavior on a run", async () => {
    const captured: AgentEvent[] = [];
    const agent = await new ReactiveAgentBuilder()
      .withName("fab-config-parity")
      .withProvider("test")
      .withTestScenario([{ text: "Benchmark showed latency dropped to 42 ms, 50% faster." }])
      .withReasoning({ defaultStrategy: "reactive", enableStrategySwitching: false })
      .withMaxIterations(3)
      .build();

    try {
      const unsub = await agent.subscribe((ev) => {
        captured.push(ev);
      });
      try {
        const result = await agent.run("Give me before/after benchmark numbers for the cache.");
        const started = captured.find(
          (e): e is Extract<AgentEvent, { _tag: "AgentStarted" }> => e._tag === "AgentStarted",
        );
        const expectedMode = resolveFabricationGuardMode(undefined);
        const mechanisms = started?.config?.mechanisms as Record<string, unknown> | undefined;
        expect(mechanisms?.["fabricationGuard"]).toBe(expectedMode);
        // When default is "block", the fabricated benchmark is actually blocked in-loop.
        if (expectedMode === "block") {
          expect(result.success).toBe(false);
        }
      } finally {
        unsub();
      }
    } finally {
      await agent.dispose();
    }
  }, 30_000);
});
