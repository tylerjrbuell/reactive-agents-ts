import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { startCortexServer, type StartedCortexServer } from "../index.js";
import { cortexEnv, parseCortexMcpScopes } from "../env-config.js";
import { guardRequest, isGuardedPath } from "../request-guard.js";
import {
  CORTEX_MCP_READ_TOOLS,
  CORTEX_MCP_WRITE_TOOLS,
  MCP_REDACTED,
  sanitizeMcpPayload,
} from "../services/external-mcp-server.js";
import { MCP_SCOPE_DENIED_ERROR_CODE } from "../api/external-mcp.js";
import { ProviderKeyStore } from "../services/provider-key-store.js";
import { clearRevealedSecrets, registerRevealedSecrets, SCRUBBED } from "../services/secret-scrub.js";
import { openDatabase } from "../db/schema.js";
import { upsertRun } from "../db/queries.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";
import { join } from "node:path";

const servers: StartedCortexServer[] = [];

afterEach(async () => {
  clearRevealedSecrets();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop();
  }
});

afterAll(() => {
  rmTmpDirs();
});

async function startTestServer(opts: {
  readonly mcp?: { readonly enabled: boolean; readonly scopes?: readonly ("read" | "write")[] };
  readonly token?: string;
  readonly dataDir?: string;
  readonly keysDir?: string;
} = {}): Promise<{ readonly server: StartedCortexServer; readonly dataDir: string; readonly keysDir: string }> {
  const dataDir = opts.dataDir ?? tmpDir("mcp-data");
  const keysDir = opts.keysDir ?? tmpDir("mcp-keys");
  const server = await startCortexServer({
    port: 0,
    openBrowser: false,
    dataDir,
    keysDir,
    ...(opts.token ? { token: opts.token } : {}),
    ...(opts.mcp !== undefined ? { mcp: opts.mcp } : {}),
  });
  servers.push(server);
  return { server, dataDir, keysDir };
}

function mcpUrl(server: StartedCortexServer): string {
  return `http://${server.hostname}:${server.port}/mcp`;
}

async function mcpPost(
  server: StartedCortexServer,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(mcpUrl(server), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: Record<string, unknown>;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: Record<string, unknown>;
  };
}

async function mcpRpc(
  server: StartedCortexServer,
  method: string,
  params?: Record<string, unknown>,
  id: number = 1,
  headers: Record<string, string> = {},
): Promise<JsonRpcResponse> {
  const res = await mcpPost(
    server,
    { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) },
    headers,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as JsonRpcResponse;
}

function parseToolResultJson(rpc: JsonRpcResponse): {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
} {
  expect(rpc.error).toBeUndefined();
  const result = rpc.result as {
    readonly isError?: boolean;
    readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  };
  const firstText = result.content.find((c) => c.type === "text")?.text ?? "{}";
  return {
    isError: result.isError === true,
    data: JSON.parse(firstText) as Record<string, unknown>,
  };
}

describe("external MCP config & request guard", () => {
  test("parseCortexMcpScopes defaults to read-only and retains read when write is granted", () => {
    expect(parseCortexMcpScopes(undefined)).toEqual(["read"]);
    expect(parseCortexMcpScopes("")).toEqual(["read"]);
    expect(parseCortexMcpScopes("read")).toEqual(["read"]);
    expect(parseCortexMcpScopes("write")).toEqual(["read", "write"]);
    expect(parseCortexMcpScopes("read, write")).toEqual(["read", "write"]);
    expect(parseCortexMcpScopes("READ,WRITE")).toEqual(["read", "write"]);
    expect(parseCortexMcpScopes("invalid")).toEqual(["read"]);
  });

  test("cortexEnv parses CORTEX_MCP_ENABLED and CORTEX_MCP_SCOPES", () => {
    expect(cortexEnv({}).mcpEnabled).toBe(false);
    expect(cortexEnv({}).mcpScopes).toEqual(["read"]);
    expect(cortexEnv({ CORTEX_MCP_ENABLED: "true" }).mcpEnabled).toBe(true);
    expect(cortexEnv({ CORTEX_MCP_ENABLED: "1", CORTEX_MCP_SCOPES: "read,write" }).mcpEnabled).toBe(true);
    expect(cortexEnv({ CORTEX_MCP_ENABLED: "1", CORTEX_MCP_SCOPES: "read,write" }).mcpScopes).toEqual(["read", "write"]);
    expect(cortexEnv({ CORTEX_MCP_ENABLED: "false" }).mcpEnabled).toBe(false);
  });

  test("request-guard protects /mcp identically to /api/*", () => {
    expect(isGuardedPath("/mcp")).toBe(true);
    expect(isGuardedPath("/mcp/extra")).toBe(true);

    const cfg = { extraHosts: [], token: "secret-tok", originPorts: [4321] };

    // DNS rebinding Host rejected
    const badHost = guardRequest(
      new Request("http://127.0.0.1:4321/mcp", { method: "POST", headers: { host: "evil.example" } }),
      cfg,
    );
    expect(badHost?.status).toBe(403);

    // Cross-site Origin rejected
    const badOrigin = guardRequest(
      new Request("http://127.0.0.1:4321/mcp", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", origin: "https://evil.example" },
      }),
      cfg,
    );
    expect(badOrigin?.status).toBe(403);

    // Missing token -> 401
    const noToken = guardRequest(
      new Request("http://127.0.0.1:4321/mcp", { method: "POST", headers: { host: "127.0.0.1:4321" } }),
      cfg,
    );
    expect(noToken?.status).toBe(401);

    // Valid bearer token -> allowed
    const valid = guardRequest(
      new Request("http://127.0.0.1:4321/mcp", {
        method: "POST",
        headers: { host: "127.0.0.1:4321", authorization: "Bearer secret-tok" },
      }),
      cfg,
    );
    expect(valid).toBeUndefined();
  });
});

