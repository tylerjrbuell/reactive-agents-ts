import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { openDatabase, applySchema } from "../db/schema.js";
import { insertPrompt, listPrompts, updatePrompt, deletePrompt, cleanAttachments } from "../db/prompt-queries.js";

describe("prompt-queries", () => {
  it("inserts and lists prompts", () => {
    const db = openDatabase(":memory:");
    insertPrompt(db, { name: "Research", body: "Research {{topic}} thoroughly.", tags: ["research"] });
    const list = listPrompts(db);
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe("Research");
    expect(list[0]?.body).toContain("{{topic}}");
  });

  it("deletes a prompt", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { name: "Temp", body: "Hello" });
    deletePrompt(db, id);
    expect(listPrompts(db)).toHaveLength(0);
  });

  it("stores and returns prompt type, defaulting to snippet", () => {
    const db = openDatabase(":memory:");
    insertPrompt(db, { name: "Sys", body: "You are a researcher.", type: "system" });
    insertPrompt(db, { name: "NoType", body: "Plain" });
    const list = listPrompts(db);
    expect(list.find((p) => p.name === "Sys")?.type).toBe("system");
    expect(list.find((p) => p.name === "NoType")?.type).toBe("snippet");
  });

  it("updates prompt type", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { name: "P", body: "Act as a pirate.", type: "snippet" });
    updatePrompt(db, id, { name: "P", body: "Act as a pirate.", type: "persona" });
    expect(listPrompts(db)[0]?.type).toBe("persona");
  });

  it("migrates legacy cortex_prompts table without type column", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE cortex_prompts (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        name        TEXT    NOT NULL DEFAULT '',
        body        TEXT    NOT NULL,
        tags        TEXT    NOT NULL DEFAULT '[]',
        created_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000),
        updated_at  INTEGER NOT NULL DEFAULT (unixepoch('now','subsec') * 1000)
      )
    `);
    db.exec("INSERT INTO cortex_prompts (name, body) VALUES ('Legacy', 'old prompt')");
    applySchema(db);
    const list = listPrompts(db);
    expect(list[0]?.name).toBe("Legacy");
    expect(list[0]?.type).toBe("snippet");
  });
});

describe("prompt attachments (tools a prompt brings)", () => {
  it("round-trips attached tools and MCP servers through insert, list and update", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, {
      name: "Research",
      body: "Research the topic.",
      attachments: { tools: ["web-search", "git"], mcpServerIds: ["srv-1"] },
    });
    expect(listPrompts(db)[0]?.attachments).toEqual({ tools: ["web-search", "git"], mcpServerIds: ["srv-1"] });
    updatePrompt(db, id, { name: "Research", body: "Research the topic.", attachments: { tools: ["http-get"], mcpServerIds: [] } });
    expect(listPrompts(db)[0]?.attachments).toEqual({ tools: ["http-get"], mcpServerIds: [] });
  });

  it("defaults to no attachments and keeps them when an update omits the field", () => {
    const db = openDatabase(":memory:");
    const plain = insertPrompt(db, { name: "Plain", body: "Hi" });
    expect(listPrompts(db).find((p) => p.id === plain)?.attachments).toEqual({ tools: [], mcpServerIds: [] });
    const id = insertPrompt(db, { name: "A", body: "x", attachments: { tools: ["web-search"] } });
    updatePrompt(db, id, { name: "A2", body: "x" });
    expect(listPrompts(db).find((p) => p.id === id)?.attachments.tools).toEqual(["web-search"]);
  });

  it("cleans attachments: trims, dedupes, drops blanks and non-strings", () => {
    expect(cleanAttachments({ tools: [" web-search ", "web-search", "", 3, null], mcpServerIds: "nope" })).toEqual({ tools: ["web-search"], mcpServerIds: [] });
    expect(cleanAttachments(undefined)).toEqual({ tools: [], mcpServerIds: [] });
    expect(cleanAttachments("not json")).toEqual({ tools: [], mcpServerIds: [] });
  });

  it("adds attachments_json to a legacy table and old rows read as none", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE cortex_prompts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'snippet', tags TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`);
    db.exec("INSERT INTO cortex_prompts (name, body) VALUES ('Old', 'old')");
    applySchema(db);
    expect(listPrompts(db)[0]?.attachments).toEqual({ tools: [], mcpServerIds: [] });
  });
});

describe("prompt run hints (settings a prompt brings)", () => {
  const hints = {
    strategy: "plan-execute-reflect",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    workspace: "/home/me/project",
    skills: { paths: ["./skills"], activate: ["review"] },
  };

  it("round-trips strategy, provider, model, workspace and skills through insert, list and update", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { name: "Recipe", body: "Go", attachments: { tools: ["git"], ...hints } });
    expect(listPrompts(db)[0]?.attachments).toEqual({ tools: ["git"], mcpServerIds: [], ...hints });
    updatePrompt(db, id, { name: "Recipe", body: "Go", attachments: { strategy: "reactive" } });
    expect(listPrompts(db)[0]?.attachments).toEqual({ tools: [], mcpServerIds: [], strategy: "reactive" });
  });

  it("an unset hint is absent, so old rows and tool-only prompts read exactly as before", () => {
    expect(cleanAttachments({ tools: ["a"], strategy: "  ", model: 3, workspace: "", skills: { paths: [], activate: [] } })).toEqual({ tools: ["a"], mcpServerIds: [] });
    expect(cleanAttachments(JSON.stringify({ tools: ["a"], mcpServerIds: [] }))).toEqual({ tools: ["a"], mcpServerIds: [] });
  });

  it("validates the hints: trims strings, cleans skill lists, drops wrong types, bounds length", () => {
    const out = cleanAttachments({ strategy: " plan-execute-reflect ", provider: 5, model: " m ", workspace: "x".repeat(5000), skills: { paths: [" a ", "a", 7], activate: "nope" } });
    expect(out.strategy).toBe("plan-execute-reflect");
    expect(out.provider).toBeUndefined();
    expect(out.model).toBe("m");
    expect(out.workspace).toBeUndefined();
    expect(out.skills).toEqual({ paths: ["a"], activate: [] });
  });

  it("an update that omits attachments keeps the stored hints", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { name: "A", body: "x", attachments: hints });
    updatePrompt(db, id, { name: "A2", body: "x" });
    expect(listPrompts(db)[0]?.attachments.strategy).toBe("plan-execute-reflect");
  });
});
