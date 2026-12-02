import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { Database } from "bun:sqlite";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";
import { openDatabase } from "../db/schema.js";
import { insertPrompt, listPrompts, updatePrompt } from "../db/prompt-queries.js";
import { promptRouter } from "../api/prompts.js";
import { chatConfigReplaceRoute, replacePatch } from "../api/chat-config-replace-route.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { cleanRunAs, cleanSnapshot, MAX_SNAPSHOT_BYTES, sanitizeSnapshotConfig } from "../services/prompt-snapshot.js";

const CONFIG = {
  provider: "ollama",
  model: "qwen3:4b",
  persona: { name: "Rev" },
  tools: ["web-search", "git"],
  workspace: "/tmp",
  additionalRoots: ["/tmp/extra"],
  maxIterations: 7,
  maxTokens: 2048,
  budget: { tokenLimit: 5000 },
};

describe("prompt snapshot: secrets never persist", () => {
  it("drops credential-named properties, key-shaped values and URL credentials, keeps the rest", () => {
    const { config, dropped } = sanitizeSnapshotConfig({
      ...CONFIG,
      apiKey: "sk-ant-api03-abcdefghijklmnopqrstuvwx",
      rawConfig: { llm: { authToken: "abc123", baseUrl: "https://user:pw@host.example/v1?api_key=zzz&x=1" }, note: "Bearer abcdefghijklmnop1234" },
      headers: { Authorization: "Bearer zzzzzzzzzzzzzzzzzzzz" },
      okPlaceholder: { apiKey: "{{secret.OPENAI}}" },
      boundAgent: { agentId: "a", name: "A" },
      runId: "r1",
    });
    const text = JSON.stringify(config);
    for (const planted of ["sk-ant", "abc123", "user:pw", "zzz", "Bearer", "boundAgent", "runId"]) expect(text).not.toContain(planted);
    expect(config.maxTokens).toBe(2048);
    expect(config.budget).toEqual({ tokenLimit: 5000 });
    expect(config.additionalRoots).toEqual(["/tmp/extra"]);
    expect((config.rawConfig as { llm: { baseUrl: string } }).llm.baseUrl).toBe("https://host.example/v1?api_key={{secret.URL_SECRET}}&x=1");
    expect(config.okPlaceholder).toEqual({ apiKey: "{{secret.OPENAI}}" });
    expect(dropped.length).toBeGreaterThanOrEqual(5);
  });

  it("a secret planted in the body of POST /api/prompts is not in the row or in the list", async () => {
    const path = tmpDbPath("prompt-snap-secret");
    const db = openDatabase(path);
    try {
      const app = new Elysia().use(promptRouter(db));
      const res = await app.handle(
        new Request("http://localhost/api/prompts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "n", body: "hi", snapshot: { config: { ...CONFIG, apiKey: "sk-live-0123456789abcdef0123" } } }),
        }),
      );
      expect(res.status).toBe(200);
      const raw = db.prepare("SELECT snapshot_json FROM cortex_prompts").get() as { snapshot_json: string };
      expect(raw.snapshot_json).not.toContain("sk-live");
      // Only the key NAME is kept (so apply leaves the session's own value alone), never a value.
      expect(JSON.parse(raw.snapshot_json).config.apiKey).toBeUndefined();
      expect(JSON.parse(raw.snapshot_json).omitted).toEqual(["apiKey"]);
      expect(JSON.stringify(listPrompts(db))).not.toContain("sk-live");
    } finally {
      db.close();
      rmDbFiles(path);
    }
  });

  it("insertPrompt cleans a snapshot too, so no write path skips the sweep", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { body: "x", snapshot: { config: { model: "m", password: "hunter2" } } });
    const row = listPrompts(db).find((p) => p.id === id)!;
    expect(row.snapshot?.config).toEqual({ model: "m" });
  });
});

describe("prompt snapshot: size, shape, migration", () => {
  it("refuses an oversized snapshot with a clear error (413 over HTTP)", async () => {
    const big = { notes: "x".repeat(MAX_SNAPSHOT_BYTES + 10) };
    const r = cleanSnapshot({ config: big });
    expect(r.ok).toBe(false);
    const db = openDatabase(":memory:");
    const res = await new Elysia().use(promptRouter(db)).handle(
      new Request("http://localhost/api/prompts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: "hi", snapshot: { config: big } }) }),
    );
    expect(res.status).toBe(413);
    expect(listPrompts(db)).toHaveLength(0);
  });

  it("a prompt without a snapshot reads null and still works unchanged", () => {
    const db = openDatabase(":memory:");
    insertPrompt(db, { name: "plain", body: "hello", tags: ["a"] });
    const [p] = listPrompts(db);
    expect(p!.snapshot).toBeNull();
    expect(p!.body).toBe("hello");
  });

  it("migrates an existing DB: old rows get a null snapshot and keep their data", () => {
    const path = tmpDbPath("prompt-snap-mig");
    try {
      const old = new Database(path, { create: true });
      old.exec("CREATE TABLE cortex_prompts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000), updated_at INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000))");
      old.exec("INSERT INTO cortex_prompts (name, body) VALUES ('legacy', 'old body')");
      old.close();
      const db = openDatabase(path);
      const [p] = listPrompts(db);
      expect(p!.name).toBe("legacy");
      expect(p!.snapshot).toBeNull();
      db.close();
    } finally {
      rmDbFiles(path);
    }
  });

  it("update without a snapshot keeps it; an empty one clears it", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { body: "a", snapshot: { config: { model: "m" } } });
    updatePrompt(db, id, { body: "b" });
    expect(listPrompts(db)[0]!.snapshot?.config).toEqual({ model: "m" });
    updatePrompt(db, id, { body: "b", snapshot: null });
    expect(listPrompts(db)[0]!.snapshot).toBeNull();
  });

  it("keeps variables in the stored text unexpanded", () => {
    const db = openDatabase(":memory:");
    insertPrompt(db, { body: "Review {{repo}} for {{topic}}", snapshot: { config: { model: "m" } } });
    expect(listPrompts(db)[0]!.body).toBe("Review {{repo}} for {{topic}}");
  });
});