describe("external MCP endpoint — disabled by default", () => {
  test("POST /mcp and GET /mcp return 404 when MCP is not explicitly enabled", async () => {
    const { server } = await startTestServer();

    const postRes = await mcpPost(server, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(postRes.status).toBe(404);

    const getRes = await fetch(mcpUrl(server), { method: "GET" });
    expect(getRes.status).toBe(404);
  });
});

describe("external MCP endpoint — read-only default & protocol compliance", () => {
  test("initialize, tools/list, read tools, and HTTP error handling work cleanly", async () => {
    const { server } = await startTestServer({ mcp: { enabled: true } });

    // Non-POST returns 405 with Allow: POST
    const getRes = await fetch(mcpUrl(server), { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    // Invalid JSON returns 400 -32700
    const badJson = await mcpPost(server, "{invalid-json");
    expect(badJson.status).toBe(400);
    const badJsonBody = (await badJson.json()) as JsonRpcResponse;
    expect(badJsonBody.error?.code).toBe(-32700);

    // Batch with > 1 tools/call returns 400 -32600
    const multiCall = await mcpPost(server, [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cortex_list_bots", arguments: {} } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cortex_list_runs", arguments: {} } },
    ]);
    expect(multiCall.status).toBe(400);
    const multiBody = (await multiCall.json()) as JsonRpcResponse;
    expect(multiBody.error?.code).toBe(-32600);

    // MCP initialize handshake
    const init = await mcpRpc(server, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "external-mcp-test", version: "1.0.0" },
    });
    expect(init.error).toBeUndefined();
    expect((init.result?.serverInfo as { name?: string })?.name).toBe("cortex");

    // tools/list exposes ONLY read-only tools
    const listed = await mcpRpc(server, "tools/list", {});
    expect(listed.error).toBeUndefined();
    const tools = (listed.result?.tools as ReadonlyArray<{ readonly name: string }>).map((t) => t.name);
    expect(tools).toEqual([...CORTEX_MCP_READ_TOOLS]);
    for (const writeTool of CORTEX_MCP_WRITE_TOOLS) {
      expect(tools).not.toContain(writeTool);
    }

    // Read tools work via shared services
    const bots = parseToolResultJson(
      await mcpRpc(server, "tools/call", { name: "cortex_list_bots", arguments: {} }),
    );
    expect(bots.isError).toBe(false);
    expect(Array.isArray(bots.data.bots)).toBe(true);

    const triggers = parseToolResultJson(
      await mcpRpc(server, "tools/call", { name: "cortex_list_triggers", arguments: {} }),
    );
    expect(triggers.isError).toBe(false);
    expect(Array.isArray(triggers.data.triggers)).toBe(true);
    expect(Array.isArray(triggers.data.catalog)).toBe(true);

    const runs = parseToolResultJson(
      await mcpRpc(server, "tools/call", { name: "cortex_list_runs", arguments: { limit: 10 } }),
    );
    expect(runs.isError).toBe(false);
    expect(Array.isArray(runs.data.runs)).toBe(true);

    const inbox = parseToolResultJson(
      await mcpRpc(server, "tools/call", { name: "cortex_list_inbox", arguments: {} }),
    );
    expect(inbox.isError).toBe(false);
    expect(inbox.data.readOnly).toBe(true);

    const settings = parseToolResultJson(
      await mcpRpc(server, "tools/call", { name: "cortex_get_settings", arguments: {} }),
    );
    expect(settings.isError).toBe(false);
    expect(typeof settings.data.preferences).toBe("object");
    expect(typeof settings.data.ollama).toBe("object");
    expect(Array.isArray(settings.data.providerKeys)).toBe(true);
  });

  test("write tool calls in read-only mode are rejected with structured scope_denied error", async () => {
    const { server } = await startTestServer({ mcp: { enabled: true, scopes: ["read"] } });

    const denied = await mcpRpc(server, "tools/call", {
      name: "cortex_create_bot",
      arguments: { name: "Unauthorized Bot" },
    }, 42);

    expect(denied.id).toBe(42);
    expect(denied.error).toBeDefined();
    expect(denied.error?.code).toBe(MCP_SCOPE_DENIED_ERROR_CODE);
    expect(denied.error?.data).toEqual({
      code: "scope_denied",
      requiredScope: "write",
      tool: "cortex_create_bot",
    });

    // Verify no bot was created
    const bots = parseToolResultJson(
      await mcpRpc(server, "tools/call", { name: "cortex_list_bots", arguments: {} }),
    );
    expect((bots.data.bots as unknown[]).length).toBe(0);
  });

  test("bearer token auth is enforced on /mcp when CORTEX_TOKEN is configured", async () => {
    const { server } = await startTestServer({
      mcp: { enabled: true },
      token: "cortex-mcp-bearer-test-token",
    });

    const unauth = await mcpPost(server, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(unauth.status).toBe(401);

    const authed = await mcpRpc(
      server,
      "tools/list",
      {},
      1,
      { authorization: "Bearer cortex-mcp-bearer-test-token" },
    );
    expect(authed.error).toBeUndefined();
    expect(Array.isArray(authed.result?.tools)).toBe(true);
  });
});

