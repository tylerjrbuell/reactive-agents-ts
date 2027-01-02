import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools } from "../db/mcp-queries.js";
import { makeSqliteTrustGrantStore } from "../services/sqlite-trust-grant-store.js";
import { resolveChatToolSurface } from "../services/chat-tool-surface.js";

const makeMemoryDb = (): Database => {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
};

describe("Chat Inspector Tool Surface resolver (#653)", () => {
  it("returns configured effective tool surface before any run has fired (empty/pre-run state)", () => {
    const db = makeMemoryDb();
    const res = resolveChatToolSurface(db, {
      sessionId: "sess-prerun",
      agentConfig: { toolPosture: "auto" },
    });

    expect(res.source).toBe("session-config");
    expect(res.posture).toBe("auto");
    expect(res.mcpAutoDefaultNote).toBe("MCP read-only hints auto-run");
    expect(res.counts.active).toBeGreaterThan(0);
    for (const active of ["file-read", "web-search", "shell-execute", "spawn-agents", "manage-agents"]) {
      expect(res.rows.some((r) => r.name === active && r.status === "active" && r.source === "built-in")).toBe(true);
    }
    expect(res.rows.some((r) => r.name === "cortex" && r.status === "active")).toBe(false);
    expect(res.rows.find((r) => r.name === "http-get")).toMatchObject({ status: "excluded" });
    const picked = resolveChatToolSurface(db, {
      sessionId: "sess-prerun-picked",
      agentConfig: { toolPosture: "auto", tools: ["http-get"] },
    });
    expect(picked.rows.find((r) => r.name === "http-get")).toMatchObject({ status: "active" });
    // Plain answer-for-me also omits cortex; Bot Home, Forge (agentControl), and tools:['cortex'] include it.
    expect(
      resolveChatToolSurface(db, { sessionId: "sess-afm", agentConfig: { toolPosture: "answer-for-me" } }).rows.some(
        (r) => r.name === "cortex" && r.status === "active",
      ),
    ).toBe(false);
    for (const withCortex of [
      { toolPosture: "auto", isBotHomeChat: true },
      { toolPosture: "auto", agentControl: true },
      { toolPosture: "auto", tools: ["cortex"] },
    ]) {
      expect(
        resolveChatToolSurface(db, { sessionId: "sess-cortex", agentConfig: withCortex }).rows.some(
          (r) => r.name === "cortex" && r.status === "active",
        ),
      ).toBe(true);
    }
    // Meta-tools are on or off, never "lazy"; Plan mode adds the checklist and questions.
    for (const off of ["discover-tools", "recall"]) {
      expect(res.rows.find((r) => r.name === off)).toMatchObject({ status: "excluded" });
    }
    expect(res.counts.lazy).toBe(0);
    const activeIn = (agentConfig: Record<string, unknown>, mode: "plan" | "execute" = "execute") =>
      resolveChatToolSurface(db, { sessionId: "s", agentConfig, mode }).rows.filter((r) => r.status === "active").map((r) => r.name);
    expect(activeIn({ toolPosture: "auto" }, "plan")).toEqual(expect.arrayContaining(["request_user_input", "todo"]));
    expect(activeIn({ toolPosture: "auto", metaTools: { enabled: true, recall: true } })).toContain("recall");
    // An explicit setting wins over the posture, the same as in the built agent.
    expect(activeIn({ toolPosture: "auto", rawConfig: { userInteraction: true } })).toContain("request_user_input");
    expect(activeIn({ toolPosture: "read-only" })).toContain("request_user_input");
    expect(activeIn({ toolPosture: "read-only", rawConfig: { userInteraction: false } })).not.toContain("request_user_input");
    expect(activeIn({ toolPosture: "explicit", enableTools: false, tools: ["file-read"] })).toEqual([]);
    expect(activeIn({ toolPosture: "auto", rawConfig: { tools: { focusedTools: ["file-read"] } } }).sort()).toEqual(["file-read", "final-answer"]);

    const ro = resolveChatToolSurface(db, {
      sessionId: "sess-prerun-ro",
      agentConfig: { toolPosture: "read-only" },
    });
    expect(ro.posture).toBe("read-only");
    for (const active of ["file-read", "list-directory", "grep", "crypto-price", "http-get", "web-search"]) {
      expect(ro.rows.some((r) => r.name === active && r.status === "active")).toBe(true);
    }
    for (const excluded of ["file-write", "file-edit"]) {
      expect(ro.rows.some((r) => r.name === excluded && r.status === "excluded")).toBe(true);
    }
    db.close();
  });

  it("folds live ToolSurfaceResolvedEmitted events and annotates MCP tools + governing TrustGrant", async () => {
    const db = makeMemoryDb();

    // Seed an MCP server + cached tool with readOnlyHint annotation
    insertMcpServer(db, "srv-1", {
      name: "context7-docs",
      transport: "streamable-http",
      endpoint: "http://127.0.0.1:9999",
      trustMode: "trust-hints",
    });
    replaceMcpCachedTools(db, "srv-1", [
      {
        toolName: "context7-docs/query-documentation-with-very-long-method-name",
        description: "Query docs",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
    ]);

    // Seed a TrustGrant governing shell-execute
    const trustStore = makeSqliteTrustGrantStore(db);
    const grant = await Effect.runPromise(
      trustStore.upsert({
        scope: "workspace",
        scopeOwnerId: "workspace",
        workspaceRoot: "/tmp/repo",
        target: "shell:bun test",
      }),
    );

    // Seed a ToolSurfaceResolvedEmitted event for run-123
    db.prepare(
      `INSERT INTO cortex_events (agent_id, run_id, seq, type, payload, ts)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "agent-1",
      "run-123",
      1,
      "ToolSurfaceResolvedEmitted",
      JSON.stringify({
        iteration: 2,
        visible: [
          "file-read",
          "shell-execute",
          "context7-docs/query-documentation-with-very-long-method-name",
        ],
        callable: ["file-read", "shell-execute"],
        reasons: [
          { tool: "file-read", reason: "visible: required by task" },
          { tool: "shell-execute", reason: "visible: pinned lean core" },
          {
            tool: "context7-docs/query-documentation-with-very-long-method-name",
            reason: "hidden: listed in the tool index",
          },
          { tool: "github/delete-repository", reason: "hidden: forbidden-by-contract" },
        ],
      }),
      2000,
    );

    const res = resolveChatToolSurface(
      db,
      { sessionId: "sess-live", agentConfig: { toolPosture: "auto", workspace: "/tmp/repo" } },
      { runId: "run-123" },
    );

    expect(res.source).toBe("run-event");
    expect(res.iteration).toBe(2);
    expect(res.counts.owed).toBe(1);
    expect(res.counts.active).toBe(1);
    expect(res.counts.lazy).toBe(1);
    expect(res.counts.excluded).toBe(1);

    const mcpRow = res.rows.find((r) => r.name.startsWith("context7-docs/"));
    expect(mcpRow?.source).toBe("mcp:context7-docs");
    expect(mcpRow?.status).toBe("lazy");
    expect(mcpRow?.annotation).toBe("readOnlyHint");
    expect(mcpRow?.governingRule.kind).toBe("mcp-trust-mode");
    expect(mcpRow?.governingRule.trustMode).toBe("trust-hints");

    const shellRow = res.rows.find((r) => r.name === "shell-execute");
    expect(shellRow?.governingRule.kind).toBe("grant");
    expect(shellRow?.governingRule.grantId).toBe(grant.id);
    expect(shellRow?.governingRule.settingsHref).toBe("/settings?tab=trust");

    const unannotatedMcp = res.rows.find((r) => r.name === "github/delete-repository");
    expect(unannotatedMcp?.source).toBe("mcp:github");
    expect(unannotatedMcp?.annotation).toBe("unannotated");
    expect(unannotatedMcp?.status).toBe("excluded");

    db.close();
  });
});
