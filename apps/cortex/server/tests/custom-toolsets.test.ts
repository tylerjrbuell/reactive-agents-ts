import { afterEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { openDatabase } from "../db/schema.js";
import { insertToolset, listToolsets, validateToolsetInput } from "../db/toolset-queries.js";
import { toolsetRouter } from "../api/toolsets.js";
import { expandCustomToolsets, useToolsetDatabase } from "../services/custom-toolsets.js";
import { mergeCortexUiToolNames } from "../services/cortex-agent-config.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";
import { cortexAgentSource } from "../services/cortex-agent-source.js";
import { insertMcpServer } from "../db/mcp-queries.js";

afterEach(() => useToolsetDatabase(null));

const BASE = "http://localhost/api/toolsets";
const send = (method: string, path: string, body?: unknown) =>
  new Request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("validateToolsetInput", () => {
  const ok = (name: string, tools: string[] = ["web-search"], others: string[] = []) =>
    validateToolsetInput({ name, tools }, others);

  it("accepts a kebab-case name and dedupes members", () => {
    const r = validateToolsetInput({ name: "  my-set ", tools: ["web-search", "web-search", " grep "], mcpServerIds: ["a", "a"] }, []);
    expect(r).toEqual({ ok: true, name: "my-set", tools: ["web-search", "grep"], mcpServerIds: ["a"], warnings: [] });
  });

  it("rejects bad names", () => {
    for (const n of ["", "My Set", "UPPER", "has_underscore", "-lead", "x".repeat(41)]) {
      expect(ok(n).ok).toBe(false);
    }
  });

  it("cannot shadow a built-in alias, a shell preset or the all-token", () => {
    for (const n of ["research", "web", "file", "read", "code", "git", "all"]) {
      const r = ok(n);
      expect(r.ok).toBe(false);
    }
  });

  it("cannot shadow a built-in tool name", () => {
    expect(ok("web-search").ok).toBe(false);
  });

  it("disallows nesting: a member may not be a custom toolset (or itself)", () => {
    expect(ok("outer", ["inner"], ["inner"]).ok).toBe(false);
    expect(ok("loop", ["loop"], []).ok).toBe(false);
  });

  it("allows built-in aliases and MCP names as members", () => {
    expect(ok("mixed", ["git", "research", "srv/tool"]).ok).toBe(true);
  });

  it("holds a large granular MCP pick and rejects (never silently truncates) past the cap", () => {
    const some = Array.from({ length: 150 }, (_, i) => `t${i}`);
    const r = validateToolsetInput({ name: "big", tools: some }, []);
    expect(r.ok && r.tools.length).toBe(150);
    const many = Array.from({ length: 300 }, (_, i) => `t${i}`);
    expect(validateToolsetInput({ name: "big", tools: many }, []).ok).toBe(false);
  });
});

describe("/api/toolsets CRUD", () => {
  const makeApp = () => new Elysia().use(toolsetRouter(openDatabase(":memory:")));

  it("creates, lists, patches and deletes", async () => {
    const app = makeApp();
    const created = await app.handle(send("POST", "", { name: "docs-set", tools: ["file-read", "git"], mcpServerIds: ["m1"] }));
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: number };

    const list = async () => (await (await app.handle(send("GET", ""))).json()) as Array<{ id: number; name: string; tools: string[]; mcpServerIds: string[]; custom: boolean }>;
    expect((await list())[0]).toMatchObject({ id, name: "docs-set", tools: ["file-read", "git"], mcpServerIds: ["m1"], custom: true });

    const patched = await app.handle(send("PATCH", `/${id}`, { name: "docs-set", tools: ["file-read"] }));
    expect(patched.status).toBe(200);
    expect((await list())[0]?.tools).toEqual(["file-read"]);
    expect((await list())[0]?.mcpServerIds).toEqual(["m1"]);

    expect((await app.handle(send("DELETE", `/${id}`))).status).toBe(200);
    expect(await list()).toEqual([]);
  });

  it("refuses a built-in alias name, a duplicate name and a nested toolset with 400", async () => {
    const app = makeApp();
    expect((await app.handle(send("POST", "", { name: "research", tools: ["grep"] }))).status).toBe(400);
    expect((await app.handle(send("POST", "", { name: "a-set", tools: ["grep"] }))).status).toBe(200);
    expect((await app.handle(send("POST", "", { name: "a-set", tools: ["file-read"] }))).status).toBe(400);
    expect((await app.handle(send("POST", "", { name: "b-set", tools: ["a-set"] }))).status).toBe(400);
  });

  it("404s a patch or delete of a missing toolset", async () => {
    const app = makeApp();
    expect((await app.handle(send("PATCH", "/99", { name: "x-set", tools: [] }))).status).toBe(404);
    expect((await app.handle(send("DELETE", "/99"))).status).toBe(404);
  });
});

