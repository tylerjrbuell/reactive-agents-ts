import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import type { AutonomicsGateway } from "../services/autonomics.js";
import {
  scaffoldAutomationBot,
  validateAutomationReadiness,
} from "../services/automation-scaffold.js";
import { createTrigger } from "../services/triggers.js";
import { getCortexOp, getCortexOpByMcpName } from "../ops/registry.js";
import {
  CORTEX_MCP_READ_TOOLS,
  CORTEX_MCP_WRITE_TOOLS,
} from "../services/external-mcp-server.js";

function stubGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}-1`, agentId }),
  };
}

describe("automation-scaffold & ops registry parity", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
  });

  afterEach(() => {
    db.close();
  });

  test("scaffoldAutomationBot creates a 7-standard bot + trigger with passing readiness and 0-token dry-run", async () => {
    const res = await scaffoldAutomationBot(db, stubGateway(), {
      blueprintId: "ci-failure-responder",
      overrides: {
        id: "ci-triage-bot",
        name: "CI Triage Bot",
        precheckCommand: "printf ok",
        workspaceOverride: "/tmp/repo",
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.botId).toBe("ci-triage-bot");
    expect(res.triggers).toHaveLength(1);
    const t = res.triggers[0]!;
    expect(t.flowControl.precheckCommand).toBe("printf ok");
    expect(t.config.workspaceOverride).toBe("/tmp/repo");
    expect(t.config.runContext).toBe("new-thread");
    expect(t.config.delivery?.target).toBe("home-chat");
    expect(res.readiness.ready).toBe(true);
    expect(res.readiness.errors).toEqual([]);
    expect(res.readiness.warnings).toEqual([]);
    expect(res.dryRun?.tokensUsed).toBe(0);
    expect(res.dryRun?.matched).toBe(true);

    const validated = await validateAutomationReadiness(db, stubGateway(), "ci-triage-bot");
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(validated.ready).toBe(true);
      expect(validated.triggerCount).toBe(1);
    }
  });

  test("validateAutomationReadiness warns on half-baked trigger configurations", async () => {
    const scaffolded = await scaffoldAutomationBot(db, stubGateway(), {
      blueprintId: "scheduled-digest-monitor",
      overrides: { id: "digest-bot" },
    });
    expect(scaffolded.ok).toBe(true);

    await Effect.runPromise(
      createTrigger(db, {
        autonomicId: "digest-bot",
        name: "Half-baked webhook",
        kind: "webhook",
        config: { webhook: { allowUnsigned: true } },
        flowControl: { precheckEnabled: false },
        promptTemplate: "Handle webhook",
      }),
    );

    const report = await validateAutomationReadiness(db, stubGateway(), "digest-bot");
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.ready).toBe(true);
      expect(report.warnings.some((w) => w.code === "precheck-disabled")).toBe(true);
      expect(report.warnings.some((w) => w.code === "missing-dedupe-key")).toBe(true);
    }
  });

  test("exposes autonomic.scaffold and autonomic.validate in CortexOps & External MCP", () => {
    expect(getCortexOp("autonomic.scaffold")?.mcpName).toBe("cortex_scaffold_automation_bot");
    expect(getCortexOp("autonomic.validate")?.mcpName).toBe("cortex_validate_automation_readiness");
    expect(getCortexOpByMcpName("cortex_scaffold_automation_bot")?.effect).toBe("write");
    expect(getCortexOpByMcpName("cortex_validate_automation_readiness")?.effect).toBe("read");
    expect(CORTEX_MCP_WRITE_TOOLS).toContain("cortex_scaffold_automation_bot");
    expect(CORTEX_MCP_READ_TOOLS).toContain("cortex_validate_automation_readiness");
  });
});