describe("external MCP endpoint — explicit write scope via shared services", () => {
  test("exposes write tools and delegates bots, triggers, settings, and runs to shared Cortex services", async () => {
    const { server } = await startTestServer({
      mcp: { enabled: true, scopes: ["read", "write"] },
    });

    // tools/list includes all read + write tools
    const listed = await mcpRpc(server, "tools/list", {});
    const tools = (listed.result?.tools as ReadonlyArray<{ readonly name: string }>).map((t) => t.name);
    expect(tools).toEqual([...CORTEX_MCP_READ_TOOLS, ...CORTEX_MCP_WRITE_TOOLS]);

    // 1. Create & update bot via MCP -> visible through both MCP and REST API
    const createdBot = parseToolResultJson(
      await mcpRpc(server, "tools/call", {
        name: "cortex_create_bot",
        arguments: { id: "mcp-ops-bot", name: "MCP Ops Bot", toolPosture: "read-only", enabled: false },
      }),
    );
    expect(createdBot.isError).toBe(false);
    const botId = (createdBot.data.bot as { readonly id: string }).id;
    expect(typeof botId).toBe("string");

    const updatedBot = parseToolResultJson(
      await mcpRpc(server, "tools/call", {
        name: "cortex_update_bot",
        arguments: { botId, patch: { description: "Updated via MCP" } },
      }),
    );
    expect(updatedBot.isError).toBe(false);
    expect((updatedBot.data.bot as { readonly description?: string }).description).toBe("Updated via MCP");

    const fetchedBot = parseToolResultJson(
      await mcpRpc(server, "tools/call", { name: "cortex_get_bot", arguments: { botId } }),
    );
    expect(fetchedBot.isError).toBe(false);
    expect((fetchedBot.data.bot as { readonly id: string }).id).toBe(botId);

    // 2. Create, get, and toggle trigger via MCP
    const createdTrigger = parseToolResultJson(
      await mcpRpc(server, "tools/call", {
        name: "cortex_create_trigger",
        arguments: {
          autonomicId: botId,
          name: "Manual MCP Trigger",
          kind: "manual",
          enabled: true,
        },
      }),
    );
    expect(createdTrigger.isError).toBe(false);
    const triggerId = (createdTrigger.data.trigger as { readonly id: string }).id;

    const toggled = parseToolResultJson(
      await mcpRpc(server, "tools/call", {
        name: "cortex_toggle_trigger",
        arguments: { triggerId, enabled: false },
      }),
    );
    expect(toggled.isError).toBe(false);
    expect((toggled.data.trigger as { readonly enabled: boolean }).enabled).toBe(false);

    const fetchedTrigger = parseToolResultJson(
      await mcpRpc(server, "tools/call", { name: "cortex_get_trigger", arguments: { triggerId } }),
    );
    expect(fetchedTrigger.isError).toBe(false);
    expect((fetchedTrigger.data.trigger as { readonly enabled: boolean }).enabled).toBe(false);

    // 3. Update non-secret settings via MCP & reject secret keys
    const updatedSettings = parseToolResultJson(
      await mcpRpc(server, "tools/call", {
        name: "cortex_update_settings",
        arguments: { patch: { theme: "light", runRetentionDays: 14 } },
      }),
    );
    expect(updatedSettings.isError).toBe(false);
    expect((updatedSettings.data.preferences as { readonly theme: string }).theme).toBe("light");
    expect((updatedSettings.data.preferences as { readonly runRetentionDays: number }).runRetentionDays).toBe(14);

    // Verify REST /api/preferences sees the exact same shared state
    const restPrefs = (await (
      await fetch(`http://${server.hostname}:${server.port}/api/preferences`)
    ).json()) as { readonly preferences: { readonly theme: string; readonly runRetentionDays: number } };
    expect(restPrefs.preferences.theme).toBe("light");
    expect(restPrefs.preferences.runRetentionDays).toBe(14);

    // Secret key rejected by shared validatePreferencesPatch
    const rejectedSecret = parseToolResultJson(
      await mcpRpc(server, "tools/call", {
        name: "cortex_update_settings",
        arguments: { patch: { apiKey: ["sk", "should", "never", "be", "stored"].join("-") } },
      }),
    );
    expect(rejectedSecret.isError).toBe(true);
    expect(rejectedSecret.data.code).toBe("invalid-preferences");

    // 4. cortex_start_run preserves strategy/approval conflict guard & cortex_stop_run delegates to runner
    const conflictRun = parseToolResultJson(
      await mcpRpc(server, "tools/call", {
        name: "cortex_start_run",
        arguments: {
          prompt: "hello",
          strategy: "code-action",
          tools: ["file-write"],
          approvalPolicy: { requireApprovalFor: ["file-write"] },
        },
      }),
    );
    expect(conflictRun.isError).toBe(true);
    expect(conflictRun.data.code).toBe("strategy-approval-conflict");

    const stopAck = parseToolResultJson(
      await mcpRpc(server, "tools/call", {
        name: "cortex_stop_run",
        arguments: { runId: "non-existent-run-id" },
      }),
    );
    expect(stopAck.isError).toBe(false);
    expect(stopAck.data.ok).toBe(true);
    expect(stopAck.data.kind).toBe("stop");
  });
});

