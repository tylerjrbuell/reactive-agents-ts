// Run: bun run repo test apps/cortex/server/tests/chat-variables.test.ts
//
// Chat sessions resolve {{globals}} and built-ins in the persona, system prompt and task context through
// the same resolver and scope chain as a desk run; a secret outside MCP settings is an error.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema } from "../db/schema.js";
import { ChatTemplateError } from "../errors.js";
import { createVariable, useVariableDatabase } from "../services/global-variables.js";
import { installProviderKeyStore, ProviderKeyStore } from "../services/provider-key-store.js";
import { templateChatParams } from "../services/chat-variables.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";

const SECRET = "ghp_ChatSecretValue_0123456789";
let db: Database;
let dir: string;
beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
  dir = mkdtempSync(join(tmpdir(), "cortex-chatvars-"));
  installProviderKeyStore(new ProviderKeyStore({ dir, env: {} }));
  useVariableDatabase(db);
});
afterEach(() => {
  useVariableDatabase(null);
  installProviderKeyStore(null);
  rmSync(dir, { recursive: true, force: true });
});

const mk = (input: Parameters<typeof createVariable>[1]) => {
  const r = createVariable(db, input);
  if (!r.ok) throw new Error(r.error);
};
const base = (extra: Partial<BuildCortexAgentParams>): BuildCortexAgentParams => ({ provider: "test", ...extra }) as BuildCortexAgentParams;
const SID = "abcdef12-0000";

describe("templateChatParams", () => {
  it("a global satisfies a token in the system prompt, persona and task context", () => {
    mk({ name: "company", value: "Acme" });
    const r = templateChatParams(
      base({ systemPrompt: "You work for {{company}}", persona: { role: "{{company}} analyst" }, taskContext: { who: "{{company}}" } }),
      SID,
      {},
    );
    expect(r.params.systemPrompt).toBe("You work for Acme");
    expect(r.params.persona?.role).toBe("Acme analyst");
    expect(r.params.taskContext).toEqual({ who: "Acme" });
    expect(r.warnings).toEqual([]);
  });

  it("a built-in satisfies a token (agentName is the chat's name)", () => {
    const r = templateChatParams(base({ systemPrompt: "I am {{agentName}}" }), SID, {});
    expect(r.params.systemPrompt).toBe("I am chat-abcdef12");
  });

  it("the session config's own variable beats a global of the same name", () => {
    mk({ name: "tone", value: "casual" });
    const r = templateChatParams(base({ systemPrompt: "{{tone}}" }), SID, { variables: [{ name: "tone", type: "string", required: true, default: "formal" }] });
    expect(r.params.systemPrompt).toBe("formal");
  });

  it("an unresolved token stays literal and is warned in one line, never a crash", () => {
    const r = templateChatParams(base({ systemPrompt: "Hi {{nobody}} and {{ghost}}" }), SID, {});
    expect(r.params.systemPrompt).toBe("Hi {{nobody}} and {{ghost}}");
    expect(r.warnings).toEqual(["Unresolved template variable(s): nobody, ghost"]);
  });

  it("a secret outside MCP settings is an error and its value is never substituted", () => {
    mk({ name: "GH", value: SECRET, secret: true });
    let err: unknown;
    try {
      templateChatParams(base({ systemPrompt: "token {{secret.GH}}" }), SID, {});
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatTemplateError);
    expect(String((err as ChatTemplateError).message)).toContain("Secret(s) used outside MCP server settings");
    expect(String((err as ChatTemplateError).message)).not.toContain(SECRET);
  });

  it("text without a token passes through untouched (same params object)", () => {
    const p = base({ systemPrompt: "plain {single} braces and {{ not closed", persona: { role: "r" }, taskContext: { a: "b" } });
    const r = templateChatParams(p, SID, {});
    expect(r.params).toBe(p);
    expect(r.warnings).toEqual([]);
  });
});

describe("a chat session build", () => {
  it("resolves globals into the built agent and reports unresolved tokens in the session info", async () => {
    mk({ name: "company", value: "Acme" });
    const svc = new ChatSessionService(db);
    const id = await svc.createSession({ agentConfig: { provider: "test", model: "test-model", systemPrompt: "For {{company}}, {{ghost}}" } });
    await svc.chat(id, "hello");
    expect(svc.getSession(id)?.variableWarnings).toEqual(["Unresolved template variable(s): ghost"]);
  });

  it("a chat with a secret in the system prompt does not build", async () => {
    mk({ name: "GH", value: SECRET, secret: true });
    const svc = new ChatSessionService(db);
    const id = await svc.createSession({ agentConfig: { provider: "test", model: "test-model", systemPrompt: "{{secret.GH}}" } });
    const failure = await svc.chat(id, "hello").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(ChatTemplateError);
    expect(String(failure)).not.toContain(SECRET);
  });
});