describe("expandCustomToolsets (pure)", () => {
  const defs = new Map([["docs-set", { tools: ["file-read", "git"], mcpServerIds: ["m1"] }]]);

  it("replaces a custom name with its members and collects MCP ids", () => {
    expect(expandCustomToolsets(["docs-set", "web-search"], defs)).toEqual({
      tools: ["file-read", "git", "web-search"],
      mcpServerIds: ["m1"],
    });
  });

  it("keeps an unknown name (the framework reports it), never drops it", () => {
    expect(expandCustomToolsets(["ghost-set", "grep"], defs).tools).toEqual(["ghost-set", "grep"]);
  });

  it("dedupes and is idempotent", () => {
    const once = expandCustomToolsets(["docs-set", "git"], defs);
    expect(once.tools).toEqual(["file-read", "git"]);
    expect(expandCustomToolsets(once.tools, defs).tools).toEqual(once.tools);
  });
});

describe("expansion at the build boundary", () => {
  const seed = () => {
    const db = openDatabase(":memory:");
    insertMcpServer(db, "m1", { name: "srv", transport: "stdio", command: "echo" });
    insertToolset(db, { name: "docs-set", tools: ["file-read", "shell-execute"], mcpServerIds: ["m1"] });
    useToolsetDatabase(db);
    return db;
  };

  it("mergeCortexUiToolNames expands a custom toolset name", () => {
    seed();
    expect(mergeCortexUiToolNames(["docs-set", "grep"], undefined)).toEqual(["file-read", "shell-execute", "grep"]);
    expect(mergeCortexUiToolNames(["docs-set"], "extra-tool")).toEqual(["file-read", "shell-execute", "extra-tool"]);
  });

  it("the built AgentConfig carries the real tools and the toolset's MCP servers, never the toolset name", () => {
    seed();
    const cfg = cortexParamsToAgentConfig({ provider: "test", tools: ["docs-set"] });
    const allowed = cfg.tools?.allowedTools ?? [];
    expect(allowed).toContain("file-read");
    expect(allowed).toContain("shell-execute");
    expect(allowed).not.toContain("docs-set");
    expect(cfg.mcpServers?.map((s) => s.name)).toEqual(["srv"]);
  });

  it("does not duplicate an MCP server already resolved from the config", () => {
    seed();
    const cfg = cortexParamsToAgentConfig({
      provider: "test",
      tools: ["docs-set"],
      mcpConfigs: [{ name: "srv", transport: "stdio", command: "echo" }],
    });
    expect(cfg.mcpServers?.length).toBe(1);
  });

  it("export-as-code emits the real tool names, not the Cortex-only toolset name", () => {
    seed();
    const { source } = cortexAgentSource({ provider: "test", tools: ["docs-set"] });
    expect(source).toContain("file-read");
    expect(source).not.toContain("docs-set");
  });

  it("without a registered database nothing expands", () => {
    expect(mergeCortexUiToolNames(["docs-set"], undefined)).toEqual(["docs-set"]);
  });

  it("listToolsets reflects what the boundary reads", () => {
    const db = seed();
    expect(listToolsets(db).map((r) => r.name)).toEqual(["docs-set"]);
  });
});
