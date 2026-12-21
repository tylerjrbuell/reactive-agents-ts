// Run: bun run repo test apps/cortex/server/tests/bot-workers.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { getChatSession, getChatTurns } from "../db/chat-queries.js";
import { createAutonomic, listAutonomics, type AutonomicsGateway } from "../services/autonomics.js";
import {
  deleteBotWorker,
  listBotWorkers,
  messageBotWorker,
  resumeBotWorker,
  spawnBotWorker,
  stopBotWorker,
} from "../services/bot-workers.js";
import { autonomicsRouter } from "../api/autonomics.js";
import {
  AUTONOMICS_TOOL_NAMES,
  makeAutonomicsChatTools,
} from "../services/autonomics-chat-tools.js";
import { installResourceEventEmitter } from "../services/resource-events.js";

function createFakeGateway(): AutonomicsGateway {
  const running = new Set<string>();
  return {
    listProcesses: () => [...running].map((agentId) => ({ agentId, running: true, lastFiredAt: null })),
    startProcess: (agentId) => {
      running.add(agentId);
    },
    stopProcess: (agentId) => {
      running.delete(agentId);
    },
    agentRemoved: (agentId) => {
      running.delete(agentId);
    },
    triggerNow: async (agentId) => ({ runId: `run-${agentId}-1`, agentId }),
  };
}