describe("prompt snapshot: run as", () => {
  it("round-trips a loop, a cron and a goal; message and malformed read as none", () => {
    const db = openDatabase(":memory:");
    const loop = { kind: "loop", scheduleKind: "loop", spec: "5m" } as const;
    const cron = { kind: "loop", scheduleKind: "cron", spec: "0 9 * * 1" } as const;
    const goal = { kind: "goal", criteria: [{ text: "mentions done", check: { kind: "rubric" } }], budget: { maxSegments: 3, maxCostUsd: 0.5 } } as const;
    for (const runAs of [loop, cron, goal]) insertPrompt(db, { body: "p", snapshot: { runAs } });
    const rows = listPrompts(db).sort((a, b) => a.id - b.id);
    expect(rows.map((r) => r.snapshot?.runAs)).toEqual([loop, cron, goal]);
    expect(cleanRunAs({ kind: "message" })).toBeUndefined();
    expect(cleanRunAs({ kind: "loop" })).toBeUndefined();
    expect(cleanSnapshot({ runAs: { kind: "message" } })).toEqual({ ok: true, snapshot: null, dropped: [] });
  });
});

describe("apply: config round trip and bound-agent refusal", () => {
  async function setup() {
    const path = tmpDbPath("prompt-snap-apply");
    const db = openDatabase(path);
    const svc = new ChatSessionService(db);
    const app = new Elysia().use(chatConfigReplaceRoute(svc));
    return { db, svc, app, cleanup: () => { db.close(); rmDbFiles(path); } };
  }
  const put = (app: { handle: (r: Request) => Response | Promise<Response> }, id: string, config: Record<string, unknown>) =>
    app.handle(new Request(`http://localhost/api/chat/sessions/${id}/config`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ config }) }));

  it("save, change config, apply: the stored config equals the saved one exactly", async () => {
    const { db, svc, app, cleanup } = await setup();
    try {
      const id = await svc.createSession({ agentConfig: CONFIG });
      const saved = cleanSnapshot({ config: svc.sessionConfig(id)! });
      if (!saved.ok || !saved.snapshot?.config) throw new Error("no snapshot");
      insertPrompt(db, { body: "p", snapshot: saved.snapshot });
      await svc.updateSessionConfig(id, { model: "other", maxIterations: 2, terminalTools: true, strategy: "plan-execute-reflect" });
      expect(svc.sessionConfig(id)).not.toEqual(saved.snapshot.config);
      const snapshot = listPrompts(db)[0]!.snapshot!;
      const res = await put(app, id, snapshot.config!);
      expect(res.status).toBe(200);
      expect(svc.sessionConfig(id)).toEqual(saved.snapshot.config);
    } finally { cleanup(); }
  });

  it("replacePatch clears keys the snapshot lacks and never touches runId / boundAgent", () => {
    const p = replacePatch({ model: "a", terminalTools: true, runId: "r" }, { model: "b" });
    expect(p).toEqual({ terminalTools: undefined, model: "b" });
    expect("runId" in p).toBe(false);
  });

  it("refuses a bound session with 409 and a clear message; config unchanged", async () => {
    const { svc, app, cleanup } = await setup();
    try {
      const id = await svc.createSession({ agentConfig: { ...CONFIG, boundAgent: { agentId: "a1", name: "Reviewer" } } });
      const before = svc.sessionConfig(id);
      const res = await put(app, id, { model: "x" });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain("Reviewer");
      expect(svc.sessionConfig(id)).toEqual(before);
    } finally { cleanup(); }
  });

  it("an unknown session is 404 and a missing workspace directory is 400", async () => {
    const { svc, app, cleanup } = await setup();
    try {
      expect((await put(app, "nope", { model: "x" })).status).toBe(404);
      const id = await svc.createSession({ agentConfig: CONFIG });
      expect((await put(app, id, { workspace: "/definitely/not/here" })).status).toBe(400);
    } finally { cleanup(); }
  });
});
