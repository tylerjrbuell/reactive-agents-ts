import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import {
  LOAD_MCP_SERVER_TOOL_NAME,
  McpLazyTurnState,
  composeLazyMcpExtensions,
  type HydrateMcpServerResult,
} from "../services/mcp-lazy-loader.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  insertMcpServer(db, "srv-notion", { name: "notion", transport: "stdio", command: "npx", args: ["-y", "notion-mcp"] });
  return db;
}

type Payload = Record<string, unknown>;

describe("load_mcp_server alreadyLoaded reports the tools actually attached", () => {
  it("returns the live-attached count and names (cache empty), without hydrating twice", async () => {
    const db = makeDb(); // no cached tools for the server: the discovery cache is empty
    const state = new McpLazyTurnState();
    let hydrations = 0;
    const hydrateServer = async (): Promise<HydrateMcpServerResult> => {
      hydrations += 1;
      return { ok: true, serverName: "notion", tools: ["search", "get_page", "create_page"] };
    };
    const compose = () =>
      composeLazyMcpExtensions({ sessionId: "s1", db, state, posture: "auto", hydrateServer })
        .extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME)!;

    const first = JSON.parse(String(await Effect.runPromise(compose().handler({ server: "notion" })))) as Payload;
    expect(first.loaded).toBe(true);
    expect(first.toolCount).toBe(3);

    // Same tool instance and a freshly composed one (next turn): both answer from what was attached.
    const tool = compose();
    for (const t of [tool, compose()]) {
      const again = JSON.parse(String(await Effect.runPromise(t.handler({ server: "notion" })))) as Payload;
      expect(again.alreadyLoaded).toBe(true);
      expect(again.toolCount).toBe(3);
      expect(again.sampleTools).toEqual(["notion/search", "notion/get_page", "notion/create_page"]);
    }
    expect(hydrations).toBe(1);
    db.close();
  });

  it("re-hydrates a server marked loaded that has no attached tools and an empty cache, instead of alreadyLoaded with 0 tools", async () => {
    const db = makeDb(); // empty discovery cache
    const state = new McpLazyTurnState();
    state.load("s3", "srv-notion"); // marked loaded (e.g. restored from a persisted turn) but nothing attached
    let hydrations = 0;
    const hydrateServer = async (): Promise<HydrateMcpServerResult> => {
      hydrations += 1;
      return { ok: true, serverName: "notion", tools: ["search", "get_page"] };
    };
    const tool = composeLazyMcpExtensions({ sessionId: "s3", db, state, posture: "auto", hydrateServer }).extraTools.find(
      (t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME,
    )!;
    const out = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "notion" })))) as Payload;
    expect(hydrations).toBe(1);
    expect(out.loaded).toBe(true);
    expect(out.alreadyLoaded).toBeUndefined();
    expect(out.toolCount).toBe(2);
    db.close();
  });

  it("reports the real hydration failure for an empty marked-loaded server, not alreadyLoaded", async () => {
    const db = makeDb();
    const state = new McpLazyTurnState();
    state.load("s4", "srv-notion");
    const hydrateServer = async (): Promise<HydrateMcpServerResult> => ({ ok: false, error: "spawn failed" });
    const tool = composeLazyMcpExtensions({ sessionId: "s4", db, state, posture: "auto", hydrateServer }).extraTools.find(
      (t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME,
    )!;
    const out = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "notion" })))) as Payload;
    expect(out.loaded).toBe(false);
    expect(out.alreadyLoaded).toBeUndefined();
    expect(out.error).toBe("spawn failed");
    db.close();
  });

  it("re-hydrates a server marked loaded when attachedTools is empty EVEN IF DB discovery cache is non-empty", async () => {
    const db = makeDb();
    replaceMcpCachedTools(db, "srv-notion", [
      { toolName: "notion/search", description: "Search Notion" },
      { toolName: "notion/get_page", description: "Get page" },
    ]);
    const state = new McpLazyTurnState();
    state.load("s-split-brain", "srv-notion"); // marked loaded, but 0 tools attached in live ToolService
    let hydrations = 0;
    const hydrateServer = async (): Promise<HydrateMcpServerResult> => {
      hydrations += 1;
      return { ok: true, serverName: "notion", tools: ["search", "get_page"] };
    };
    const tool = composeLazyMcpExtensions({
      sessionId: "s-split-brain",
      db,
      state,
      posture: "auto",
      hydrateServer,
    }).extraTools.find((t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME)!;

    const first = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "notion" })))) as Payload;
    expect(hydrations).toBe(1);
    expect(first.loaded).toBe(true);
    expect(first.live).toBe(true);
    expect(first.alreadyLoaded).toBeUndefined();
    expect(first.toolCount).toBe(2);

    // Second call after real live attachment returns alreadyLoaded without re-hydrating.
    const second = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "notion" })))) as Payload;
    expect(hydrations).toBe(1);
    expect(second.alreadyLoaded).toBe(true);
    expect(second.sampleTools).toEqual(["notion/search", "notion/get_page"]);
    db.close();
  });

  it("prefers attached tools over a stale discovery cache", async () => {
    const db = makeDb();
    const state = new McpLazyTurnState();
    state.recordAttached("s2", "srv-notion", ["a", "b"]);
    state.load("s2", "srv-notion");
    const tool = composeLazyMcpExtensions({ sessionId: "s2", db, state, posture: "auto" }).extraTools.find(
      (t) => t.definition.name === LOAD_MCP_SERVER_TOOL_NAME,
    )!;
    const out = JSON.parse(String(await Effect.runPromise(tool.handler({ server: "notion" })))) as Payload;
    expect(out.alreadyLoaded).toBe(true);
    expect(out.toolCount).toBe(2);
    expect(out.sampleTools).toEqual(["notion/a", "notion/b"]);
    db.close();
  });
});
