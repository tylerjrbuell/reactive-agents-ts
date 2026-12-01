import { describe, it, expect } from "bun:test";
import { openDatabase } from "../db/schema.js";
import { insertPrompt, listPrompts, recordPromptUse } from "../db/prompt-queries.js";
import {
  MAX_FILE_PROMPTS,
  MAX_PROMPT_FILE_BYTES,
  PROMPT_FILE_FORMAT,
  PROMPT_FILE_VERSION,
  parsePromptFile,
  promptsToFile,
} from "../services/prompt-file.js";
import { applyPromptImport, planPromptImport, type ImportAvailability } from "../services/prompt-import.js";

const have: ImportAvailability = {
  tools: new Set(["web-search", "git", "all", "my-set"]),
  mcpServers: [{ id: "local-1", name: "github" }],
  strategies: new Set(["reactive", "plan-execute-reflect"]),
  providers: new Set(["ollama", "anthropic"]),
};

const file = (prompts: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ format: PROMPT_FILE_FORMAT, version: PROMPT_FILE_VERSION, exportedAt: "2026-12-01T00:00:00Z", prompts, ...extra });

const entryOf = (text: string) => {
  const r = parsePromptFile(text);
  if (!r.ok) throw new Error(r.message);
  return r.prompts;
};

describe("prompt file: round trip", () => {
  it("is lossless for name, body, type, tags, attachments and run hints, and carries no id or counters", () => {
    const db = openDatabase(":memory:");
    const attachments = {
      tools: ["web-search", "git"],
      mcpServerIds: ["local-1"],
      strategy: "reactive",
      provider: "ollama",
      model: "qwen3:4b",
      workspace: "/tmp/w",
      skills: { paths: ["./skills"], activate: ["review"] },
    };
    const id = insertPrompt(db, { name: "Release notes", body: "Write notes\nfor {{v}}", type: "task", tags: ["rel", "docs"], attachments });
    recordPromptUse(db, id);
    const text = JSON.stringify(promptsToFile(listPrompts(db), { serverName: (s) => (s === "local-1" ? "github" : undefined) }));
    expect(text).not.toContain("useCount");
    expect(text).not.toContain('"id"');
    const [entry] = entryOf(text);
    expect(entry).toMatchObject({ name: "Release notes", body: "Write notes\nfor {{v}}", type: "task", tags: ["rel", "docs"], attachments });
    expect(entry?.mcpServerNames).toEqual({ "local-1": "github" });
  });

  it("imports into a clean database with the same prompt", () => {
    const src = openDatabase(":memory:");
    insertPrompt(src, { name: "A", body: "body a", type: "persona", tags: ["x"], attachments: { tools: ["git"], strategy: "reactive" } });
    const dst = openDatabase(":memory:");
    const plan = planPromptImport([], entryOf(JSON.stringify(promptsToFile(listPrompts(src)))), "skip", have);
    expect(applyPromptImport(dst, plan)).toMatchObject({ ok: true, created: 1 });
    const [row] = listPrompts(dst);
    expect(row).toMatchObject({ name: "A", body: "body a", type: "persona", useCount: 0, lastUsedAt: null });
    expect(row?.attachments).toEqual({ tools: ["git"], mcpServerIds: [], strategy: "reactive" });
    expect(JSON.parse(row?.tags ?? "[]")).toEqual(["x"]);
  });
});

