// Run: bun run repo test apps/cortex/server/tests/export-url-secrets.test.ts
//
// A secret planted in a URL PATH (an MCP server at https://host/v1/sk-abc123/mcp, a Slack-style
// webhook at https://hooks.example.com/services/T0/B0/SECRET) must not leave Cortex in an export:
// agent code, the agent file, the stored prompt snapshot, or a chat export. Query-string and
// userinfo secrets are covered by prompt-snapshot.test.ts; this pins the path-segment case.
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { applySchema, openDatabase } from "../db/schema.js";
import { insertMcpServer, listMcpServers } from "../db/mcp-queries.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { agentConfigSourceRouter } from "../api/agent-config-source.js";
import { chatRouter } from "../api/chat.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { sanitizeSnapshotConfig } from "../services/prompt-snapshot.js";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";

const MCP_SECRET = "sk-abc123";
const HOOK_SECRET = "XXXXwebhooksecretYYYY";
const MCP_URL = `https://mcp.example.com/v1/${MCP_SECRET}/mcp`;
const HOOK_URL = `https://hooks.example.com/services/T000/B000/${HOOK_SECRET}`;
const SECRETS = [MCP_SECRET, HOOK_SECRET];

const noSecret = (text: string): void => {
  for (const s of SECRETS) expect(text).not.toContain(s);
};

describe("agent exports", () => {
  const setup = () => {
    const db = new Database(":memory:");
    applySchema(db);
    insertMcpServer(db, "mcp-1", { name: "remote", transport: "streamable-http", endpoint: MCP_URL });
    const app = new Elysia().use(
      agentConfigSourceRouter(CortexStoreServiceLive(db), { savedMcpServers: () => listMcpServers(db).map((r) => ({ id: r.server_id, name: r.name })) }),
    );
    const body = { provider: "test", agentName: "hooked", mcpServerIds: ["mcp-1"], agentTools: [{ kind: "remote", toolName: "notify", remoteUrl: HOOK_URL }] };
    const post = async (path: string) => {
      const res = await app.handle(new Request(`http://localhost/api/agent-config${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
      return { status: res.status, text: await res.text() };
    };
    return { post };
  };

  it("the exported code keeps no secret from a URL path", async () => {
    const { status, text } = await setup().post("/source");
    expect(status).toBe(200);
    noSecret(text);
    // The placeholder is in the code, and the export says where a real value must go.
    expect(text).toContain("{{secret.URL_SECRET}}");
    const notes = (JSON.parse(text) as { notInCode: { call: string }[] }).notInCode.map((n) => n.call);
    expect(notes).toEqual(expect.arrayContaining(["withMCP", "withRemoteAgent"]));
  });

  it("the exported agent file keeps no secret from a URL path", async () => {
    const { status, text } = await setup().post("/file");
    expect(status).toBe(200);
    noSecret(text);
  });
});

describe("prompt snapshot", () => {
  it("drops a path-segment secret from the stored config", () => {
    const { config } = sanitizeSnapshotConfig({ provider: "test", agentTools: [{ kind: "remote", toolName: "notify", remoteUrl: HOOK_URL }], documents: [{ source: MCP_URL }] });
    noSecret(JSON.stringify(config));
  });
});

describe("chat export", () => {
  let path = "";
  afterEach(() => rmDbFiles(path));

  it("json export of a session carries no secret from a URL path in its config", async () => {
    path = tmpDbPath("export-url-secrets");
    const db = openDatabase(path);
    const svc = new ChatSessionService(db);
    const app = new Elysia().use(chatRouter(svc));
    const id = await svc.createSession({ agentConfig: { provider: "test", agentTools: [{ kind: "remote", toolName: "notify", remoteUrl: HOOK_URL }], documents: [{ source: MCP_URL }] } });
    for (const format of ["json", "md", "jsonl"]) {
      const res = await app.handle(new Request(`http://localhost/api/chat/sessions/${id}/export?format=${format}`));
      expect(res.status).toBe(200);
      noSecret(await res.text());
    }
    await svc.disposeAll();
    db.close();
  });
});
