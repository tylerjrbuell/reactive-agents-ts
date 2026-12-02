// Run: bun run repo test apps/cortex/server/tests/chat-roots-validation.test.ts
//
// Extra directories are checked at request time with the framework's `validateAdditionalRoots`
// (the rules `.withTools({ additionalRoots })` applies at build), so a bad entry fails the request
// that set it with the framework's message. The route schema already refuses a missing path or a
// non-string one (422); the checks below are the ones the schema lets through, plus the PUT
// (replace) route, whose body is an open record.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { applySchema } from "../db/schema.js";
import { getChatSession } from "../db/chat-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { chatRouter } from "../api/chat.js";
import { chatConfigReplaceRoute } from "../api/chat-config-replace-route.js";

let db: Database;
let svc: ChatSessionService;
let app: { handle: (req: Request) => Promise<Response> };
let id: string;

beforeAll(async () => {
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
  app = new Elysia().use(chatRouter(svc)).use(chatConfigReplaceRoute(svc));
  id = await svc.createSession({ agentConfig: { provider: "test", tools: ["file-read"] } });
});
afterAll(() => db.close());

const send = async (method: "PATCH" | "PUT", body: unknown) => {
  const res = await app.handle(new Request(`http://localhost/api/chat/sessions/${id}/config`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as { error?: string } };
};
const stored = () => getChatSession(db, id)!.agentConfig.additionalRoots;

describe("chat extra directories: framework validation at request time", () => {
  it("PATCH refuses ~user with the framework message and stores nothing", async () => {
    const r = await send("PATCH", { additionalRoots: [{ path: "~bob/docs" }] });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("only '~' and '~/dir' expand");
    expect(stored()).toBeUndefined();
  });

  it("PATCH refuses a blank path the schema lets through", async () => {
    const r = await send("PATCH", { additionalRoots: [{ path: "   " }] });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("non-empty string path");
  });

  it("PATCH refuses a bad access value (schema), PUT refuses it with the framework message", async () => {
    expect((await send("PATCH", { additionalRoots: [{ path: "/data", access: "write" }] })).status).toBe(422);
    const r = await send("PUT", { config: { provider: "test", additionalRoots: [{ path: "/data", access: "write" }] } });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('use "read" or "read-write"');
  });

  it("PUT refuses a non-array value", async () => {
    const r = await send("PUT", { config: { provider: "test", additionalRoots: "/data" } });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("must be an array");
  });

  it("a relative path and a repeated path are accepted (the framework resolves and de-duplicates them; the Lab UI warns)", async () => {
    const r = await send("PATCH", { additionalRoots: [{ path: "rel/dir" }, { path: "/data" }, { path: "/data" }] });
    expect(r.status).toBe(200);
    expect(stored()).toBeDefined();
  });
});
