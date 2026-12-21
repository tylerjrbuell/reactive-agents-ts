import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { getGatewayAgent } from "../db/queries.js";
import {
  createAutonomic,
  listAutonomics,
  updateAutonomic,
  type AutonomicsGateway,
} from "../services/autonomics.js";
import { autonomicsRouter } from "../api/autonomics.js";
import {
  installResourceEventEmitter,
  type CortexResourceName,
} from "../services/resource-events.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function makeGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async () => ({ runId: "run-1", agentId: "pr-bot" }),
  };
}

describe("Per-bot MCP / connector channel bindings", () => {
  it("persists mcpServerIds in cortex_agents.config and surfaces them on list/update", async () => {
    const db = makeDb();
    const gw = makeGateway();

    const created = await createAutonomic(db, gw, {
      id: "pr-bot",
      name: "PR Reviewer",
      provider: "anthropic",
      mcpServerIds: ["srv-github", "srv-github", " srv-linear "],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.entry.mcpServerIds).toEqual(["srv-github", "srv-linear"]);

    // Persisted in cortex_agents.config so gateway-process-manager reads it directly
    const row = getGatewayAgent(db, "pr-bot");
    expect(row).not.toBeNull();
    const storedConfig = JSON.parse(row!.config) as { mcpServerIds?: string[] };
    expect(storedConfig.mcpServerIds).toEqual(["srv-github", "srv-linear"]);

    const updated = await updateAutonomic(db, gw, "pr-bot", {
      mcpServerIds: ["srv-slack"],
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.entry.mcpServerIds).toEqual(["srv-slack"]);

    // Rejects malformed non-array values
    const bad = await updateAutonomic(db, gw, "pr-bot", {
      mcpServerIds: "srv-slack",
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.status).toBe(400);

    const listed = await listAutonomics(db, gw);
    const bot = listed.autonomics.find((a) => a.id === "pr-bot");
    expect(bot?.mcpServerIds).toEqual(["srv-slack"]);
    db.close();
  });

  it("PATCH /api/autonomics/:id updates mcpServerIds and emits cortex.resource.changed", async () => {
    const db = makeDb();
    const gw = makeGateway();
    await createAutonomic(db, gw, {
      id: "triage-bot",
      name: "Triage Bot",
      provider: "anthropic",
    });

    const events: Array<{ resource: CortexResourceName; action: string | undefined; id: string | undefined }> = [];
    installResourceEventEmitter((resource, action, id) => events.push({ resource, action, id }));
    try {
      const app = autonomicsRouter(db, gw);
      const res = await app.handle(
        new Request("http://localhost/api/autonomics/triage-bot", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mcpServerIds: ["srv-github", "srv-notion"] }),
        }),
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as { autonomic: { mcpServerIds: string[] } };
      expect(json.autonomic.mcpServerIds).toEqual(["srv-github", "srv-notion"]);
      expect(
        events.some(
          (e) =>
            e.resource === "autonomics" &&
            e.action === "update" &&
            e.id === "triage-bot",
        ),
      ).toBe(true);
    } finally {
      installResourceEventEmitter(null);
      db.close();
    }
  });
});
