// Run: bun run repo test apps/cortex/server/tests/connector-resource-discovery.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, replaceMcpCachedTools, setMcpServerEnabled } from "../db/mcp-queries.js";
import {
  clearConnectorResourceCache,
  discoverConnectorResources,
  listEnabledConnectorSummaries,
  type LiveMcpToolDescriptor,
  type McpDiscoverySessionFactory,
} from "../services/connector-resource-discovery.js";
import { connectorsRouter } from "../api/connectors.js";

describe("connector-resource-discovery", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    clearConnectorResourceCache();
  });

  afterEach(() => {
    clearConnectorResourceCache();
    db.close();
  });

  it("discovers Notion databases and pages via declarative built-in recipe", async () => {
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "streamable-http",
      endpoint: "https://mcp.notion.com/mcp",
    });

    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const sessionFactory: McpDiscoverySessionFactory = async () => ({
      listTools: async (): Promise<readonly LiveMcpToolDescriptor[]> => [
        { name: "notion/API-post-search", description: "Search Notion pages and databases" },
        {
          name: "notion/query_database",
          description: "Query rows in a Notion database",
          inputSchema: { type: "object", properties: { database_id: { type: "string" } }, required: ["database_id"] },
        },
      ],
      callTool: async (toolName, args) => {
        calls.push({ tool: toolName, args });
        const filterObj = args.filter as { value?: string } | undefined;
        if (filterObj?.value === "database") {
          return {
            results: [
              { id: "db-roadmap", object: "database", title: [{ plain_text: "Product Roadmap" }], last_edited_time: "2026-12-21T10:00:00Z" },
              { id: "db-bugs", object: "database", title: [{ plain_text: "Bug Tracker" }], last_edited_time: "2026-12-21T11:00:00Z" },
            ],
          };
        }
        return {
          results: [
            { id: "pg-runbook", object: "page", properties: { title: { title: [{ plain_text: "Incident Runbook" }] } } },
          ],
        };
      },
      close: async () => {},
    });

    const res = await Effect.runPromise(
      discoverConnectorResources(db, { serverIdOrName: "srv-notion" }, { sessionFactory }),
    );

    expect(res.ok).toBe(true);
    expect(res.status).toBe("ok");
    expect(res.connectorKind).toBe("notion");
    expect(res.cached).toBe(false);
    expect(res.resources).toHaveLength(3);
    expect(res.resources.map((r) => ({ id: r.id, label: r.label, kind: r.kind }))).toEqual([
      { id: "db-roadmap", label: "Product Roadmap", kind: "database" },
      { id: "db-bugs", label: "Bug Tracker", kind: "database" },
      { id: "pg-runbook", label: "Incident Runbook", kind: "page" },
    ]);
    expect(res.watchableTools.some((t) => t.rawName === "query_database" && t.resourceArgKey === "database_id")).toBe(true);
    expect(calls.length).toBe(2);

    // Subsequent call within TTL serves from cache without invoking MCP again
    const cachedRes = await Effect.runPromise(
      discoverConnectorResources(db, { serverIdOrName: "notion", kind: "database", query: "roadmap" }, { sessionFactory }),
    );
    expect(cachedRes.cached).toBe(true);
    expect(cachedRes.resources).toHaveLength(1);
    expect(cachedRes.resources[0]?.id).toBe("db-roadmap");
    expect(calls.length).toBe(2);

    // ?refresh=1 bypasses cache
    const refreshed = await Effect.runPromise(
      discoverConnectorResources(db, { serverIdOrName: "srv-notion", refresh: true }, { sessionFactory }),
    );
    expect(refreshed.cached).toBe(false);
    expect(calls.length).toBe(4);
  });

  it("auto-adapts to an unknown custom MCP server by safely invoking zero-arg read-only tools", async () => {
    insertMcpServer(db, "srv-custom", {
      name: "acme-deploy",
      transport: "stdio",
      command: "node",
      args: ["acme-mcp.js"],
    });

    const calledTools: string[] = [];
    const sessionFactory: McpDiscoverySessionFactory = async () => ({
      listTools: async () => [
        { name: "delete_deployment", description: "Destructive tool — must NEVER be invoked" },
        {
          name: "get_deployment_logs",
          description: "Requires deployment_id",
          inputSchema: { type: "object", properties: { deployment_id: { type: "string" } }, required: ["deployment_id"] },
        },
        {
          name: "list_environments",
          description: "List deployment environments",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      callTool: async (toolName) => {
        calledTools.push(toolName);
        return JSON.stringify({
          items: [
            { id: "env-prod", name: "Production US-East", updated_at: "2026-12-21T12:00:00Z" },
            { id: "env-stage", name: "Staging EU", updated_at: "2026-12-21T11:30:00Z" },
          ],
        });
      },
      close: async () => {},
    });

    const res = await Effect.runPromise(
      discoverConnectorResources(db, { serverIdOrName: "srv-custom" }, { sessionFactory }),
    );

    expect(res.ok).toBe(true);
    expect(res.connectorKind).toBe("custom");
    expect(calledTools).toEqual(["list_environments"]);
    expect(res.resources.map((r) => ({ id: r.id, label: r.label, kind: r.kind }))).toEqual([
      { id: "env-prod", label: "Production US-East", kind: "environment" },
      { id: "env-stage", label: "Staging EU", kind: "environment" },
    ]);
    // Both read-only tools (even the one requiring deployment_id) are watchable; delete_deployment is excluded
    expect(res.watchableTools.map((t) => t.rawName)).toEqual(["get_deployment_logs", "list_environments"]);
  });

  it("degrades gracefully when server is disabled or disconnected and exposes REST endpoints", async () => {
    insertMcpServer(db, "srv-slack", {
      name: "slack",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "mcp/slack"],
    });
    replaceMcpCachedTools(db, "srv-slack", [
      { toolName: "slack/list_channels", description: "List Slack channels" },
    ]);

    const enabled = listEnabledConnectorSummaries(db);
    expect(enabled).toHaveLength(1);
    expect(enabled[0]?.serverId).toBe("srv-slack");
    expect(enabled[0]?.ready).toBe(true);

    const failingFactory: McpDiscoverySessionFactory = async () => {
      throw new Error("ECONNREFUSED 127.0.0.1:9999");
    };

    const app = connectorsRouter(db, undefined, { sessionFactory: failingFactory });

    const enabledRes = await app.handle(new Request("http://localhost/api/connectors/enabled"));
    expect(enabledRes.status).toBe(200);
    const enabledJson = (await enabledRes.json()) as { connectors: readonly { serverId: string; ready: boolean }[] };
    expect(enabledJson.connectors).toHaveLength(1);
    expect(enabledJson.connectors[0]?.ready).toBe(true);

    const discRes = await app.handle(new Request("http://localhost/api/connectors/srv-slack/resources"));
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as { ok: boolean; status: string; watchableTools: readonly unknown[] };
    expect(discJson.ok).toBe(false);
    expect(discJson.status).toBe("disconnected");
    expect(discJson.watchableTools).toHaveLength(1);

    setMcpServerEnabled(db, "srv-slack", false);
    const disabledRes = await Effect.runPromise(
      discoverConnectorResources(db, { serverIdOrName: "srv-slack" }, { sessionFactory: failingFactory }),
    );
    expect(disabledRes.ok).toBe(false);
    expect(disabledRes.status).toBe("disabled");
  });
});
