import { afterEach, describe, expect, it } from "bun:test";
import { openDatabase } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools, setMcpServerEnabled } from "../db/mcp-queries.js";
import { insertToolset, validateToolsetInput } from "../db/toolset-queries.js";
import { mcpSelectionOf, staleMcpTools, type McpServerInfo } from "../services/mcp-selection.js";
import { customToolsetMcp, useToolsetDatabase } from "../services/custom-toolsets.js";
import { cortexParamsToAgentConfig } from "../services/cortex-to-agent-config.js";

afterEach(() => useToolsetDatabase(null));

const notion: McpServerInfo = { serverId: "n1", name: "notion", enabled: true, tools: ["notion/search", "notion/fetch", "notion/create-pages"] };
const files: McpServerInfo = { serverId: "f1", name: "files", enabled: true, tools: ["files/read", "files/write"] };
const off: McpServerInfo = { serverId: "o1", name: "linear", enabled: false, tools: ["linear/list"] };

describe("mcpSelectionOf (pure)", () => {
  it("a server id with no tool of it named is a whole-server selection", () => {
    const s = mcpSelectionOf(["web-search"], ["n1"], [notion, files]);
    expect(s.servers).toEqual([{ serverId: "n1", name: "notion", enabled: true, mode: "all", tools: [] }]);
    expect(s.other).toEqual(["web-search"]);
  });

  it("naming tools of a server makes the selection granular, attached or not", () => {
    const s = mcpSelectionOf(["notion/search", "notion/fetch", "grep"], ["n1"], [notion]);
    expect(s.servers).toEqual([{ serverId: "n1", name: "notion", enabled: true, mode: "subset", tools: ["notion/search", "notion/fetch"] }]);
    expect(s.other).toEqual(["grep"]);
    // Named without the server id: the server is still selected (one derivation, not two).
    expect(mcpSelectionOf(["notion/search"], [], [notion]).servers.map((x) => x.serverId)).toEqual(["n1"]);
  });

  it("mixes whole and granular servers", () => {
    const s = mcpSelectionOf(["notion/search"], ["n1", "f1"], [notion, files]);
    expect(s.servers.map((x) => [x.serverId, x.mode])).toEqual([["n1", "subset"], ["f1", "all"]]);
  });

  it("an id no saved server has is reported, a name with no server is a plain tool name", () => {
    const s = mcpSelectionOf(["ghost/tool"], ["gone"], [notion]);
    expect(s.unknownServerIds).toEqual(["gone"]);
    expect(s.servers).toEqual([]);
    expect(s.other).toEqual(["ghost/tool"]);
  });

  it("dedupes ids and names, keeps first-seen order", () => {
    const s = mcpSelectionOf(["notion/fetch", "notion/fetch", "notion/search"], ["n1", "n1"], [notion]);
    expect(s.servers).toHaveLength(1);
    expect(s.servers[0]?.tools).toEqual(["notion/fetch", "notion/search"]);
  });

  it("a disabled server stays in the selection, flagged", () => {
    expect(mcpSelectionOf(["linear/list"], [], [off]).servers[0]).toMatchObject({ serverId: "o1", enabled: false, mode: "subset" });
  });
});

describe("staleMcpTools", () => {
  it("names chosen tools the server's cached list lacks; an empty cache warns about nothing", () => {
    const sel = mcpSelectionOf(["notion/search", "notion/gone"], [], [notion]);
    expect(staleMcpTools(sel, [notion])).toEqual(["notion/gone"]);
    const empty: McpServerInfo = { ...notion, tools: [] };
    expect(staleMcpTools(mcpSelectionOf(["notion/search"], [], [empty]), [empty])).toEqual([]);
  });
});

describe("validateToolsetInput with MCP members", () => {
  const servers = [notion];
  it("keeps a granular pick and warns (does not reject) about a tool the cache lacks", () => {
    const r = validateToolsetInput({ name: "notion-lite", tools: ["notion/search", "notion/gone"], mcpServerIds: ["n1"] }, [], servers);
    expect(r).toMatchObject({ ok: true, tools: ["notion/search", "notion/gone"], mcpServerIds: ["n1"] });
    expect(r.ok && r.warnings).toEqual(["notion/gone is not in notion's tool list (refresh the server in Lab > Tools > Servers)"]);
  });
  it("no warning for a known tool, none when the cache is empty", () => {
    expect(validateToolsetInput({ name: "a-set", tools: ["notion/search"] }, [], servers)).toMatchObject({ ok: true, warnings: [] });
    expect(validateToolsetInput({ name: "a-set", tools: ["notion/x"] }, [], [{ ...notion, tools: [] }])).toMatchObject({ ok: true, warnings: [] });
  });
  it("rejects a malformed server/tool member and an oversized list", () => {
    expect(validateToolsetInput({ name: "a-set", tools: ["notion/"] }, [], servers)).toMatchObject({ ok: false });
    expect(validateToolsetInput({ name: "a-set", tools: ["/x"] }, [], servers)).toMatchObject({ ok: false });
    const many = Array.from({ length: 400 }, (_, i) => `notion/t${i}`);
    expect(validateToolsetInput({ name: "a-set", tools: many }, [], servers)).toMatchObject({ ok: false });
    const seventySeven = Array.from({ length: 77 }, (_, i) => `notion/t${i}`);
    expect(validateToolsetInput({ name: "a-set", tools: seventySeven }, [], servers)).toMatchObject({ ok: true });
  });
  it("backward compatible: a toolset with no MCP members validates as before", () => {
    expect(validateToolsetInput({ name: "old-set", tools: ["web-search"], mcpServerIds: ["x"] }, [])).toEqual({
      ok: true, name: "old-set", tools: ["web-search"], mcpServerIds: ["x"], warnings: [],
    });
  });
});

