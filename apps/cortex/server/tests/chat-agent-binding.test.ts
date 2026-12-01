// Run: bun run repo test apps/cortex/server/tests/chat-agent-binding.test.ts
//
// "Continue in chat" from a saved (gateway / Lab) agent's run: the chat session is built from
// the agent's FULL saved config through the same buildCortexAgent params as an agent run.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { getChatSession } from "../db/chat-queries.js";
import { createGatewayAgent, getGatewayAgent } from "../db/queries.js";
import { getEnabledMcpConfigsByIds, insertMcpServer } from "../db/mcp-queries.js";
import { chatRouter } from "../api/chat.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { gatewayConfigToBuildParams } from "../services/gateway-process-manager.js";
import { normalizeCortexAgentConfig } from "../services/cortex-agent-config.js";
import { boundAgentOf } from "../services/chat-agent-binding.js";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";

const SAVED = {
  provider: "test",
  model: "test-model",
  systemPrompt: "You watch the Telegram channel and answer for the team.",
  prompt: "Check for new messages",
  strategy: "plan-execute-reflect",
  maxIterations: 6,
  contextSynthesis: "llm",
  tools: ["web-search"],
  mcpServerIds: ["mcp-tg"],
  memory: { working: true, episodic: true, semantic: false },
  guardrails: { enabled: true, injection: true, pii: true, customBlocklist: ["secret-word"] },
  persona: { enabled: true, name: "Tele", role: "Support lead", tone: "warm", traits: ["brief", "careful"] },
  skills: { activate: ["triage"], global: true },
  budget: { tokenLimit: 9000 },
  fabricationGuard: "warn",
  gateway: { accessControl: { accessPolicy: "allowlist", allowedSenders: ["telegram:1"] } },
  variables: [{ name: "team", default: "ops" }],
};

let db: Database;
let svc: ChatSessionService;

const post = (app: { handle: (r: Request) => Promise<Response> }, url: string, body: unknown, method = "POST") =>
  app.handle(new Request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

const appOf = () => new Elysia().use(chatRouter(svc, undefined, undefined, undefined, undefined, undefined, (id) => getGatewayAgent(db, id)));

type ChatParamsOf = (id: string, cfg: Record<string, unknown>, stable: string | undefined) => BuildCortexAgentParams;

async function newSession(body: Record<string, unknown>): Promise<string> {
  const res = await post(appOf(), "http://localhost/api/chat/sessions", { name: "Continue", ...body });
  expect(res.status).toBe(200);
  return ((await res.json()) as { sessionId: string }).sessionId;
}

const chatParams = (sessionId: string): BuildCortexAgentParams => {
  const row = getChatSession(db, sessionId)!;
  return (svc as unknown as { buildChatAgentParams: ChatParamsOf }).buildChatAgentParams(sessionId, row.agentConfig, row.stableAgentId);
};

beforeAll(() => {
  db = new Database(":memory:");
  applySchema(db);
  insertMcpServer(db, "mcp-tg", { name: "tg-mcp", transport: "stdio", command: "echo" });
  createGatewayAgent(db, "agent-tg", "Telegram agent", JSON.stringify(SAVED), null);
  svc = new ChatSessionService(db);
});
afterAll(() => db.close());

describe("continue in chat from a saved agent", () => {
  it("the chat session's stored config equals the saved agent's, field for field", async () => {
    const sessionId = await newSession({ agentId: "agent-tg", runId: "run-1" });
    const stored = getChatSession(db, sessionId)!.agentConfig;
    const saved = normalizeCortexAgentConfig(SAVED);
    for (const key of ["provider", "model", "systemPrompt", "strategy", "maxIterations", "contextSynthesis", "tools", "mcpServerIds", "memory", "guardrails", "persona", "skills", "budget", "fabricationGuard", "variables"]) {
      expect(stored[key], key).toEqual(saved[key]);
    }
    expect(stored.runId).toBe("run-1");
    expect(boundAgentOf(stored)).toEqual({ agentId: "agent-tg", name: "Telegram agent" });
  });

  it("the run prompt and the gateway block (channel host concerns) do not carry into the chat", async () => {
    const stored = getChatSession(db, await newSession({ agentId: "agent-tg" }))!.agentConfig;
    expect(stored.prompt).toBeUndefined();
    expect(stored.gateway).toBeUndefined();
  });

  it("the chat agent is built with the same params as the agent's own build for persona, memory, guardrails, MCP, skills and reasoning", async () => {
    const sessionId = await newSession({ agentId: "agent-tg" });
    const chat = chatParams(sessionId);
    const config = normalizeCortexAgentConfig(SAVED);
    const agent = gatewayConfigToBuildParams({
      agentId: "agent-tg",
      name: "Telegram agent",
      config,
      mcpConfigs: getEnabledMcpConfigsByIds(db, ["mcp-tg"]),
    });
    for (const key of ["persona", "memory", "guardrails", "mcpConfigs", "skills", "strategy", "maxIterations", "contextSynthesis", "budget", "fabricationGuard", "model", "systemPrompt"] as const) {
      expect(chat[key], key).toEqual(agent[key]);
    }
    expect(chat.mcpConfigs?.length).toBe(1);
  });

  it("chat-only fields in the body override the saved config (and the saved provider is not replaced by a default)", async () => {
    const sessionId = await newSession({ agentId: "agent-tg", strategy: "reactive", maxIterations: 3 });
    const stored = getChatSession(db, sessionId)!.agentConfig;
    expect(stored.strategy).toBe("reactive");
    expect(stored.maxIterations).toBe(3);
    expect(stored.provider).toBe("test");
    expect(stored.persona).toEqual(normalizeCortexAgentConfig(SAVED).persona);
  });

  it("stores no revealed secret: a {{secret.*}} placeholder stays a placeholder", async () => {
    createGatewayAgent(db, "agent-sec", "Secret agent", JSON.stringify({ ...SAVED, systemPrompt: "Key {{secret.TG_TOKEN}}" }), null);
    const stored = getChatSession(db, await newSession({ agentId: "agent-sec" }))!.agentConfig;
    expect(stored.systemPrompt).toBe("Key {{secret.TG_TOKEN}}");
  });

  it("an unknown agent is a 404 and creates no session", async () => {
    const before = svc.listSessions().length;
    const res = await post(appOf(), "http://localhost/api/chat/sessions", { agentId: "nope" });
    expect(res.status).toBe(404);
    expect(svc.listSessions().length).toBe(before);
  });

  it("a plain chat (no agentId) still defaults the provider and carries no binding", async () => {
    const stored = getChatSession(db, await newSession({}))!.agentConfig;
    expect(stored.provider).toBe("anthropic");
    expect(boundAgentOf(stored)).toBeUndefined();
  });
});

describe("detach to a plain chat", () => {
  it("PATCH config { boundAgent: null } drops the binding and keeps the config", async () => {
    const sessionId = await newSession({ agentId: "agent-tg" });
    expect(boundAgentOf(getChatSession(db, sessionId)!.agentConfig)).toBeDefined();
    const res = await post(appOf(), `http://localhost/api/chat/sessions/${sessionId}/config`, { boundAgent: null }, "PATCH");
    expect(res.status).toBe(200);
    const stored = getChatSession(db, sessionId)!.agentConfig;
    expect(boundAgentOf(stored)).toBeUndefined();
    expect(stored.persona).toEqual(normalizeCortexAgentConfig(SAVED).persona);
  });
});
