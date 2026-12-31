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

describe("POST /api/chat/sessions: structured 400 validation", () => {
  const postCreate = async (body: unknown) => {
    const res = await app.handle(
      new Request("http://localhost/api/chat/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  it("returns 400 naming unsupported fields like workspacePath with a suggestion", async () => {
    const r = await postCreate({ provider: "test", workspacePath: "/tmp" });
    expect(r.status).toBe(400);
    expect(r.json.unsupportedFields).toEqual(["workspacePath"]);
    expect(r.json.invalidFields).toEqual(["workspacePath"]);
    expect(String(r.json.error)).toContain("workspacePath");
    expect(String(r.json.error)).toContain("workspace");
  });

  it("returns 400 with an actionable hint when unsupported field 'title' is passed", async () => {
    const r = await postCreate({ provider: "test", title: "My Chat" });
    expect(r.status).toBe(400);
    expect(r.json.unsupportedFields).toEqual(["title"]);
    expect(r.json.invalidFields).toEqual(["title"]);
    expect(String(r.json.error)).toContain('"title"');
    expect(String(r.json.error)).toMatch(/auto-derived/i);
    expect(String(r.json.error)).toContain("PATCH /api/chat/sessions/:id");
  });

  it("returns 400 naming invalid additionalRoots instead of a generic 422", async () => {
    const badType = await postCreate({ provider: "test", additionalRoots: "/data" });
    expect(badType.status).toBe(400);
    expect(badType.json.invalidFields).toEqual(["additionalRoots"]);
    expect(String(badType.json.error)).toContain("additionalRoots");

    const badAccess = await postCreate({ provider: "test", additionalRoots: [{ path: "/data", access: "write" }] });
    expect(badAccess.status).toBe(400);
    expect(badAccess.json.invalidFields).toEqual(["additionalRoots"]);
    expect(String(badAccess.json.error)).toContain('use "read" or "read-write"');

    const badTilde = await postCreate({ provider: "test", additionalRoots: [{ path: "~bob/docs" }] });
    expect(badTilde.status).toBe(400);
    expect(badTilde.json.invalidFields).toEqual(["additionalRoots"]);
  });

  it("returns 400 naming invalid workspace or type-mismatched fields", async () => {
    const relWs = await postCreate({ provider: "test", workspace: "relative/dir" });
    expect(relWs.status).toBe(400);
    expect(relWs.json.invalidFields).toEqual(["workspace"]);

    const badNum = await postCreate({ provider: "test", maxIterations: "five" });
    expect(badNum.status).toBe(400);
    expect(badNum.json.invalidFields).toEqual(["maxIterations"]);
    expect(String(badNum.json.error)).toContain("maxIterations");
  });

  it("still creates a session for a valid payload", async () => {
    const ok = await postCreate({ provider: "test", name: "Valid Session" });
    expect(ok.status).toBe(200);
    expect(typeof ok.json.sessionId).toBe("string");
  });
});
