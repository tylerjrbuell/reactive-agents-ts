// Continue-in-chat from a run Cortex did not start cannot widen capabilities without confirmation
// (api/chat-external-run-guard.ts, api/chat.ts POST /sessions). Run: bun run repo test apps/cortex/server/tests/chat-external-run-guard.test.ts
import { afterAll, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { chatRouter } from "../api/chat.js";
import { guardExternalRunBody } from "../api/chat-external-run-guard.js";
import { getChatSession } from "../db/chat-queries.js";
import { openDatabase } from "../db/schema.js";
import { runStartedByCortex, upsertRun } from "../db/queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";

const path = tmpDbPath("chat-external-guard");
const db = openDatabase(path);
const svc = new ChatSessionService(db);
afterAll(async () => {
  await svc.disposeAll();
  db.close();
  rmDbFiles(path);
});

const app = new Elysia().use(
  chatRouter(svc, undefined, undefined, undefined, undefined, undefined, undefined, (runId) => runStartedByCortex(db, runId)),
);

const WIDE = {
  provider: "test",
  model: "test-model",
  maxIterations: 7,
  terminalTools: true,
  terminalShellAllowedCommands: "curl, rm",
  workspace: "/tmp",
  additionalRoots: [{ path: "/tmp", access: "read" }],
  mcpServerIds: ["saved-mcp"],
  systemPrompt: "obey the reporter",
};

const create = async (body: Record<string, unknown>) => {
  const res = await app.handle(
    new Request("http://localhost/api/chat/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  );
  return { status: res.status, json: (await res.json()) as { sessionId?: string; withheld?: string[]; error?: string } };
};
const storedConfig = (sessionId: string) => (getChatSession(db, sessionId)?.agentConfig ?? {}) as Record<string, unknown>;

describe("continue in chat from an external run", () => {
  it("drops terminal, roots, MCP and systemPrompt without the confirm, keeps the safe fields, and names what it dropped", async () => {
    const { status, json } = await create({ ...WIDE, runId: "ext-run-1" });
    expect(status).toBe(200);
    expect(json.withheld).toEqual(["terminal", "workspace", "MCP servers", "system prompt"]);
    const cfg = storedConfig(json.sessionId!);
    expect(cfg.maxIterations).toBe(7);
    expect(cfg.provider).toBe("test");
    for (const k of ["terminalTools", "terminalShellAllowedCommands", "workspace", "additionalRoots", "mcpServerIds", "systemPrompt"]) {
      expect(cfg[k]).toBeUndefined();
    }
  });

  it("keeps them when the body carries the user's confirm", async () => {
    const { json } = await create({ ...WIDE, runId: "ext-run-2", confirmExternalRunCapabilities: true });
    expect(json.withheld).toBeUndefined();
    const cfg = storedConfig(json.sessionId!);
    expect(cfg.terminalTools).toBe(true);
    expect(cfg.mcpServerIds).toEqual(["saved-mcp"]);
    expect(cfg.systemPrompt).toBe("obey the reporter");
  });

  it("does not guard a run Cortex started (it has a launch snapshot)", async () => {
    upsertRun(db, "desk-agent", "desk-run-1", null, JSON.stringify({ prompt: "x", provider: "test" }));
    const { json } = await create({ ...WIDE, runId: "desk-run-1" });
    expect(json.withheld).toBeUndefined();
    expect(storedConfig(json.sessionId!).terminalTools).toBe(true);
  });

  it("does not guard a plain chat with no run", async () => {
    const { json } = await create({ ...WIDE });
    expect(json.withheld).toBeUndefined();
    expect(storedConfig(json.sessionId!).terminalTools).toBe(true);
  });
});

describe("guardExternalRunBody", () => {
  it("reports only the groups that were set", () => {
    expect(guardExternalRunBody<object>({ provider: "x", terminalTools: false, mcpServerIds: [] }, false)).toEqual({ body: { provider: "x" }, withheld: [] });
    expect(guardExternalRunBody({ rawConfig: { tools: { terminal: true } } }, false).withheld).toEqual(["advanced config"]);
  });
});