describe("external MCP secret-safety & redaction regressions", () => {
  test("sanitizeMcpPayload redacts secret keys, secret prefixes, and registered secrets while keeping token counts", () => {
    registerRevealedSecrets(["my-registered-vault-secret-12345"]);
    const fakeAnthropicKey = ["sk", "ant", "api03", "abcdef1234567890"].join("-");
    const fakeGithubPat = ["ghp", "1234567890abcdef"].join("_");
    const fakeSlackToken = ["xoxb", "1234567890", "abcdef"].join("-");
    const fakeJwt = ["eyJhbGci", "OiJIUzI1NiJ9"].join("");
    const fakePem = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");

    const dirty = {
      tokensUsed: 1234,
      maxTokens: 4096,
      tokenLimit: 10000,
      apiKey: "raw-api-key",
      api_key: "raw-snake-key",
      token: "raw-token-value",
      accessToken: "raw-access",
      refreshToken: "raw-refresh",
      bearer: "raw-bearer",
      secret: "raw-secret",
      secretValue: "raw-secret-val",
      password: "raw-password",
      authorization: "Bearer raw-auth-header",
      privateKey: fakePem,
      webhookSecret: ["whsec", "raw"].join("_"),
      authHeader: "X-Key: raw",
      credentials: { user: "a", pass: "b" },
      envSecrets: { FOO: "bar" },
      nested: {
        message: `leaked ${fakeAnthropicKey} and ${fakeGithubPat} and ${fakeSlackToken} and Bearer ${fakeJwt} and my-registered-vault-secret-12345`,
      },
    };

    const clean = sanitizeMcpPayload(dirty);
    expect(clean.tokensUsed).toBe(1234);
    expect(clean.maxTokens).toBe(4096);
    expect(clean.tokenLimit).toBe(10000);
    expect(clean.apiKey).toBe(MCP_REDACTED);
    expect(clean.api_key).toBe(MCP_REDACTED);
    expect(clean.token).toBe(MCP_REDACTED);
    expect(clean.accessToken).toBe(MCP_REDACTED);
    expect(clean.refreshToken).toBe(MCP_REDACTED);
    expect(clean.bearer).toBe(MCP_REDACTED);
    expect(clean.secret).toBe(MCP_REDACTED);
    expect(clean.secretValue).toBe(MCP_REDACTED);
    expect(clean.password).toBe(MCP_REDACTED);
    expect(clean.authorization).toBe(MCP_REDACTED);
    expect(clean.privateKey).toBe(MCP_REDACTED);
    expect(clean.webhookSecret).toBe(MCP_REDACTED);
    expect(clean.authHeader).toBe(MCP_REDACTED);
    expect(clean.credentials as unknown).toBe(MCP_REDACTED);
    expect(clean.envSecrets as unknown).toBe(MCP_REDACTED);

    expect(clean.nested.message).not.toContain(fakeAnthropicKey);
    expect(clean.nested.message).not.toContain(fakeGithubPat);
    expect(clean.nested.message).not.toContain(fakeSlackToken);
    expect(clean.nested.message).not.toContain(fakeJwt);
    expect(clean.nested.message).not.toContain("my-registered-vault-secret-12345");
    expect(clean.nested.message).toContain(MCP_REDACTED);
    expect(clean.nested.message).toContain(SCRUBBED);
  });

  test("cortex_get_settings and cortex_get_run never leak stored API keys or secret event fields", async () => {
    const dataDir = tmpDir("mcp-secret-data");
    const keysDir = tmpDir("mcp-secret-keys");

    // Pre-populate a real provider API key in the shared ProviderKeyStore
    const rawProviderKey = ["sk", "ant", "api03", "supersecret-regression-value-9876543210"].join("-");
    const fakeEventKey = ["sk", "live", "leaked", "1234567890"].join("-");
    const keyStore = new ProviderKeyStore({ dir: keysDir });
    const saved = keyStore.set("anthropic", rawProviderKey);
    expect(saved.ok).toBe(true);

    // Pre-populate a run with an event containing secret keys & secret prefixes
    const db = openDatabase(join(dataDir, "cortex.db"));
    upsertRun(db, "agent-sec", "run-sec-1", "Secret Regression Run");
    db.prepare(
      `INSERT INTO cortex_events (agent_id, run_id, session_id, seq, ts, type, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "agent-sec",
      "run-sec-1",
      null,
      1,
      Date.now(),
      "ToolCallCompleted",
      JSON.stringify({
        apiKey: "inline-secret-key-xyz",
        authorization: "Bearer inline-bearer-token-xyz",
        output: `result with ${fakeEventKey}`,
        tokensUsed: 77,
      }),
    );
    db.close();

    const { server } = await startTestServer({
      dataDir,
      keysDir,
      mcp: { enabled: true },
    });

    // 1. cortex_get_settings must never leak rawProviderKey
    const settingsRes = await mcpPost(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "cortex_get_settings", arguments: {} },
    });
    const settingsText = await settingsRes.text();
    expect(settingsRes.status).toBe(200);
    expect(settingsText).not.toContain(rawProviderKey);
    expect(settingsText).not.toContain("supersecret-regression");

    // 2. cortex_get_run must redact secret keys & prefixes while keeping tokensUsed
    const runRes = await mcpPost(server, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "cortex_get_run", arguments: { runId: "run-sec-1" } },
    });
    const runText = await runRes.text();
    expect(runRes.status).toBe(200);
    expect(runText).not.toContain("inline-secret-key-xyz");
    expect(runText).not.toContain("inline-bearer-token-xyz");
    expect(runText).not.toContain(fakeEventKey);
    expect(runText).toContain(MCP_REDACTED);
    expect(runText).toContain("77");
  });
});
