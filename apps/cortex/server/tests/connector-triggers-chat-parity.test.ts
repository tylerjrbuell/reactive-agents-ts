// Run: bun run repo test apps/cortex/server/tests/connector-triggers-chat-parity.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { insertMcpServer } from "../db/mcp-queries.js";
import { makeTriggersChatTools } from "../services/triggers-chat-tools.js";
import {
  clearConnectorResourceCache,
  type McpDiscoverySessionFactory,
} from "../services/connector-resource-discovery.js";
import { connectorsRouter } from "../api/connectors.js";
import { triggersRouter } from "../api/triggers.js";
import { installResourceEventEmitter, type CortexResourceName } from "../services/resource-events.js";

describe("Connector Triggers Chat Parity (list_connector_resources + create_connector_trigger)", () => {
  let db: Database;
  const resourceEvents: Array<{ resource: CortexResourceName; action?: string; id?: string }> = [];

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    clearConnectorResourceCache();
    resourceEvents.length = 0;
    installResourceEventEmitter((resource, action, id) => {
      resourceEvents.push({ resource, ...(action ? { action } : {}), ...(id ? { id } : {}) });
    });

    createGatewayAgent(
      db,
      "roadmap-bot",
      "Roadmap Bot",
      JSON.stringify({ prompt: "Track roadmap changes" }),
      null,
    );
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "streamable-http",
      endpoint: "https://mcp.notion.com/mcp",
    });
  });

  afterEach(() => {
    installResourceEventEmitter(null);
    clearConnectorResourceCache();
    db.close();
  });

  it("shares the exact same backend between Chat tools and REST endpoints and emits cortex.resource.changed", async () => {
    const sessionFactory: McpDiscoverySessionFactory = async () => ({
      listTools: async () => [
        { name: "notion/API-post-search", description: "Search Notion" },
        {
          name: "notion/query_database",
          description: "Query database",
          inputSchema: { type: "object", properties: { database_id: { type: "string" } }, required: ["database_id"] },
        },
      ],
      callTool: async (_toolName, args) => {
        const filterObj = args.filter as { value?: string } | undefined;
        if (filterObj?.value === "database") {
          return {
            results: [
              { id: "db-roadmap-42", object: "database", title: [{ plain_text: "Roadmap" }] },
            ],
          };
        }
        return { results: [] };
      },
      close: async () => {},
    });

    const tools = makeTriggersChatTools({
      db,
      discoveryOpts: { sessionFactory },
    });
    const listResourcesTool = tools.find((t) => t.definition.name === "list_connector_resources");
    const createConnTriggerTool = tools.find((t) => t.definition.name === "create_connector_trigger");
    expect(listResourcesTool).toBeDefined();
    expect(createConnTriggerTool).toBeDefined();

    // 1. Chat tool discovers live Notion Roadmap database
    const chatDiscRaw = await Effect.runPromise(
      listResourcesTool!.handler({ server: "notion", kind: "database" }),
    );
    const chatDisc = JSON.parse(String(chatDiscRaw)) as {
      ok: boolean;
      resources: readonly { id: string; label: string; kind: string }[];
      watchableTools: readonly { toolName: string; resourceArgKey?: string }[];
    };

    // 2. REST endpoint returns the exact same resource set
    const connApp = connectorsRouter(db, undefined, { sessionFactory });
    const restDiscRes = await connApp.handle(
      new Request("http://localhost/api/connectors/srv-notion/resources?kind=database"),
    );
    const restDisc = (await restDiscRes.json()) as {
      ok: boolean;
      resources: readonly { id: string; label: string; kind: string }[];
    };
    expect(chatDisc.ok).toBe(true);
    expect(chatDisc.resources).toEqual(restDisc.resources);
    expect(chatDisc.resources[0]?.id).toBe("db-roadmap-42");

    // 3. Chat tool creates the connector trigger via shared triggers.ts service
    const createdRaw = await Effect.runPromise(
      createConnTriggerTool!.handler({
        autonomicId: "roadmap-bot",
        server: "notion",
        name: "Watch Notion Roadmap",
        toolName: "notion/query_database",
        resourceId: "db-roadmap-42",
        resourceLabel: "Roadmap",
        resourceKind: "database",
        resourceArgKey: "database_id",
        intervalSec: 120,
        eventName: "notion.database.updated",
      }),
    );
    const created = JSON.parse(String(createdRaw)) as {
      ok: boolean;
      trigger: { id: string; kind: string; config: { mcpPoll?: { serverId: string; resourceId?: string; toolArgs?: Record<string, unknown> } } };
    };
    expect(created.ok).toBe(true);
    expect(created.trigger.kind).toBe("mcp_poll");
    expect(created.trigger.config.mcpPoll?.serverId).toBe("srv-notion");
    expect(created.trigger.config.mcpPoll?.resourceId).toBe("db-roadmap-42");
    expect(created.trigger.config.mcpPoll?.toolArgs).toEqual({ database_id: "db-roadmap-42" });

    // Emitted cortex.resource.changed so open UI panels live-refresh
    expect(
      resourceEvents.some(
        (e) => e.resource === "autonomics" && e.action === "trigger-create" && e.id === created.trigger.id,
      ),
    ).toBe(true);

    // 4. Visible immediately via GET /api/triggers
    const trigApp = triggersRouter(db, { db });
    const listRes = await trigApp.handle(new Request("http://localhost/api/triggers?autonomicId=roadmap-bot"));
    const listJson = (await listRes.json()) as { triggers: readonly { id: string; kind: string }[] };
    expect(listJson.triggers.some((t) => t.id === created.trigger.id && t.kind === "mcp_poll")).toBe(true);
  });
});
