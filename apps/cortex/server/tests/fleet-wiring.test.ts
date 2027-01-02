// Run: bun run repo test apps/cortex/server/tests/fleet-wiring.test.ts
// Pins the live wiring of the fleet ops: registration, worker.message turns, the durable wake queue
// (paused / busy recipients), and the `cortex` tool on an orchestrator / peer Bot's autonomous run.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { getChatTurns } from "../db/chat-queries.js";
import { listQueuedWakes } from "../db/queued-wake-queries.js";
import { applySchema } from "../db/schema.js";
import { getCortexOp } from "../ops/registry.js";
import { CORTEX_OP_NOUNS } from "../ops/types.js";
import { createAutonomic, updateAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { installBotWorkerTurnRunner } from "../services/bot-worker-message-turn.js";
import {
  installBotWorkerWakeupService,
  makeBotWorkerWakeupService,
  type BotWorkerWakeupService,
} from "../services/bot-worker-wakeup.js";
import { spawnBotWorker } from "../services/bot-workers.js";
import { buildGatewayFleetTool, wantsFleetCortexTool } from "../services/gateway-fleet-tool.js";
import { gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";
import { installPeerTurnRunner, wakeBotHomeChat, peerAgentMessage } from "../services/peer-message-wakeup.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

const gateway: AutonomicsGateway = {
  listProcesses: () => [],
  startProcess: () => {},
  stopProcess: () => {},
  agentRemoved: () => {},
  triggerNow: async (agentId) => ({ runId: `run-${agentId}`, agentId }),
};

const busy = (): Error => Object.assign(new Error("Chat session is busy"), { name: "ChatSessionBusyError" });

describe("fleet ops live wiring", () => {
  let db: Database;
  let fixture: ReturnType<typeof makeTestCortexOpDeps>;

  beforeEach(async () => {
    db = new Database(":memory:");
    applySchema(db);
    fixture = makeTestCortexOpDeps({ db, gateway });
    for (const id of ["alpha", "beta"]) {
      await createAutonomic(db, gateway, {
        id,
        name: id,
        provider: "anthropic",
        model: "claude-sonnet-4-20250514",
        toolPosture: "explicit",
      });
    }
  });

  afterEach(() => {
    installBotWorkerTurnRunner(null);
    installPeerTurnRunner(null);
    installBotWorkerWakeupService(null);
    fixture.close();
    db.close();
  });

  const home = (botId: string): string => {
    const ensured = ensureBotHomeSession(db, botId);
    if (!ensured.ok) throw new Error("no home session");
    return ensured.homeSessionId;
  };

  describe("registration", () => {
    it("registers team.delegate, peer.send and peer.reply and the peer noun", () => {
      for (const id of ["team.delegate", "peer.send", "peer.reply"]) expect(getCortexOp(id)?.id).toBe(id);
      expect((CORTEX_OP_NOUNS as readonly string[]).includes("peer")).toBe(true);
    });

    it("does not register an unknown peer verb", () => {
      expect(getCortexOp("peer.nope")).toBeUndefined();
    });
  });

  describe("worker.message", () => {
    const spawn = (): { id: string; sessionId: string } => {
      const res = spawnBotWorker(db, "alpha", { name: "Auditor", slug: "auditor", toolPosture: "read-only" });
      if (!res.ok) throw new Error("spawn failed");
      return { id: res.worker.id, sessionId: res.worker.sessionId };
    };
    const send = async (workerId: string) =>
      (await Effect.runPromise(
        getCortexOp("worker.message")!.run(fixture.deps, { parentBotId: "alpha", workerId, message: "Check the logs." }),
      )) as { delivery: string };

    it("runs a real turn through the installed runner and does not duplicate the directive in the transcript", async () => {
      const worker = spawn();
      const calls: Array<{ sessionId: string; message: string }> = [];
      installBotWorkerTurnRunner(async (sessionId, message) => {
        calls.push({ sessionId, message });
        await new Promise((r) => setTimeout(r, 20));
      });
      const res = await send(worker.id);
      expect(res.delivery).toBe("started");
      expect(calls).toEqual([{ sessionId: worker.sessionId, message: "Check the logs." }]);
      expect(getChatTurns(db, worker.sessionId).length).toBe(0);
      const status = (): string =>
        (db.prepare("SELECT status FROM cortex_bot_workers WHERE id = ?").get(worker.id) as { status: string }).status;
      expect(status()).toBe("running");
      await new Promise((r) => setTimeout(r, 60));
      expect(status()).toBe("completed");
    });

    it("marks the worker failed when the started turn fails", async () => {
      const worker = spawn();
      installBotWorkerTurnRunner(async () => {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("model down");
      });
      await send(worker.id);
      await new Promise((r) => setTimeout(r, 50));
      const row = db.prepare("SELECT status FROM cortex_bot_workers WHERE id = ?").get(worker.id) as { status: string };
      expect(row.status).toBe("failed");
    });

    it("appends the directive durably when the worker session is busy", async () => {
      const worker = spawn();
      installBotWorkerTurnRunner(async () => {
        throw busy();
      });
      const res = await send(worker.id);
      expect(res.delivery).toBe("appended");
      expect(getChatTurns(db, worker.sessionId).map((t) => t.content)).toEqual(["Check the logs."]);
    });

    it("appends the directive when no runner is installed", async () => {
      const worker = spawn();
      const res = await send(worker.id);
      expect(res.delivery).toBe("appended");
      expect(getChatTurns(db, worker.sessionId).length).toBe(1);
    });
  });

  describe("durable wake queue", () => {
    const workerWake = async (svc: BotWorkerWakeupService, summary: string) => {
      const worker = spawnBotWorker(db, "alpha", { name: `W-${summary}`, slug: `w-${summary}`, toolPosture: "read-only" });
      if (!worker.ok) throw new Error("spawn failed");
      await svc.registerWorkerWaits({ parentBotId: "alpha", workerId: worker.worker.id });
      return svc.deliverWorkerWakeEvent({ parentBotId: "alpha", workerId: worker.worker.id, kind: "completed", summary });
    };

    it("persists a paused Bot's wake across a service restart and drains it on resume", async () => {
      const first = makeBotWorkerWakeupService({ db, busyRetryMs: 0 });
      installBotWorkerWakeupService(first);
      await updateAutonomic(db, gateway, "alpha", { status: "paused" });
      const res = await workerWake(first, "audit done");
      expect(res.queued).toBe(true);

      // "Restart": a fresh service over the same database still sees the queued wake.
      const turns: string[] = [];
      const second = makeBotWorkerWakeupService({
        db,
        busyRetryMs: 0,
        runHomeChatTurn: async (_s, message) => {
          turns.push(message);
        },
      });
      expect(second.getQueuedWakes("alpha").length).toBe(1);
      await updateAutonomic(db, gateway, "alpha", { status: "active" });
      expect(await second.drainAllQueuedWakes()).toBe(1);
      expect(turns.length).toBe(1);
      expect(turns[0]).toContain("audit done");
      expect(listQueuedWakes(db, "alpha").length).toBe(0);
      expect(await second.drainAllQueuedWakes()).toBe(0);
    });

    it("keeps a wake queued (never appended to the transcript) while the Home Chat is busy, then wakes on the next drain", async () => {
      let free = false;
      const turns: string[] = [];
      const svc = makeBotWorkerWakeupService({
        db,
        busyRetryMs: 0,
        runHomeChatTurn: async (_s, message) => {
          if (!free) throw busy();
          turns.push(message);
        },
      });
      installBotWorkerWakeupService(svc);
      const res = await workerWake(svc, "report one");
      expect(res.woken).toBe(false);
      expect(res.queued).toBe(true);
      expect(res.reason).toBe("reentrant");
      expect(getChatTurns(db, home("alpha")).length).toBe(0);
      expect(svc.getQueuedWakes("alpha").length).toBe(1);

      expect(await svc.drainQueuedWakes("alpha")).toBe(0);
      expect(svc.getQueuedWakes("alpha").length).toBe(1);

      free = true;
      expect(await svc.drainQueuedWakes("alpha")).toBe(1);
      expect(turns.length).toBe(1);
      expect(svc.getQueuedWakes("alpha").length).toBe(0);
    });

    it("retries a busy wake on its own after the busy-retry delay", async () => {
      let free = false;
      const turns: string[] = [];
      const svc = makeBotWorkerWakeupService({
        db,
        busyRetryMs: 15,
        runHomeChatTurn: async (_s, message) => {
          if (!free) throw busy();
          turns.push(message);
        },
      });
      await workerWake(svc, "retry me");
      free = true;
      await new Promise((r) => setTimeout(r, 80));
      expect(turns.length).toBe(1);
      expect(svc.getQueuedWakes("alpha").length).toBe(0);
    });

    it("queues a peer message for a busy recipient and a worker drain delivers it", async () => {
      let free = false;
      const turns: string[] = [];
      const svc = makeBotWorkerWakeupService({
        db,
        busyRetryMs: 0,
        runHomeChatTurn: async (_s, message) => {
          if (!free) throw busy();
          turns.push(message);
        },
      });
      installBotWorkerWakeupService(svc);
      installPeerTurnRunner(async () => {
        throw busy();
      });
      const delivery = await wakeBotHomeChat(
        db,
        "beta",
        peerAgentMessage({
          messageId: "peer_1",
          correlationId: "peer_1",
          senderBotId: "alpha",
          recipientBotId: "beta",
          kind: "handoff",
          header: "[Peer handoff from alpha]",
          body: "Take over the deploy.",
        }),
      );
      expect(delivery).toBe("queued");
      expect(getChatTurns(db, home("beta")).length).toBe(0);
      const queued = listQueuedWakes(db, "beta");
      expect(queued.length).toBe(1);
      expect(queued[0]?.source).toBe("peer");

      free = true;
      expect(await svc.drainQueuedWakes("beta")).toBe(1);
      expect(turns[0]).toContain("Take over the deploy.");
      expect(listQueuedWakes(db, "beta").length).toBe(0);
    });

    it("queues a peer message for a paused recipient instead of appending it", async () => {
      installPeerTurnRunner(async () => {});
      await updateAutonomic(db, gateway, "beta", { status: "paused" });
      const delivery = await wakeBotHomeChat(
        db,
        "beta",
        peerAgentMessage({
          messageId: "peer_2",
          correlationId: "peer_2",
          senderBotId: "alpha",
          recipientBotId: "beta",
          kind: "status",
          header: "[Peer status from alpha]",
          body: "Build is green.",
        }),
      );
      expect(delivery).toBe("queued");
      expect(listQueuedWakes(db, "beta").length).toBe(1);
      expect(getChatTurns(db, home("beta")).length).toBe(0);
    });

    it("does not append a duplicate unprocessed turn when runner rejects asynchronously after 'woken'", async () => {
      let rejectTurn!: (err: Error) => void;
      installPeerTurnRunner(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectTurn = reject;
          }),
      );
      const delivery = await wakeBotHomeChat(
        db,
        "beta",
        peerAgentMessage({
          messageId: "peer_async_fail",
          correlationId: "peer_async_fail",
          senderBotId: "alpha",
          recipientBotId: "beta",
          kind: "handoff",
          header: "[Peer handoff from alpha]",
          body: "Process the release notes.",
        }),
      );
      expect(delivery).toBe("woken");
      rejectTurn(new Error("LLM provider timeout mid-turn"));
      await new Promise((r) => setTimeout(r, 20));
      expect(getChatTurns(db, home("beta")).length).toBe(0);
    });

    it("still falls back to append when runner rejects immediately before 'woken'", async () => {
      installPeerTurnRunner(async () => {
        throw new Error("runner unavailable");
      });
      const delivery = await wakeBotHomeChat(
        db,
        "beta",
        peerAgentMessage({
          messageId: "peer_sync_fail",
          correlationId: "peer_sync_fail",
          senderBotId: "alpha",
          recipientBotId: "beta",
          kind: "status",
          header: "[Peer status from alpha]",
          body: "Fallback check.",
        }),
      );
      expect(delivery).toBe("appended");
      expect(getChatTurns(db, home("beta")).length).toBe(1);
    });
  });

  describe("autonomous-run cortex tool", () => {
    const peerConfig = { teamConfig: { pattern: "router", peers: [{ peerBotId: "beta", allowedVerbs: ["ask_bot"] }] } };

    it("attaches for an orchestrator and for a Bot with peers, not for a plain Bot", () => {
      expect(wantsFleetCortexTool({ role: "orchestrator" })).toBe(true);
      expect(wantsFleetCortexTool(peerConfig)).toBe(true);
      expect(wantsFleetCortexTool({ role: "specialist" })).toBe(false);
      expect(wantsFleetCortexTool({})).toBe(false);
      expect(buildGatewayFleetTool(fixture.deps, "alpha",{ role: "orchestrator" }, "auto")?.tool.definition.name).toBe("cortex");
      expect(buildGatewayFleetTool(fixture.deps, "alpha",peerConfig, "explicit")?.tool.definition.name).toBe("cortex");
      expect(buildGatewayFleetTool(fixture.deps, "alpha",{}, "auto")).toBeUndefined();
    });

    it("attaches nothing before Cortex op deps are attached", () => {
      expect(buildGatewayFleetTool(undefined, "alpha",{ role: "orchestrator" }, "auto")).toBeUndefined();
    });

    it("filters the tool by posture: read-only advertises read ops plus peer messaging and hides state-mutating writes", () => {
      const auto = buildGatewayFleetTool(fixture.deps, "alpha",{ role: "orchestrator" }, "auto");
      const readOnly = buildGatewayFleetTool(fixture.deps, "alpha",{ role: "orchestrator" }, "read-only");
      const autoOps = auto?.tool.definition.parameters.find((p) => p.name === "op")?.enum ?? [];
      const readOnlyOps = readOnly?.tool.definition.parameters.find((p) => p.name === "op")?.enum ?? [];
      expect(autoOps).toContain("peer.send");
      expect(autoOps).toContain("team.delegate");
      expect(readOnlyOps).toContain("peer.send");
      expect(readOnlyOps).toContain("peer.reply");
      expect(readOnlyOps).toContain("team.list");
      expect(readOnlyOps).not.toContain("team.delegate");
      expect(readOnlyOps).not.toContain("autonomic.create");
      expect(readOnlyOps).not.toContain("autonomic.delete");
      expect(readOnlyOps).not.toContain("lab.save");
    });

    it("reaches the build params: extraTools, hasWorkerTools prompt and the tool allowlist; a plain Bot is unchanged", () => {
      const base = { agentId: "alpha", name: "alpha", mcpConfigs: [] as const };
      const orchestrator = { role: "orchestrator", provider: "anthropic", tools: ["web-search"] };
      const fleetTool = buildGatewayFleetTool(fixture.deps, "alpha",orchestrator, "explicit");
      const withTool = gatewayConfigToBuildParams({ ...base, config: orchestrator, ...(fleetTool ? { fleetTool } : {}) });
      expect(withTool.extraTools?.map((t) => t.definition.name)).toEqual(["cortex"]);
      expect(withTool.tools).toEqual(["web-search", "cortex"]);
      expect(withTool.systemPrompt).toContain("cortex tool");
      expect(withTool.systemPrompt).toContain("worker.spawn");

      const plain = gatewayConfigToBuildParams({ ...base, config: { provider: "anthropic", tools: ["web-search"] } });
      expect(plain.extraTools).toBeUndefined();
      expect(plain.tools).toEqual(["web-search"]);
    });
  });
});