describe("build funnel: the final MCP tool surface", () => {
  const seed = () => {
    const db = openDatabase(":memory:");
    insertMcpServer(db, "n1", { name: "notion", transport: "stdio", command: "echo" });
    insertMcpServer(db, "f1", { name: "files", transport: "stdio", command: "echo" });
    replaceMcpCachedTools(db, "n1", ["notion/search", "notion/fetch", "notion/create-pages"].map((toolName) => ({ toolName })));
    replaceMcpCachedTools(db, "f1", ["files/read", "files/write"].map((toolName) => ({ toolName })));
    useToolsetDatabase(db);
    return db;
  };

  it("granular: the server connects and only the chosen tools are allowed", () => {
    const db = seed();
    insertToolset(db, { name: "notion-lite", tools: ["notion/search", "notion/fetch"], mcpServerIds: ["n1"] });
    const cfg = cortexParamsToAgentConfig({ provider: "test", tools: ["notion-lite"] });
    expect(cfg.mcpServers?.map((s) => s.name)).toEqual(["notion"]);
    const allowed = cfg.tools?.allowedTools ?? [];
    expect(allowed.filter((n) => n.startsWith("notion/"))).toEqual(["notion/search", "notion/fetch"]);
  });

  it("granular names without the server id still connect the server", () => {
    const db = seed();
    insertToolset(db, { name: "notion-lite", tools: ["notion/search"], mcpServerIds: [] });
    const cfg = cortexParamsToAgentConfig({ provider: "test", tools: ["notion-lite"] });
    expect(cfg.mcpServers?.map((s) => s.name)).toEqual(["notion"]);
  });

  it("whole server: connected with no tool of it named (the framework then exposes all of them)", () => {
    const db = seed();
    insertToolset(db, { name: "all-files", tools: [], mcpServerIds: ["f1"] });
    const cfg = cortexParamsToAgentConfig({ provider: "test", tools: ["all-files"] });
    expect(cfg.mcpServers?.map((s) => s.name)).toEqual(["files"]);
    expect((cfg.tools?.allowedTools ?? []).some((n) => n.startsWith("files/"))).toBe(false);
  });

  it("mixed: one server whole, one granular", () => {
    const db = seed();
    insertToolset(db, { name: "mix", tools: ["notion/search"], mcpServerIds: ["n1", "f1"] });
    const cfg = cortexParamsToAgentConfig({ provider: "test", tools: ["mix"] });
    expect(cfg.mcpServers?.map((s) => s.name).sort()).toEqual(["files", "notion"]);
    const allowed = cfg.tools?.allowedTools ?? [];
    expect(allowed).toContain("notion/search");
    expect(allowed.some((n) => n.startsWith("files/"))).toBe(false);
  });

  it("a disabled server is not started and is reported with its chosen tools", () => {
    const db = seed();
    setMcpServerEnabled(db, "n1", false);
    insertToolset(db, { name: "notion-lite", tools: ["notion/search"], mcpServerIds: ["n1"] });
    const r = customToolsetMcp(["notion-lite"]);
    expect(r.configs).toEqual([]);
    expect(r.unavailable).toEqual([{ serverId: "n1", name: "notion", tools: ["notion/search"] }]);
    expect(cortexParamsToAgentConfig({ provider: "test", tools: ["notion-lite"] }).mcpServers ?? []).toEqual([]);
  });

  it("backward compatible: a toolset with only mcpServerIds behaves as before", () => {
    const db = seed();
    insertToolset(db, { name: "old", tools: ["file-read"], mcpServerIds: ["f1"] });
    const r = customToolsetMcp(["old"]);
    expect(r.configs.map((c) => c.name)).toEqual(["files"]);
    expect(r.unavailable).toEqual([]);
  });
});