describe("bot-workers service (Item 179)", () => {
  let db: Database;
  let gw: AutonomicsGateway;

  beforeEach(async () => {
    db = new Database(":memory:");
    applySchema(db);
    gw = createFakeGateway();
    await createAutonomic(db, gw, {
      id: "alpha-bot",
      name: "Alpha Bot",
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      toolPosture: "explicit",
    });
    await createAutonomic(db, gw, {
      id: "reader-bot",
      name: "Reader Bot",
      provider: "ollama",
      model: "qwen3:8b",
      toolPosture: "read-only",
    });
  });

  afterEach(() => {
    installResourceEventEmitter(null);
    db.close();
  });

  it("spawns a worker with a dedicated chat session, lists, stops, resumes, and deletes it", () => {
    const res = spawnBotWorker(db, "alpha-bot", {
      name: "PR Reviewer",
      slug: "pr-reviewer",
      toolPosture: "read-only",
      budgetCapUsd: 0.25,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.worker.parentBotId).toBe("alpha-bot");
    expect(res.worker.slug).toBe("pr-reviewer");
    expect(res.worker.name).toBe("PR Reviewer");
    expect(res.worker.provider).toBe("anthropic");
    expect(res.worker.model).toBe("claude-sonnet-4-20250514");
    expect(res.worker.toolPosture).toBe("read-only");
    expect(res.worker.budgetCapUsd).toBe(0.25);
    expect(res.worker.costUsd).toBe(0);
    expect(res.worker.status).toBe("idle");

    // Dedicated chat session auto-provisioned
    const session = getChatSession(db, res.worker.sessionId);
    expect(session).not.toBeNull();
    expect(session?.agentConfig.isBotWorkerChat).toBe(true);
    expect(session?.agentConfig.parentBotId).toBe("alpha-bot");
    expect(session?.agentConfig.workerId).toBe(res.worker.id);
    expect(session?.agentConfig.toolPosture).toBe("read-only");

    // List returns the worker
    const listed = listBotWorkers(db, "alpha-bot");
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.workers.length).toBe(1);
      expect(listed.workers[0]?.id).toBe(res.worker.id);
    }

    // Stop transitions status to stopped
    const stopped = stopBotWorker(db, "alpha-bot", res.worker.id);
    expect(stopped.ok).toBe(true);
    if (stopped.ok) {
      expect(stopped.worker.status).toBe("stopped");
    }

    // Resume transitions status back to idle
    const resumed = resumeBotWorker(db, "alpha-bot", res.worker.id);
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.worker.status).toBe("idle");
    }

    // Delete removes worker and its dedicated chat session
    const deleted = deleteBotWorker(db, "alpha-bot", res.worker.id);
    expect(deleted.ok).toBe(true);
    const afterList = listBotWorkers(db, "alpha-bot");
    expect(afterList.ok && afterList.workers.length === 0).toBe(true);
    expect(getChatSession(db, res.worker.sessionId)).toBeNull();
  });

  it("enforces fail-closed monotonic child <= parent toolPosture narrowing", () => {
    // explicit parent cannot spawn auto child
    const escalatedFromExplicit = spawnBotWorker(db, "alpha-bot", {
      name: "Too Broad",
      toolPosture: "auto",
    });
    expect(escalatedFromExplicit.ok).toBe(false);
    if (!escalatedFromExplicit.ok) {
      expect(escalatedFromExplicit.status).toBe(400);
      expect(escalatedFromExplicit.code).toBe("posture-escalation-rejected");
    }

    // read-only parent cannot spawn explicit child
    const escalatedFromReadOnly = spawnBotWorker(db, "reader-bot", {
      name: "Also Too Broad",
      toolPosture: "explicit",
    });
    expect(escalatedFromReadOnly.ok).toBe(false);
    if (!escalatedFromReadOnly.ok) {
      expect(escalatedFromReadOnly.status).toBe(400);
      expect(escalatedFromReadOnly.code).toBe("posture-escalation-rejected");
    }

    // read-only parent CAN spawn read-only child
    const narrowed = spawnBotWorker(db, "reader-bot", {
      name: "Safe Reader",
      toolPosture: "read-only",
    });
    expect(narrowed.ok).toBe(true);
  });

  it("records a user message into the worker's dedicated session and refuses stopped workers", () => {
    const spawned = spawnBotWorker(db, "alpha-bot", { name: "Log Analyzer", slug: "log-analyzer" });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;

    const msgRes = messageBotWorker(db, "alpha-bot", spawned.worker.id, "Check the last 50 errors.");
    expect(msgRes.ok).toBe(true);
    if (msgRes.ok) {
      expect(msgRes.sessionId).toBe(spawned.worker.sessionId);
      const turns = getChatTurns(db, spawned.worker.sessionId);
      expect(turns.length).toBe(1);
      expect(turns[0]?.role).toBe("user");
      expect(turns[0]?.content).toBe("Check the last 50 errors.");
    }

    stopBotWorker(db, "alpha-bot", spawned.worker.id);
    const blocked = messageBotWorker(db, "alpha-bot", spawned.worker.id, "Still there?");
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe("worker-stopped");
    }
  });

  it("exposes REST endpoints and emits cortex.resource.changed (resource: autonomics) on every mutation", async () => {
    const emitted: Array<{ resource: string; action?: string | undefined; id?: string | undefined }> = [];
    installResourceEventEmitter((resource, action, id) => {
      emitted.push({ resource, action, id });
    });

    const app = new Elysia().use(autonomicsRouter(db, gw, { db }));

    // Spawn via POST
    const postRes = await app.handle(
      new Request("http://localhost/api/autonomics/alpha-bot/workers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Spec Checker", slug: "spec-checker", toolPosture: "read-only" }),
      }),
    );
    expect(postRes.status).toBe(201);
    const postBody = (await postRes.json()) as { worker: { id: string; sessionId: string; slug: string } };
    expect(postBody.worker.slug).toBe("spec-checker");
    expect(postBody.worker.sessionId).toBeTruthy();

    // List via GET /workers
    const getRes = await app.handle(new Request("http://localhost/api/autonomics/alpha-bot/workers"));
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { workers: Array<{ id: string }> };
    expect(getBody.workers.length).toBe(1);

    // Also surfaced on listAutonomics
    const listedAll = await listAutonomics(db, gw, { db });
    const alpha = listedAll.autonomics.find((a) => a.id === "alpha-bot");
    expect(alpha?.workers?.length).toBe(1);
    expect(alpha?.workers?.[0]?.slug).toBe("spec-checker");

    // Stop via POST /:workerId/stop
    const stopRes = await app.handle(
      new Request(`http://localhost/api/autonomics/alpha-bot/workers/${postBody.worker.id}/stop`, {
        method: "POST",
      }),
    );
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as { worker: { status: string } };
    expect(stopBody.worker.status).toBe("stopped");

    // Delete via DELETE /:workerId
    const delRes = await app.handle(
      new Request(`http://localhost/api/autonomics/alpha-bot/workers/${postBody.worker.id}`, {
        method: "DELETE",
      }),
    );
    expect(delRes.status).toBe(200);

    // Every mutation emitted cortex.resource.changed with resource: "autonomics"
    expect(emitted.filter((e) => e.resource === "autonomics" && e.id === "alpha-bot").length).toBe(3);
  });

  it("exposes flat Effect.Schema Chat parity tools (spawn_worker, list_workers, message_worker, stop_worker)", async () => {
    expect(AUTONOMICS_TOOL_NAMES).toContain("spawn_worker");
    expect(AUTONOMICS_TOOL_NAMES).toContain("list_workers");
    expect(AUTONOMICS_TOOL_NAMES).toContain("message_worker");
    expect(AUTONOMICS_TOOL_NAMES).toContain("stop_worker");

    const mutations: Array<{ action: string; id: string }> = [];
    const tools = makeAutonomicsChatTools({
      db,
      gateway: gw,
      inboxOpts: { db },
      onMutated: (e) => mutations.push(e),
    });
    const byName = new Map(tools.map((t) => [t.definition.name, t]));

    const spawn = byName.get("spawn_worker")!;
    const list = byName.get("list_workers")!;
    const message = byName.get("message_worker")!;
    const stop = byName.get("stop_worker")!;

    // Narrowing rejection via chat tool
    const badSpawn = await Effect.runPromise(
      spawn.handler({
        parentBotId: "reader-bot",
        name: "Escalated Worker",
        toolPosture: "auto",
      }),
    );
    expect(String(badSpawn)).toContain("posture-escalation-rejected");

    // Valid spawn
    const okSpawn = JSON.parse(
      String(
        await Effect.runPromise(
          spawn.handler({
            parentBotId: "alpha-bot",
            name: "Doc Scanner",
            slug: "doc-scanner",
            toolPosture: "read-only",
          }),
        ),
      ),
    ) as { ok: boolean; worker: { id: string; sessionId: string } };
    expect(okSpawn.ok).toBe(true);
    const workerId = okSpawn.worker.id;

    // List
    const listed = JSON.parse(
      String(await Effect.runPromise(list.handler({ parentBotId: "alpha-bot" }))),
    ) as {
      workers: Array<{ id: string; slug: string }>;
    };
    expect(listed.workers.length).toBe(1);
    expect(listed.workers[0]?.slug).toBe("doc-scanner");

    // Message
    const msgOut = JSON.parse(
      String(
        await Effect.runPromise(
          message.handler({
            parentBotId: "alpha-bot",
            workerId,
            message: "Scan README for broken links.",
          }),
        ),
      ),
    ) as { ok: boolean; sessionId: string };
    expect(msgOut.ok).toBe(true);
    expect(msgOut.sessionId).toBe(okSpawn.worker.sessionId);

    // Stop
    const stopOut = JSON.parse(
      String(await Effect.runPromise(stop.handler({ parentBotId: "alpha-bot", workerId }))),
    ) as { ok: boolean; worker: { status: string } };
    expect(stopOut.ok).toBe(true);
    expect(stopOut.worker.status).toBe("stopped");

    expect(mutations.length).toBeGreaterThanOrEqual(3);
  });
});
