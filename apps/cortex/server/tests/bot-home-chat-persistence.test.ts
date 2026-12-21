import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { getChatSession } from "../db/chat-queries.js";
import { createAutonomic, listAutonomics, updateAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { autonomicsRouter } from "../api/autonomics.js";
import { chatRouter } from "../api/chat.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import {
  ensureBotHomeSession,
  extractBotPatchFromHomeChatPatch,
} from "../services/bot-home-chat.js";
import { syncHomeChatPatchToBot } from "../services/bot-home-chat-sync.js";
import { installResourceEventEmitter } from "../services/resource-events.js";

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

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("Bot Home Chat & Regular Chat reload persistence", () => {
  it("extracts only Bot-managed fields from a Home Chat config patch", () => {
    expect(extractBotPatchFromHomeChatPatch({ enableTools: true, thinking: true })).toBeNull();
    expect(
      extractBotPatchFromHomeChatPatch({
        toolPosture: "read-only",
        enableTools: true,
        provider: "openai",
        model: "gpt-4o",
        maxIterations: 12,
        strategy: "plan-execute-reflect",
      }),
    ).toEqual({
      toolPosture: "read-only",
      provider: "openai",
      model: "gpt-4o",
      maxIterations: 12,
      strategy: "plan-execute-reflect",
    });
  });

  it("persists Bot Home Chat toolPosture change across reload and keeps Bot config in sync", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();
    const chatSvc = new ChatSessionService(db);
    const events: string[] = [];
    installResourceEventEmitter((resource, action, id) => events.push(`${resource}:${action}:${id ?? ""}`));

    const app = new Elysia()
      .use(
        chatRouter(
          chatSvc,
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
      .use(
        autonomicsRouter(db, gw, { db }, async (sessionId, config) => {
          await chatSvc.updateSessionConfig(sessionId, config);
        }),
      );

    const created = await createAutonomic(db, gw, {
      id: "posture-bot",
      name: "Posture Bot",
      provider: "test",
      model: "test-model",
      toolPosture: "auto",
      trigger: { mode: "manual" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const homeSessionId = created.entry.homeSessionId!;

    // User switches ToolPosture from "auto" -> "read-only" in Bot Home Chat QuickBar
    const patchRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(homeSessionId)}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolPosture: "read-only", enableTools: true }),
      }),
    );
    expect(patchRes.status).toBe(200);

    // Simulate full page reload: GET /api/autonomics/:id/home-chat + GET /api/autonomics + GET /api/chat/sessions
    const reloadHomeRes = await app.handle(new Request("http://localhost/api/autonomics/posture-bot/home-chat"));
    expect(reloadHomeRes.status).toBe(200);
    const reloadHome = (await reloadHomeRes.json()) as {
      session: { agentConfig: Record<string, unknown> };
    };
    expect(reloadHome.session.agentConfig.toolPosture).toBe("read-only");
    expect(reloadHome.session.agentConfig.enableTools).toBe(true);

    const { autonomics: bots } = await listAutonomics(db, gw, { db });
    const bot = bots.find((b) => b.id === "posture-bot");
    expect(bot?.toolPosture).toBe("read-only");
    expect(events).toContain("autonomics:update:posture-bot");

    // Switch again: "read-only" -> "explicit" and reload
    const patchRes2 = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(homeSessionId)}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolPosture: "explicit" }),
      }),
    );
    expect(patchRes2.status).toBe(200);

    const reloadHomeRes2 = await app.handle(new Request("http://localhost/api/autonomics/posture-bot/home-chat"));
    const reloadHome2 = (await reloadHomeRes2.json()) as {
      session: { agentConfig: Record<string, unknown> };
    };
    expect(reloadHome2.session.agentConfig.toolPosture).toBe("explicit");
    const { autonomics: bots2 } = await listAutonomics(db, gw, { db });
    expect(bots2.find((b) => b.id === "posture-bot")?.toolPosture).toBe("explicit");

    installResourceEventEmitter(null);
    db.close();
  });

  it("persists Bot Home Chat provider/model/maxIterations/strategy and preserves chat-only overrides on reload", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();
    const chatSvc = new ChatSessionService(db);

    const app = new Elysia()
      .use(
        chatRouter(
          chatSvc,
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
      .use(autonomicsRouter(db, gw, { db }));

    const created = await createAutonomic(db, gw, {
      id: "config-bot",
      name: "Config Bot",
      provider: "test",
      model: "model-v1",
      toolPosture: "explicit",
      maxIterations: 8,
      trigger: { mode: "manual" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const homeSessionId = created.entry.homeSessionId!;

    // Patch both Bot-managed fields and chat-only fields
    const patchRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(homeSessionId)}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "test",
          model: "model-v2",
          maxIterations: 15,
          strategy: "plan-execute-reflect",
          thinking: true,
          tools: ["web-search"],
        }),
      }),
    );
    expect(patchRes.status).toBe(200);

    // Reload via ensureBotHomeSession
    const ensured = ensureBotHomeSession(db, "config-bot");
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    expect(ensured.session.agentConfig.model).toBe("model-v2");
    expect(ensured.session.agentConfig.maxIterations).toBe(15);
    expect(ensured.session.agentConfig.strategy).toBe("plan-execute-reflect");
    // Chat-only fields must survive reload!
    expect(ensured.session.agentConfig.thinking).toBe(true);
    expect(ensured.session.agentConfig.tools).toEqual(["web-search"]);

    // Updating another Bot field via updateAutonomic must also preserve chat-only fields
    const botUpd = await updateAutonomic(db, gw, "config-bot", { toolPosture: "auto" });
    expect(botUpd.ok).toBe(true);
    const afterBotUpd = getChatSession(db, homeSessionId);
    expect(afterBotUpd?.agentConfig.toolPosture).toBe("auto");
    expect(afterBotUpd?.agentConfig.thinking).toBe(true);
    expect(afterBotUpd?.agentConfig.tools).toEqual(["web-search"]);

    db.close();
  });

  it("persists regular Chat toolPosture change across reload", async () => {
    const db = makeDb();
    const chatSvc = new ChatSessionService(db);
    const app = new Elysia().use(chatRouter(chatSvc));

    const createRes = await app.handle(
      new Request("http://localhost/api/chat/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Regular Chat", provider: "test", model: "test-model", toolPosture: "auto" }),
      }),
    );
    expect(createRes.status).toBe(200);
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    const patchRes = await app.handle(
      new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(sessionId)}/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolPosture: "explicit" }),
      }),
    );
    expect(patchRes.status).toBe(200);

    // Reload: GET /api/chat/sessions and GET /api/chat/sessions/:id
    const listRes = await app.handle(new Request("http://localhost/api/chat/sessions"));
    const sessions = (await listRes.json()) as Array<{ sessionId: string; agentConfig: Record<string, unknown> }>;
    expect(sessions.find((s) => s.sessionId === sessionId)?.agentConfig.toolPosture).toBe("explicit");

    const getRes = await app.handle(new Request(`http://localhost/api/chat/sessions/${encodeURIComponent(sessionId)}`));
    const detail = (await getRes.json()) as { agentConfig: Record<string, unknown> };
    expect(detail.agentConfig.toolPosture).toBe("explicit");

    db.close();
  });

  it("GET /api/chat/sessions?scope=general excludes Bot Home Chats and Bot Worker sessions", async () => {
    const db = makeDb();
    const gw = makeFakeGateway();
    const chatSvc = new ChatSessionService(db);
    const app = new Elysia().use(chatRouter(chatSvc));

    const bot = await createAutonomic(db, gw, {
      id: "scope-bot",
      name: "Scope Bot",
      provider: "test",
      model: "test-model",
      toolPosture: "auto",
      trigger: { mode: "manual" },
    });
    expect(bot.ok).toBe(true);

    const createGeneral = await app.handle(
      new Request("http://localhost/api/chat/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "General Chat", provider: "test", model: "test-model" }),
      }),
    );
    const { sessionId: generalId } = (await createGeneral.json()) as { sessionId: string };

    const allRes = await app.handle(new Request("http://localhost/api/chat/sessions"));
    const all = (await allRes.json()) as Array<{ sessionId: string }>;
    expect(all.length).toBe(2);

    const generalRes = await app.handle(new Request("http://localhost/api/chat/sessions?scope=general"));
    const general = (await generalRes.json()) as Array<{ sessionId: string }>;
    expect(general.map((s) => s.sessionId)).toEqual([generalId]);

    db.close();
  });
});
