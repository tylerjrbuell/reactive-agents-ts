import { describe, it, expect } from "bun:test";
import { Elysia } from "elysia";
import { openDatabase } from "../db/schema.js";
import { insertPrompt, listPrompts, recordPromptUse } from "../db/prompt-queries.js";
import { upsertMcpServer } from "../db/mcp-queries.js";
import { promptRouter } from "../api/prompts.js";

const BASE = "http://localhost/api/prompts";
const post = (path: string, body: unknown) =>
  new Request(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const setup = () => {
  const db = openDatabase(":memory:");
  const app = new Elysia().use(promptRouter(db));
  return { db, app };
};

type Plan = { counts: Record<string, number>; items: Array<{ action: string; finalName: string; unsatisfied: Array<{ kind: string; name: string }> }> };

describe("POST /api/prompts/export", () => {
  it("exports every prompt, or only the ids asked for, with no ids or counters", async () => {
    const { db, app } = setup();
    const a = insertPrompt(db, { name: "A", body: "a", tags: ["x"] });
    insertPrompt(db, { name: "B", body: "b" });
    recordPromptUse(db, a);
    const all = (await (await app.handle(post("/export", {}))).json()) as { format: string; version: number; prompts: Array<{ name: string }> };
    expect(all).toMatchObject({ format: "cortex-prompts", version: 1 });
    expect(all.prompts.map((p) => p.name).sort()).toEqual(["A", "B"]);
    const one = (await (await app.handle(post("/export", { ids: [a] }))).json()) as { prompts: Array<Record<string, unknown>> };
    expect(one.prompts).toHaveLength(1);
    expect(Object.keys(one.prompts[0] ?? {}).sort()).toEqual(["attachments", "body", "name", "tags", "type"]);
  });

  it("names attached MCP servers so another Cortex can find them", async () => {
    const { db, app } = setup();
    upsertMcpServer(db, "srv-1", { name: "github", transport: "stdio", command: "x" });
    insertPrompt(db, { name: "A", body: "a", attachments: { mcpServerIds: ["srv-1"] } });
    const doc = (await (await app.handle(post("/export", {}))).json()) as { prompts: Array<{ mcpServerNames?: Record<string, string> }> };
    expect(doc.prompts[0]?.mcpServerNames).toEqual({ "srv-1": "github" });
  });
});

describe("POST /api/prompts/import", () => {
  const fileOf = async (app: { handle: (r: Request) => Promise<Response> }) => JSON.stringify(await (await app.handle(post("/export", {}))).json());

  it("preview changes nothing; import applies the same plan; a second import under skip creates nothing", async () => {
    const src = setup();
    insertPrompt(src.db, { name: "A", body: "a", attachments: { tools: ["git", "ghost-set"], strategy: "reactive" } });
    const text = await fileOf(src.app);

    const dst = setup();
    const preview = (await (await dst.app.handle(post("/import/preview", { text }))).json()) as { plan: Plan };
    expect(preview.plan.counts).toMatchObject({ create: 1 });
    expect(preview.plan.items[0]?.unsatisfied).toEqual([{ kind: "tool", name: "ghost-set" }]);
    expect(listPrompts(dst.db)).toHaveLength(0);

    const applied = (await (await dst.app.handle(post("/import", { text }))).json()) as { outcome: { created: number }; plan: Plan };
    expect(applied.outcome.created).toBe(1);
    expect(applied.plan).toEqual(preview.plan);
    expect(listPrompts(dst.db)[0]?.attachments.tools).toEqual(["git", "ghost-set"]);

    const again = (await (await dst.app.handle(post("/import", { text, collision: "skip" }))).json()) as { outcome: { created: number; skipped: number } };
    expect(again.outcome).toMatchObject({ created: 0, skipped: 1 });
    const renamed = (await (await dst.app.handle(post("/import", { text, collision: "rename" }))).json()) as { plan: Plan };
    expect(renamed.plan.items[0]?.finalName).toBe("A (2)");
    expect(listPrompts(dst.db).map((p) => p.name).sort()).toEqual(["A", "A (2)"]);
  });

  it("refuses a bad file with 422 and a reason, and changes nothing", async () => {
    const { db, app } = setup();
    for (const [text, reason] of [
      ["nope", "not-json"],
      [JSON.stringify({ format: "cortex-prompts", version: 9, prompts: [] }), "unsupported-version"],
      [" ".repeat(2_000_001), "too-large"],
    ] as const) {
      for (const path of ["/import", "/import/preview"]) {
        const res = await app.handle(post(path, { text }));
        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({ reason });
      }
    }
    expect(listPrompts(db)).toHaveLength(0);
  });

  it("a failing row returns an error and leaves the saved prompts as they were", async () => {
    const { db, app } = setup();
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON cortex_prompts WHEN NEW.name = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const text = JSON.stringify({ format: "cortex-prompts", version: 1, prompts: [{ name: "ok", body: "1" }, { name: "boom", body: "2" }] });
    const res = await app.handle(post("/import", { text }));
    expect(res.status).toBe(500);
    expect(listPrompts(db)).toHaveLength(0);
  });
});
