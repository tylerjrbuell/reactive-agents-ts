import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { applySchema } from "../db/schema.js";
import {
  insertMcpServer,
  recordMcpCheck,
  replaceMcpCachedTools,
  setMcpServerEnabled,
} from "../db/mcp-queries.js";
import {
  CONNECTOR_PRESETS,
  getConnectorGalleryItem,
  listConnectorGallery,
} from "../services/connector-gallery.js";
import { connectorsRouter } from "../api/connectors.js";
import { makeDeskChatTools } from "../services/cortex-desk-chat-tools.js";
import { matchDeskSkillPacks } from "../services/cortex-desk-skills.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

describe("connector-gallery service & API", () => {
  it("exposes all 8 curated presets with categories, transports, Docker refs, and webhook presets", () => {
    const ids = CONNECTOR_PRESETS.map((p) => p.id);
    expect(ids).toEqual([
      "github",
      "slack",
      "linear",
      "notion",
      "google",
      "discord",
      "playwright",
      "umami",
    ]);

    const github = CONNECTOR_PRESETS.find((p) => p.id === "github")!;
    expect(github.transports).toContain("docker");
    expect(github.dockerImage).toBeTruthy();
    expect(github.webhookEvents.map((e) => e.eventName)).toContain("github.pr.opened");
    expect(github.webhookEvents.map((e) => e.eventName)).toContain("github.ci.failed");

    const linear = CONNECTOR_PRESETS.find((p) => p.id === "linear")!;
    expect(linear.webhookEvents.map((e) => e.eventName)).toContain("linear.issue.created");

    const playwright = CONNECTOR_PRESETS.find((p) => p.id === "playwright")!;
    expect(playwright.transports).toContain("docker");
  });

  it("merges live SQLite MCP server status (connected, available-lazy, disabled, needs-sign-in, not-configured) and detects Docker transport", () => {
    const db = makeDb();

    // 1. GitHub configured via Docker + ok probe -> connected + isDocker
    insertMcpServer(db, "srv-gh", {
      name: "github",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_CANARY_SECRET_VALUE_999" },
    });
    recordMcpCheck(db, "srv-gh", { status: "ok" });
    replaceMcpCachedTools(db, "srv-gh", [
      { toolName: "github/list_prs", description: "List pull requests" },
      { toolName: "github/get_issue", description: "Get issue" },
    ]);

    // 2. Slack configured & enabled, never probed -> available-lazy
    insertMcpServer(db, "srv-slack", {
      name: "slack",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-slack"],
      env: { SLACK_BOT_TOKEN: "xoxb-CANARY-SLACK-777" },
    });

    // 3. Notion configured & disabled -> disabled
    insertMcpServer(db, "srv-notion", {
      name: "notion",
      transport: "streamable-http",
      endpoint: "https://mcp.notion.com/mcp",
      headers: { Authorization: "Bearer CANARY_NOTION_HEADER_888" },
    });
    setMcpServerEnabled(db, "srv-notion", false);

    // 4. Linear configured & failed with 401 -> needs-sign-in
    insertMcpServer(db, "srv-linear", {
      name: "linear",
      transport: "streamable-http",
      endpoint: "https://mcp.linear.app/sse",
    });
    recordMcpCheck(db, "srv-linear", {
      status: "error",
      error: "HTTP 401 Unauthorized: OAuth sign-in required",
    });

    const items = listConnectorGallery(db);
    const byId = new Map(items.map((i) => [i.id, i]));

    expect(byId.get("github")?.status).toBe("connected");
    expect(byId.get("github")?.isDocker).toBe(true);
    expect(byId.get("github")?.activeTransport).toBe("docker");
    expect(byId.get("github")?.configuredServerId).toBe("srv-gh");
    expect(byId.get("github")?.cachedToolCount).toBe(2);
    expect(byId.get("github")?.configuredEnvKeys).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);

    expect(byId.get("slack")?.status).toBe("available-lazy");
    expect(byId.get("notion")?.status).toBe("disabled");
    expect(byId.get("notion")?.configuredHeaderKeys).toEqual(["Authorization"]);
    expect(byId.get("linear")?.status).toBe("needs-sign-in");
    expect(byId.get("discord")?.status).toBe("not-configured");
    expect(byId.get("umami")?.status).toBe("not-configured");

    // Canary secret non-leakage check
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain("ghp_CANARY_SECRET_VALUE_999");
    expect(serialized).not.toContain("xoxb-CANARY-SLACK-777");
    expect(serialized).not.toContain("CANARY_NOTION_HEADER_888");

    expect(getConnectorGalleryItem(db, "github")?.status).toBe("connected");
    expect(getConnectorGalleryItem(db, "nonexistent")).toBeNull();
    db.close();
  });

  it("GET /api/connectors and /api/connectors/:id return live merged gallery without secrets", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-gh", {
      name: "github",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "ghcr.io/github/github-mcp-server"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_API_CANARY_SECRET_12345" },
    });

    const app = connectorsRouter(db);
    const listRes = await app.handle(new Request("http://localhost/api/connectors"));
    expect(listRes.status).toBe(200);
    const bodyText = await listRes.text();
    expect(bodyText).not.toContain("ghp_API_CANARY_SECRET_12345");
    const listJson = JSON.parse(bodyText) as {
      connectors: Array<{ id: string; status: string; isDocker: boolean }>;
      categories: string[];
    };
    expect(listJson.connectors.length).toBe(8);
    expect(listJson.connectors.find((c) => c.id === "github")?.status).toBe("available-lazy");
    expect(listJson.connectors.find((c) => c.id === "github")?.isDocker).toBe(true);

    const oneRes = await app.handle(new Request("http://localhost/api/connectors/github"));
    expect(oneRes.status).toBe(200);
    const missingRes = await app.handle(new Request("http://localhost/api/connectors/nope"));
    expect(missingRes.status).toBe(404);
    db.close();
  });

  it("cortex-mcp Chat parity tool list_connector_presets returns live presets with zero secret leakage", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-gh", {
      name: "github",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "ghcr.io/github/github-mcp-server"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_CHAT_TOOL_CANARY_55555" },
    });
    recordMcpCheck(db, "srv-gh", { status: "ok" });

    expect(matchDeskSkillPacks("show connector presets")).toEqual(["cortex-mcp"]);
    expect(matchDeskSkillPacks("browse connector gallery")).toEqual(["cortex-mcp"]);

    const tools = makeDeskChatTools(["cortex-mcp"], { db });
    const presetsTool = tools.find((t) => t.definition.name === "list_connector_presets");
    expect(presetsTool).toBeDefined();
    expect(presetsTool!.definition.riskLevel).toBe("low");
    expect(presetsTool!.definition.requiresApproval).not.toBe(true);

    const raw = (await Effect.runPromise(presetsTool!.handler({ dockerOnly: true }))) as string;
    expect(raw).not.toContain("ghp_CHAT_TOOL_CANARY_55555");
    const parsed = JSON.parse(raw) as {
      presets: Array<{ id: string; status: string; dockerImage?: string; configuredEnvKeys: string[] }>;
    };
    expect(parsed.presets.length).toBeGreaterThanOrEqual(4);
    const gh = parsed.presets.find((p) => p.id === "github");
    expect(gh?.status).toBe("connected");
    expect(gh?.dockerImage).toBe("ghcr.io/github/github-mcp-server");
    expect(gh?.configuredEnvKeys).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);
    db.close();
  });
});
