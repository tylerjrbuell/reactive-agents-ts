// Run: bun run repo test apps/cortex/server/tests/chat-posture-lifecycle.test.ts
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { getChatSession, getChatTurns } from "../db/chat-queries.js";
import { chatRouter } from "../api/chat.js";
import { chatModeRoute } from "../api/chat-mode-route.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { createAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { syncHomeChatPatchToBot } from "../services/bot-home-chat-sync.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function makeFakeGateway(): AutonomicsGateway {
  const procs = new Map<string, { agentId: string; running: boolean; lastFiredAt: number | null }>();
  return {
    listProcesses: () => [...procs.values()],
    startProcess: (agentId) => {
      procs.set(agentId, { agentId, running: true, lastFiredAt: null });
    },
    stopProcess: (agentId) => {
      procs.delete(agentId);
    },
    agentRemoved: (agentId) => {
      procs.delete(agentId);
    },
    triggerNow: async (agentId) => ({ runId: `run-${agentId}-manual`, agentId }),
  };
}

describe("Chat posture lifecycle after run completion and message edit", () => {
  it("unlocks posture immediately after a run completes and allows changing toolPosture and run mode after rewind/edit", async () => {
    const db = makeDb();
    const svc = new ChatSessionService(db);
    const app = new Elysia().use(chatRouter(svc)).use(chatModeRoute(svc));

    const sessionId = await svc.createSession({
      name: "Posture lifecycle",
      agentConfig: { provider: "test", toolPosture: "auto", enableTools: false },
    });

    // 1. Complete a turn (caches the built agent in ChatSessionService).
    const first = await svc.chat(sessionId, "First prompt");
    expect(first.reply.length).toBeGreaterThan(0);
    expect(svc.isBusy(sessionId)).toBe(false);
    expect(svc.hasCachedAgent(sessionId)).toBe(true);

    // 2. Immediately after run completion, change toolPosture via PATCH /config.
    const patchRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(sessionId)}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolPosture: "read-only", enableTools: false }),
      }),
    );
    expect(patchRes.status).toBe(200);
    expect(svc.hasCachedAgent(sessionId)).toBe(false);
    expect(getChatSession(db, sessionId)?.agentConfig.toolPosture).toBe("read-only");

    // 3. Switch run posture (Plan | Execute) via PUT /mode.
    const modeRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(sessionId)}/mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "plan" }),
      }),
    );
    expect(modeRes.status).toBe(200);
    expect(getChatSession(db, sessionId)?.mode).toBe("plan");

    // 4. Edit message flow: rewind the completed user turn, then change both toolPosture and mode before re-sending.
    const turns = getChatTurns(db, sessionId);
    const userTurn = turns.find((t) => t.role === "user");
    expect(userTurn).toBeDefined();

    const rewindRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(sessionId)}/rewind`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnId: userTurn!.id }),
      }),
    );
    expect(rewindRes.status).toBe(200);
    expect(svc.isBusy(sessionId)).toBe(false);

    const editPatchRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(sessionId)}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolPosture: "explicit", enableTools: false }),
      }),
    );
    expect(editPatchRes.status).toBe(200);
    expect(getChatSession(db, sessionId)?.agentConfig.toolPosture).toBe("explicit");

    const editModeRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(sessionId)}/mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "execute" }),
      }),
    );
    expect(editModeRes.status).toBe(200);
    expect(getChatSession(db, sessionId)?.mode).toBe("execute");

    // 5. Re-send edited message; runs cleanly with updated posture & mode.
    const rerun = await svc.chat(sessionId, "Edited prompt");
    expect(rerun.reply.length).toBeGreaterThan(0);
    expect(svc.isBusy(sessionId)).toBe(false);
    expect(getChatSession(db, sessionId)?.agentConfig.toolPosture).toBe("explicit");
    expect(getChatSession(db, sessionId)?.mode).toBe("execute");
  }, 15000);

  it("syncs Bot Home Chat toolPosture update after run completion and rewind back to the Bot record", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();
    const svc = new ChatSessionService(db);
    const app = new Elysia()
      .use(
        chatRouter(
          svc,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (sessionId, patch) => {
            await syncHomeChatPatchToBot(db, gw, sessionId, patch);
          },
        ),
      )
      .use(chatModeRoute(svc));

    const created = await createAutonomic(db, gw, {
      id: "home-posture-bot",
      name: "Home Posture Bot",
      provider: "test",
      toolPosture: "auto",
      trigger: { mode: "manual" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const homeSessionId = created.entry.homeSessionId!;

    // Complete a turn in Home Chat
    await svc.updateSessionConfig(homeSessionId, { enableTools: false });
    const first = await svc.chat(homeSessionId, "Check status");
    expect(first.reply.length).toBeGreaterThan(0);

    // Rewind (edit message), then change posture to read-only
    const userTurn = getChatTurns(db, homeSessionId).find((t) => t.role === "user");
    expect(userTurn).toBeDefined();
    const rewindRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(homeSessionId)}/rewind`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turnId: userTurn!.id }),
      }),
    );
    expect(rewindRes.status).toBe(200);

    const patchRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(homeSessionId)}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolPosture: "read-only" }),
      }),
    );
    expect(patchRes.status).toBe(200);
    expect(getChatSession(db, homeSessionId)?.agentConfig.toolPosture).toBe("read-only");
    expect(svc.hasCachedAgent(homeSessionId)).toBe(false);
  }, 15000);
});