describe("prompt file: rejection", () => {
  const reason = (text: string) => {
    const r = parsePromptFile(text);
    return r.ok ? "ok" : r.reason;
  };
  it("refuses non-JSON, a foreign format, and a missing list", () => {
    expect(reason("not json")).toBe("not-json");
    expect(reason(JSON.stringify({ format: "other", version: 1, prompts: [] }))).toBe("not-a-prompt-file");
    expect(reason(JSON.stringify([]))).toBe("not-a-prompt-file");
    expect(reason(JSON.stringify({ format: PROMPT_FILE_FORMAT, version: 1 }))).toBe("not-a-prompt-file");
    expect(reason(JSON.stringify({ format: PROMPT_FILE_FORMAT, version: "1", prompts: [] }))).toBe("not-a-prompt-file");
  });
  it("refuses a newer version with a message naming both versions", () => {
    const r = parsePromptFile(file([{ body: "x" }], { version: 2 }));
    expect(r).toMatchObject({ ok: false, reason: "unsupported-version" });
    expect(r.ok ? "" : r.message).toContain("version 2");
  });
  it("refuses an oversize file and a file with too many prompts", () => {
    expect(reason(" ".repeat(MAX_PROMPT_FILE_BYTES + 1))).toBe("too-large");
    expect(reason(file(Array.from({ length: MAX_FILE_PROMPTS + 1 }, () => ({ body: "x" }))))).toBe("too-many-prompts");
    expect(reason(file(Array.from({ length: MAX_FILE_PROMPTS }, () => ({ body: "x" }))))).toBe("ok");
  });
  it("refuses an empty file and one where no prompt is usable, listing why", () => {
    expect(reason(file([]))).toBe("no-prompts");
    const r = parsePromptFile(file([{ body: "" }, 5, { body: 7 }]));
    expect(r).toMatchObject({ ok: false, reason: "no-prompts" });
    expect(r.ok ? 0 : r.problems?.length).toBe(3);
  });
});

