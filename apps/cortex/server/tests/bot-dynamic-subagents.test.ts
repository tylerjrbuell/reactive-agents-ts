// Run: bun run repo test apps/cortex/server/tests/bot-dynamic-subagents.test.ts
//
// Dynamic subagents for Bots: enabled in AgentConfig (both gateway runs and Bot Home Chat)
// whenever a Bot has `role === "orchestrator"` OR explicit `dynamicSubAgents: true`,
// persisted through `services/autonomics.ts` and exposed in `update_autonomic` chat parity.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { getGatewayAgent } from "../db/queries.js";
import { createAutonomic, updateAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { updateBotTeam } from "../services/fleet-team.js";
import { buildBotHomeChatConfig } from "../services/bot-home-chat.js";
import { gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { chatToolParams } from "../services/chat-tool-params.js";
import { makeCortexChatTool } from "../ops/cortex-chat-tool.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

function noopGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
  };
}

describe("Bot dynamicSubAgents wiring & parity", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
  });

  afterEach(() => {
    db.close();
  });

  it("enables dynamicSubAgents in gateway AgentConfig and Home Chat when role === 'orchestrator'", async () => {
    const gw = noopGateway();
    const created = await createAutonomic(db, gw, {
      id: "lead-bot",
      name: "Lead Bot",
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      toolPosture: "auto",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect((created.entry as { dynamicSubAgents?: boolean }).dynamicSubAgents).toBe(false);

    const teamRes = updateBotTeam(db, "lead-bot", { role: "orchestrator" });
    expect(teamRes.ok).toBe(true);

    const row = getGatewayAgent(db, "lead-bot")!;
    const rawConfig = JSON.parse(row.config) as Record<string, unknown>;

    const buildParams = gatewayConfigToBuildParams({
      agentId: row.agent_id,
      name: row.name,
      config: rawConfig,
      mcpConfigs: [],
    });
    expect(buildParams.dynamicSubAgents).toEqual({ enabled: true });

    const agentCfg = cortexParamsToAgentConfig(buildParams);
    expect(agentCfg.dynamicSubAgents).toBeDefined();
    expect(agentCfg.tools?.allowedTools).toContain("spawn-agent");
    expect(agentCfg.tools?.allowedTools).toContain("manage-agents");

    const homeCfg = buildBotHomeChatConfig(row);
    expect(homeCfg.dynamicSubAgents).toEqual({ enabled: true });
    const toolParams = chatToolParams(homeCfg, true, []);
    expect(toolParams.dynamicSubAgents).toEqual({ enabled: true });
  });

  it("persists explicit dynamicSubAgents: true/false through updateAutonomic and update_autonomic chat tool", async () => {
    const gw = noopGateway();
    const created = await createAutonomic(db, gw, {
      id: "worker-bot",
      name: "Worker Bot",
      provider: "anthropic",
      dynamicSubAgents: true,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect((created.entry as { dynamicSubAgents?: boolean }).dynamicSubAgents).toBe(true);

    const row = getGatewayAgent(db, "worker-bot")!;
    const homeCfg = buildBotHomeChatConfig(row);
    expect(homeCfg.dynamicSubAgents).toEqual({ enabled: true });

    const updated = await updateAutonomic(db, gw, "worker-bot", { dynamicSubAgents: false });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect((updated.entry as { dynamicSubAgents?: boolean }).dynamicSubAgents).toBe(false);

    const { deps, close } = makeTestCortexOpDeps({ db, gateway: gw });
    try {
      const cortex = makeCortexChatTool(deps, { posture: "auto" });
      const toolRes = (await Effect.runPromise(
        cortex.handler({ op: "autonomic.update", input: { botId: "worker-bot", patch: { dynamicSubAgents: true } } }),
      )) as { bot: { dynamicSubAgents?: boolean } };
      expect(toolRes.bot.dynamicSubAgents).toBe(true);
    } finally {
      close();
    }
  });
});
