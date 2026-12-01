import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { openDatabase, applySchema } from "../db/schema.js";
import { insertPrompt, listPrompts, updatePrompt, recordPromptUse } from "../db/prompt-queries.js";
import { promptRouter } from "../api/prompts.js";

describe("prompt usage (use_count, last_used_at)", () => {
  it("new rows start at 0 / null", () => {
    const db = openDatabase(":memory:");
    insertPrompt(db, { name: "A", body: "x" });
    expect(listPrompts(db)[0]).toMatchObject({ useCount: 0, lastUsedAt: null });
  });

  it("adds the columns to a legacy table; old rows read 0 / null", () => {
    const db = new Database(":memory:");
    db.exec(
      `CREATE TABLE cortex_prompts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'snippet', tags TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`,
    );
    db.exec("INSERT INTO cortex_prompts (name, body) VALUES ('Old', 'old')");
    applySchema(db);
    expect(listPrompts(db)[0]).toMatchObject({ useCount: 0, lastUsedAt: null });
  });

  it("recordPromptUse increments the count and stamps last_used_at", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { name: "A", body: "x" });
    recordPromptUse(db, id);
    recordPromptUse(db, id);
    const row = listPrompts(db)[0];
    expect(row?.useCount).toBe(2);
    expect(row?.lastUsedAt).toBeGreaterThan(0);
  });

  it("an unknown id is a no-op, not an error", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { name: "A", body: "x" });
    expect(() => recordPromptUse(db, 9999)).not.toThrow();
    expect(listPrompts(db).find((p) => p.id === id)?.useCount).toBe(0);
  });

  it("an update never resets or overwrites the counters", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { name: "A", body: "x" });
    recordPromptUse(db, id);
    const before = listPrompts(db)[0]?.lastUsedAt;
    updatePrompt(db, id, { name: "A2", body: "y" });
    expect(listPrompts(db)[0]).toMatchObject({ name: "A2", useCount: 1, lastUsedAt: before });
  });

  it("a use does not change updated_at or the created_at list order", () => {
    const db = openDatabase(":memory:");
    const a = insertPrompt(db, { name: "A", body: "x" });
    db.prepare("UPDATE cortex_prompts SET created_at = 1, updated_at = 1 WHERE id = ?").run(a);
    insertPrompt(db, { name: "B", body: "y" });
    recordPromptUse(db, a);
    const list = listPrompts(db);
    expect(list.map((p) => p.name)).toEqual(["B", "A"]);
    expect(list.find((p) => p.id === a)?.updatedAt).toBe(1);
  });
});

describe("POST /api/prompts/:id/use", () => {
  const BASE = "http://localhost/api/prompts";
  const send = (method: string, path: string, body?: unknown) =>
    new Request(`${BASE}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("bumps the count, shows it in the list, and a PATCH keeps it", async () => {
    const app = new Elysia().use(promptRouter(openDatabase(":memory:")));
    const { id } = (await (await app.handle(send("POST", "", { name: "R", body: "Go" }))).json()) as { id: number };
    expect((await app.handle(send("POST", `/${id}/use`))).status).toBe(200);
    await app.handle(send("POST", `/${id}/use`));
    await app.handle(send("PATCH", `/${id}`, { name: "R2", body: "Go" }));
    const list = (await (await app.handle(send("GET", ""))).json()) as Array<{ useCount: number; lastUsedAt: number | null }>;
    expect(list[0]?.useCount).toBe(2);
    expect(list[0]?.lastUsedAt).toBeGreaterThan(0);
  });

  it("an unknown id is a quiet ok; a non-numeric id is 400", async () => {
    const app = new Elysia().use(promptRouter(openDatabase(":memory:")));
    expect((await app.handle(send("POST", "/9999/use"))).status).toBe(200);
    expect((await app.handle(send("POST", "/abc/use"))).status).toBe(400);
  });
});
