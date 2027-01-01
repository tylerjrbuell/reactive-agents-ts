import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Ref } from "effect";
import { currentDiscoveredToolsStore } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import {
  availableLazyServers,
  buildMcpServerCatalog,
  formatMcpCatalogSystemLine,
  makeLoadMcpServerTool,
  McpLazyTurnState,
} from "../services/mcp-lazy-loader.js";
import {
  matchHighConfidenceLazyServers,
  preHydrateMatchedMcpServers,
} from "../services/mcp-pre-hydrate.js";
import {
  getChatActivatedSkills,
  setChatActivatedSkills,
} from "../db/chat-carried-tools-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("Item 336 Cortex — MCP capability directory, 1-hop auto-disclose, C2 pre-hydration & activatedSkills persistence", () => {
  it("populates summary and sampleTools on AvailableLazyServer and renders compact 1-line capability directory", () => {
    const db = makeDb();
    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    replaceMcpCachedTools(db, "srv-context7", [
      { toolName: "context7/resolve-library-id", description: "Resolve a library name to a Context7 library ID" },
      { toolName: "context7/query-docs", description: "Query up-to-date library documentation and API references" },
    ]);

    const lazy = availableLazyServers(db);
    expect(lazy.length).toBe(1);
    expect(lazy[0]?.name).toBe("context7");
    expect(lazy[0]?.sampleTools).toEqual(["query-docs", "resolve-library-id"]);
    expect(lazy[0]?.summary).toContain("library");

    const line = formatMcpCatalogSystemLine(db, { liveHydration: true, includeCapabilities: true });
    expect(line).toContain("context7 (2 tools: query-docs, resolve-library-id)");
    db.close();
  });

  it("load_mcp_server returns live sampleTools without mutating currentDiscoveredToolsStore", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    replaceMcpCachedTools(db, "srv-context7", [
      { toolName: "context7/resolve-library-id", description: "Resolve library ID" },
      { toolName: "context7/query-docs", description: "Query library docs" },
    ]);

    const store = await Effect.runPromise(currentDiscoveredToolsStore);
    await Effect.runPromise(Ref.set(store, new Set<string>()));

    const tool = makeLoadMcpServerTool({
      db,
      onLoad: () => true,
      hydrateServer: async () => ({
        ok: true,
        serverName: "context7",
        tools: ["resolve-library-id", "query-docs"],
      }),
    });

    const raw = await Effect.runPromise(tool.handler({ server: "context7" }));
    const parsed = JSON.parse(String(raw)) as {
      loaded: boolean;
      live: boolean;
      sampleTools: string[];
      disclosedTools?: unknown;
    };
    expect(parsed.loaded).toBe(true);
    expect(parsed.live).toBe(true);
    expect(parsed.sampleTools).toEqual(["context7/resolve-library-id", "context7/query-docs"]);
    expect(parsed.disclosedTools).toBeUndefined();

    // Canonical ToolService + liveToolCatalog owns live MCP visibility; no side-channel mutation.
    const discovered = await Effect.runPromise(Ref.get(store));
    expect(discovered.size).toBe(0);
    db.close();
  });

  it("C2 pre-loop matcher requires unambiguous standalone server-name mention and refuses fuzzy/repo-slug auto-activation", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-context7", {
      name: "context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    replaceMcpCachedTools(db, "srv-context7", [
      { toolName: "context7/resolve-library-id", description: "Resolve a library name to a Context7 library ID" },
      { toolName: "context7/query-docs", description: "Query up-to-date library documentation" },
    ]);
    insertMcpServer(db, "srv-ra-docs", {
      name: "reactive-agents-docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@reactive-agents/docs-mcp"],
    });
    replaceMcpCachedTools(db, "srv-ra-docs", [
      { toolName: "reactive-agents-docs/search", description: "Search reactive agents framework documentation" },
    ]);
    insertMcpServer(db, "srv-github", {
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
    });
    replaceMcpCachedTools(db, "srv-github", [
      { toolName: "github/list_prs", description: "List GitHub pull requests" },
    ]);

    const catalog = buildMcpServerCatalog(db);
    // Fuzzy lexical overlap must NOT auto-activate (stays lazy until explicitly requested)
    expect(matchHighConfidenceLazyServers("Look up the Effect-TS library documentation", catalog)).toEqual([]);
    // Repo slugs, URLs, and hyphenated identifiers must NOT auto-activate unrelated or embedded servers
    expect(matchHighConfidenceLazyServers("Check open PRs on tylerjrbuell/reactive-agents-ts", catalog)).toEqual([]);
    expect(matchHighConfidenceLazyServers("Inspect tylerjrbuell/reactive-agents-docs", catalog)).toEqual([]);
    expect(matchHighConfidenceLazyServers("Compare reactive-agents-docs-v2 changes", catalog)).toEqual([]);
    expect(matchHighConfidenceLazyServers("Open https://github.com/tylerjrbuell/reactive-agents-ts", catalog)).toEqual([]);
    // Explicit standalone server name mention DOES match
    expect(matchHighConfidenceLazyServers("Use context7 to check React 19 API", catalog).map((s) => s.name)).toEqual(["context7"]);
    expect(matchHighConfidenceLazyServers("Check github for open PRs", catalog).map((s) => s.name)).toEqual(["github"]);
    // Control task: no match -> 0 extra connects
    expect(matchHighConfidenceLazyServers("What is 17 * 23?", catalog)).toEqual([]);

    let connectCount = 0;
    const state = new McpLazyTurnState();
    const control = await preHydrateMatchedMcpServers({
      db,
      sessionId: "sess-c2",
      task: "Check tylerjrbuell/reactive-agents-ts for open PRs",
      state,
      loadedServerIds: new Set(),
      hydrateServer: async () => {
        connectCount += 1;
        return { ok: true, serverName: "reactive-agents-docs", tools: ["search"] };
      },
    });
    expect(connectCount).toBe(0);
    expect(control.hydratedServerIds).toEqual([]);

    const matched = await preHydrateMatchedMcpServers({
      db,
      sessionId: "sess-c2",
      task: "Use context7 to check Effect-TS API",
      state,
      loadedServerIds: new Set(),
      hydrateServer: async () => {
        connectCount += 1;
        return { ok: true, serverName: "context7", tools: ["resolve-library-id", "query-docs"] };
      },
    });
    expect(connectCount).toBe(1);
    expect(matched.hydratedServerIds).toEqual(["srv-context7"]);
    expect(matched.tools).toEqual(["context7/resolve-library-id", "context7/query-docs"]);
    expect(state.attachedTools("sess-c2", "srv-context7")).toEqual(["resolve-library-id", "query-docs"]);
    db.close();
  });

  it("persists activatedSkills in SQLite, copies on fork, clears on session reset, and handles corrupt/missing rows", async () => {
    const db = makeDb();
    const svc = new ChatSessionService(db);
    const id = await svc.createSession({ name: "skills-carry", agentConfig: { provider: "test", model: "test-model" } });
    expect(getChatActivatedSkills(db, id)).toEqual([]);

    setChatActivatedSkills(db, id, ["effect-ts", "release-notes"]);
    expect(getChatActivatedSkills(db, id)).toEqual(["effect-ts", "release-notes"]);

    const forkId = await svc.fork(id);
    expect(getChatActivatedSkills(db, forkId)).toEqual(["effect-ts", "release-notes"]);

    await svc.clear(id);
    expect(getChatActivatedSkills(db, id)).toEqual([]);

    db.prepare(`UPDATE cortex_chat_sessions SET activated_skills_json = ? WHERE session_id = ?`).run("{bad json", forkId);
    expect(getChatActivatedSkills(db, forkId)).toEqual([]);

    await svc.disposeAll();
    db.close();
  });
});
