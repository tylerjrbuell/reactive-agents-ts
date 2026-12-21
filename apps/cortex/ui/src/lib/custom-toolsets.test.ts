import { describe, expect, test } from "bun:test";
import { customToolsetPicks, mergeCustomToolsets, toolsetServerName, type CustomToolset } from "./custom-toolsets.js";

describe("toolsetServerName", () => {
  test("shows the server's name, and the id only when the server is gone", () => {
    const servers = [{ serverId: "95847d91", name: "fakehub" }];
    expect(toolsetServerName("95847d91", servers)).toBe("fakehub");
    expect(toolsetServerName("gone-id", servers)).toBe("gone-id");
  });
});
import { createToolset, deleteToolset, fetchToolsets, patchToolset, type ApiCtx } from "./tools-page-data.js";
import { toolsetChoice, unlistedTools } from "./chat-quickbar.js";
import { TOOLS_TABS, toolsTabCounts } from "./tools-tabs.js";

const docs: CustomToolset = { id: 1, name: "docs-set", tools: ["file-read", "grep"], mcpServerIds: ["m1"] };

describe("mergeCustomToolsets", () => {
  test("custom toolsets sit beside the built-in aliases; a built-in name is never replaced", () => {
    const merged = mergeCustomToolsets({ web: ["web-search"] }, [docs, { id: 2, name: "web", tools: ["x"], mcpServerIds: [] }]);
    expect(merged).toEqual({ web: ["web-search"], "docs-set": ["file-read", "grep"] });
  });
});

describe("customToolsetPicks", () => {
  test("a pick per toolset, id = the name the server expands, label counts tools and servers", () => {
    expect(customToolsetPicks([docs])).toEqual([{ id: "docs-set", label: "docs-set (2 tools, 1 server)", icon: "tool" }]);
  });
});

describe("toolsetChoice for a custom toolset", () => {
  test("selects its own name (expanded on the server), not its members", () => {
    const choice = toolsetChoice("docs-set", ["file-read", "grep"], {}, [], new Set(["docs-set"]));
    expect(choice.tokens).toEqual(["docs-set"]);
    expect(choice.active).toBe(false);
    expect(toolsetChoice("docs-set", ["file-read", "grep"], {}, ["docs-set"], new Set(["docs-set"])).active).toBe(true);
    expect(choice.detail).toBe("file-read, grep");
  });

  test("without the custom set a toolset still selects its members", () => {
    expect(toolsetChoice("web", ["web-search"], {}, []).tokens).toEqual(["web-search"]);
  });

  test("a selected custom name is listed, so it can be unticked", () => {
    const listed = { builtinTools: [], toolsets: mergeCustomToolsets({}, [docs]), mcpServers: [] };
    expect(unlistedTools({ tools: ["docs-set"] }, listed)).toEqual([]);
  });
});

describe("toolsets API client", () => {
  const seen: { url: string; method: string; body: unknown }[] = [];
  const fake = (status: number, reply: unknown): ApiCtx => ({
    base: "http://c",
    fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify(reply), { status });
    }) as typeof fetch,
  });

  test("lists, creates, patches and deletes", async () => {
    expect(await fetchToolsets(fake(200, [docs]))).toEqual({ ok: true, value: [docs] });
    expect(await createToolset(fake(200, { id: 5 }), { name: "n", tools: ["grep"], mcpServerIds: [] })).toEqual({ ok: true, value: { id: 5, warnings: [] } });
    expect(await patchToolset(fake(200, { ok: true, warnings: ["notion/x is not in notion's tool list"] }), 5, { name: "n", tools: [] })).toEqual({ ok: true, value: { id: 5, warnings: ["notion/x is not in notion's tool list"] } });
    expect((await deleteToolset(fake(200, { ok: true }), 5)).ok).toBe(true);
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET http://c/api/toolsets",
      "POST http://c/api/toolsets",
      "PATCH http://c/api/toolsets/5",
      "DELETE http://c/api/toolsets/5",
    ]);
  });

  test("a refusal carries the server's sentence", async () => {
    expect(await createToolset(fake(400, { error: '"research" is a built-in toolset and cannot be redefined' }), { name: "research", tools: [], mcpServerIds: [] })).toEqual({
      ok: false,
      error: '"research" is a built-in toolset and cannot be redefined',
    });
  });
});

describe("Tools tabs", () => {
  test("a Toolsets tab sits after Custom tools and carries a count", () => {
    expect(TOOLS_TABS.map((t) => t.id)).toEqual(["servers", "connectors", "custom", "toolsets", "catalog"]);
    expect(toolsTabCounts(TOOLS_TABS, { servers: 1, connectors: 8, custom: 2, toolsets: 3, catalog: 4 }, false).map((t) => t.count)).toEqual([1, 8, 2, 3, 4]);
  });
});
