import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { budgetsRouter } from "../api/budgets.js";
import { durableApprovals } from "../services/durable-approvals.js";
import {
  CORTEX_RESOURCE_NAMES,
  installResourceEventEmitter,
  type CortexResourceName,
} from "../services/resource-events.js";

const emitted: { resource: CortexResourceName; action?: string | undefined; id?: string | undefined }[] = [];

afterEach(() => {
  installResourceEventEmitter(null);
  emitted.length = 0;
});

describe("cortex.resource.changed push emissions for approvals, interactions, and budgets", () => {
  it("registers approvals, interactions, and budgets in CORTEX_RESOURCE_NAMES", () => {
    expect(CORTEX_RESOURCE_NAMES).toContain("approvals");
    expect(CORTEX_RESOURCE_NAMES).toContain("interactions");
    expect(CORTEX_RESOURCE_NAMES).toContain("budgets");
  });

  it("emits approvals and interactions invalidations when durableApprovals registers and finalizes", async () => {
    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });

    durableApprovals.register({
      agentId: "agent-test",
      durableRunId: "dur-push-1",
      startedAt: Date.now(),
      owner: {
        kind: "chat",
        sessionId: "sess-1",
        gate: { gateId: "g-1", toolName: "shell-execute", args: { cmd: "ls" } },
        decide: async () => ({ ok: true }),
      },
    });
    expect(emitted.some((e) => e.resource === "approvals" && e.id === "dur-push-1")).toBe(true);
    expect(emitted.some((e) => e.resource === "interactions" && e.id === "dur-push-1")).toBe(true);

    emitted.length = 0;
    await durableApprovals.finalize("dur-push-1");
    expect(emitted.some((e) => e.resource === "approvals" && e.action === "finalized" && e.id === "dur-push-1")).toBe(true);
    expect(emitted.some((e) => e.resource === "interactions" && e.action === "finalized" && e.id === "dur-push-1")).toBe(true);
  });

  it("emits budgets invalidations on POST, PATCH, and DELETE /api/budgets", async () => {
    const db = new Database(":memory:");
    applySchema(db);
    const app = budgetsRouter(db);

    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });

    const createdRes = await app.handle(
      new Request("http://localhost/api/budgets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "global", period: "day", limitUsd: 5 }),
      }),
    );
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as { id: string };
    expect(emitted.some((e) => e.resource === "budgets" && e.action === "created" && e.id === created.id)).toBe(true);

    emitted.length = 0;
    const patchRes = await app.handle(
      new Request(`http://localhost/api/budgets/${created.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limitUsd: 10 }),
      }),
    );
    expect(patchRes.status).toBe(200);
    expect(emitted.some((e) => e.resource === "budgets" && e.action === "updated" && e.id === created.id)).toBe(true);

    emitted.length = 0;
    const delRes = await app.handle(
      new Request(`http://localhost/api/budgets/${created.id}`, { method: "DELETE" }),
    );
    expect(delRes.status).toBe(200);
    expect(emitted.some((e) => e.resource === "budgets" && e.action === "deleted" && e.id === created.id)).toBe(true);

    db.close();
  });
});