describe("prompt file: hostile input", () => {
  it("skips unusable prompts with a position and keeps the rest", () => {
    const r = parsePromptFile(file([{ name: "ok", body: "fine" }, { name: 5, body: "x" }, { body: "y", type: "evil" }, { name: "n".repeat(201), body: "z" }]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.prompts.map((p) => p.name)).toEqual(["ok"]);
    expect(r.problems.map((p) => p.position)).toEqual([2, 3, 4]);
  });
  it("ignores unknown fields and never lets a prototype key through", () => {
    const text = '{"format":"cortex-prompts","version":1,"__proto__":{"polluted":1},"prompts":[{"name":"p","body":"b","id":9,"useCount":99,"constructor":{"x":1},"__proto__":{"polluted":2},"attachments":{"tools":["git"],"__proto__":{"polluted":3}},"mcpServerNames":{"__proto__":"x"}}]}';
    const [p] = entryOf(text);
    expect(p).toBeDefined();
    expect(Object.keys(p ?? {}).sort()).toEqual(["attachments", "body", "name", "tags", "type"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(p?.attachments).toEqual({ tools: ["git"], mcpServerIds: [] });
  });
  it("sanitizes: non-string attachment items dropped, lists capped, control characters removed", () => {
    const [p] = entryOf(
      file([
        {
          name: "a\u0000b",
          body: "x\u0007y\nz\t",
          tags: ["t", 5, "t", "u".repeat(51), ...Array.from({ length: 40 }, (_, i) => `g${i}`)],
          attachments: { tools: ["ok", 5, null, {}, ...Array.from({ length: 500 }, (_, i) => `t${i}`)], mcpServerIds: "nope", strategy: 5 },
        },
      ]),
    );
    expect(p?.name).toBe("ab");
    expect(p?.body).toBe("xy\nz");
    expect(p?.tags.length).toBe(20);
    expect(p?.tags).not.toContain("t".repeat(51));
    expect(p?.attachments.tools.length).toBe(100);
    expect(p?.attachments.mcpServerIds).toEqual([]);
    expect(p?.attachments.strategy).toBeUndefined();
  });
  it("stores a script body as plain text, untouched", () => {
    const [p] = entryOf(file([{ body: "<script>alert(1)</script> $(rm -rf /)" }]));
    expect(p?.body).toBe("<script>alert(1)</script> $(rm -rf /)");
  });
});

describe("planPromptImport", () => {
  const entries = (names: string[]) => names.map((name) => ({ name, body: `body ${name}`, type: "snippet" as const, tags: [], attachments: { tools: [], mcpServerIds: [] } }));
  const existing = [{ id: 7, name: "Alpha" }, { id: 8, name: "Beta" }];

  it("creates new names and applies the collision choice to existing ones", () => {
    const skip = planPromptImport(existing, entries(["alpha", "New"]), "skip", have);
    expect(skip.items.map((i) => i.action)).toEqual(["skip", "create"]);
    const rename = planPromptImport(existing, entries(["Alpha", "Alpha"]), "rename", have);
    expect(rename.items.map((i) => i.finalName)).toEqual(["Alpha (2)", "Alpha (3)"]);
    const over = planPromptImport(existing, entries(["Alpha"]), "overwrite", have);
    expect(over.items[0]).toMatchObject({ action: "overwrite", targetId: 7 });
    expect(over.counts).toEqual({ create: 0, skip: 0, rename: 0, overwrite: 1 });
  });

  it("never overwrites the same prompt twice from one file, and treats empty names as always new", () => {
    const over = planPromptImport(existing, entries(["Alpha", "ALPHA"]), "overwrite", have);
    expect(over.items.map((i) => i.action)).toEqual(["overwrite", "rename"]);
    const dupSkip = planPromptImport([], entries(["Z", "z"]), "skip", have);
    expect(dupSkip.items.map((i) => i.action)).toEqual(["create", "skip"]);
    expect(planPromptImport(existing, entries(["", ""]), "skip", have).counts.create).toBe(2);
  });

  it("reports attachments this machine cannot satisfy and keeps them", () => {
    const e = [
      {
        name: "R",
        body: "b",
        type: "task" as const,
        tags: [],
        attachments: { tools: ["git", "ghost-set", "github/open", "nope/x"], mcpServerIds: ["remote-9", "gone-2"], strategy: "tree-of-thought", provider: "ollama" },
        mcpServerNames: { "remote-9": "github", "gone-2": "jira" },
      },
    ];
    const [item] = planPromptImport([], e, "skip", have).items;
    expect(item?.unsatisfied).toEqual([
      { kind: "tool", name: "ghost-set" },
      { kind: "mcp-tool", name: "nope/x" },
      { kind: "mcp-server", name: "jira" },
      { kind: "strategy", name: "tree-of-thought" },
    ]);
    // "github" matched by name: re-pointed at the local id. "jira" is kept as data.
    expect(item?.attachments.mcpServerIds).toEqual(["local-1", "gone-2"]);
    expect(item?.attachedByName).toEqual(["github"]);
    expect(item?.attachments.tools).toContain("ghost-set");
  });
});

describe("applyPromptImport", () => {
  it("overwrite keeps the use counter and created time", () => {
    const db = openDatabase(":memory:");
    const id = insertPrompt(db, { name: "Alpha", body: "old" });
    recordPromptUse(db, id);
    recordPromptUse(db, id);
    const before = listPrompts(db)[0];
    const plan = planPromptImport(listPrompts(db), entryOf(file([{ name: "Alpha", body: "new", attachments: { tools: ["git"] } }])), "overwrite", have);
    expect(applyPromptImport(db, plan)).toMatchObject({ ok: true, overwritten: 1 });
    const rows = listPrompts(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, body: "new", useCount: 2, createdAt: before?.createdAt });
    expect(rows[0]?.attachments.tools).toEqual(["git"]);
  });

  it("is all or nothing: a failing row rolls the whole import back", () => {
    const db = openDatabase(":memory:");
    insertPrompt(db, { name: "Keep", body: "k" });
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON cortex_prompts WHEN NEW.name = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const plan = planPromptImport(listPrompts(db), entryOf(file([{ name: "first", body: "1" }, { name: "boom", body: "2" }, { name: "third", body: "3" }])), "skip", have);
    const out = applyPromptImport(db, plan);
    expect(out.ok).toBe(false);
    expect(listPrompts(db).map((p) => p.name)).toEqual(["Keep"]);
  });
});
