// Run: bun test packages/runtime/tests/mcp-secret-redaction.test.ts --timeout 30000
//
// An agent whose MCP servers carry revealed secrets (Cortex substitutes sealed
// `{{secret.NAME}}` values into command/args/env/headers/url at build time)
// must never write one of those values anywhere it persists or ships:
//   - the JSONL trace (`run-started.config` and every other event),
//   - the Cortex reporter stream (WebSocket ingest),
//   - logs (console and the JSONL observability file),
//   - exports: `toConfig()`, `agentConfigToJSON`, `agentConfigToSource`,
//     `agentConfigToAgentSpec`.
//
// One sentinel per position, so a failure names the leaking position. Both
// MCP servers are local fixtures (stdio echo server, loopback streamable-http
// server); no external service, no real secret.
import { describe, it, expect, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect } from "effect";
import { createMemoryTokenStore } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";
import { agentConfigToJSON } from "../src/agent-config.js";
import { agentConfigToSource } from "../src/builder/config-source.js";
import { agentConfigFromAgentSpec, agentConfigToAgentSpec } from "../src/agent-spec.js";
import type { MCPServerConfig } from "../src/runtime-types.js";

const STDIO_FIXTURE = join(import.meta.dir, "fixtures", "echo-stdio-mcp-server.ts");

/** One sentinel per position. None looks like a known key prefix, so no regex redactor catches it by shape. */
const S = {
  env: "SENTINEL_SECRET_7f3a_ENV",
  argFlag: "SENTINEL_SECRET_7f3a_ARGFLAG",
  argInline: "SENTINEL_SECRET_7f3a_ARGINLINE",
  header: "SENTINEL_SECRET_7f3a_HDR",
  urlQuery: "SENTINEL_SECRET_7f3a_URLQ",
} as const;
/** A positional arg / URL path segment that repeats an env or header value (Cortex substitutes one secret in several places). */
const POSITIONAL = `postgres://app:${S.env}@db.local/main`;
const URL_PATH_SECRET = S.header;

let cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

/** Loopback streamable-http MCP server with one `ping` tool; accepts any path (the secret rides in it). */
function startHttpMcp(): number {
  const makeServer = (): Server => {
    const server = new Server({ name: "ping-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "ping", description: "Reply pong.", inputSchema: { type: "object", properties: {} } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "pong" }] }));
    return server;
  };
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await makeServer().connect(transport);
      return transport.handleRequest(req);
    },
  });
  cleanups.push(() => http.stop(true));
  return http.port as number;
}

/** Cortex ingest stub: records every WebSocket message. */
function startCortexStub(): { url: string; received: string[] } {
  const received: string[] = [];
  const ws = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("upgrade required", { status: 426 })),
    websocket: { message: (_socket, msg) => void received.push(typeof msg === "string" ? msg : new TextDecoder().decode(msg)) },
  });
  cleanups.push(() => ws.stop(true));
  return { url: `http://127.0.0.1:${ws.port}`, received };
}

/** Capture everything written to stdout/stderr/console while `body` runs. */
async function captureOutput<A>(body: () => Promise<A>): Promise<{ value: A; output: string }> {
  const chunks: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = methods.map((m) => console[m]);
  const sink = (chunk: unknown): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : String(chunk));
    return true;
  };
  process.stdout.write = sink as typeof process.stdout.write;
  process.stderr.write = sink as typeof process.stderr.write;
  for (const m of methods) console[m] = (...a: unknown[]) => void sink(`${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}\n`);
  try {
    const value = await body();
    return { value, output: chunks.join("") };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    methods.forEach((m, i) => (console[m] = saved[i]!));
  }
}

const leaksIn = (label: string, text: string): string[] =>
  Object.entries(S)
    .filter(([, v]) => text.includes(v))
    .map(([k]) => `${label}:${k}`);

describe("MCP server secrets never leave the process", () => {
  it("trace, Cortex stream, logs and every config export carry no secret from MCP env/headers/args/url", async () => {
    const port = startHttpMcp();
    const cortex = startCortexStub();
    const dir = mkdtempSync(join(tmpdir(), "mcp-secret-redaction-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const logFile = join(dir, "obs.jsonl");

    const stdio: MCPServerConfig = {
      name: "vault",
      transport: "stdio",
      command: "bun",
      args: [STDIO_FIXTURE, "--api-key", S.argFlag, `--token=${S.argInline}`, POSITIONAL],
      env: { API_KEY: S.env },
    };
    const http: MCPServerConfig = {
      name: "remote",
      transport: "streamable-http",
      endpoint: `http://127.0.0.1:${port}/${URL_PATH_SECRET}/mcp?api_key=${S.urlQuery}`,
      headers: { "X-Api-Key": S.header },
      auth: false,
    };

    const builder = ReactiveAgents.create()
      .withName("mcp-secret-redaction")
      .withProvider("test")
      .withMCP([stdio, http])
      .withTestScenario([
        { toolCall: { name: "vault/echo", args: { text: "hi" } } },
        { toolCall: { name: "remote/ping", args: {} } },
        { text: "Done." },
      ])
      .withTracing({ dir })
      .withObservability({ verbosity: "debug", live: true, file: logFile })
      .withCortex(cortex.url);

    const { value: result, output } = await captureOutput(async () => {
      const agent = await builder.build();
      cleanups.push(() => agent.dispose());
      const r = await agent.run("Use both tools.");
      // Let the reporter connect and flush its buffer.
      const start = Date.now();
      while (Date.now() - start < 3000 && !cortex.received.some((m) => m.includes("AgentCompleted"))) {
        await new Promise((res) => setTimeout(res, 20));
      }
      return r;
    });
    expect(result.success).toBe(true);

    const traceFiles = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f !== "obs.jsonl") : [];
    expect(traceFiles.length).toBeGreaterThan(0);
    const trace = traceFiles.map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    // Sanity: the run really used both servers, and run-started was recorded.
    expect(trace).toContain("vault/echo");
    expect(trace).toContain("remote/ping");
    expect(trace).toContain("run-started");
    expect(cortex.received.length).toBeGreaterThan(0);

    const config = builder.toConfig();
    const leaks = [
      ...leaksIn("trace", trace),
      ...leaksIn("cortex", cortex.received.join("\n")),
      ...leaksIn("console", output),
      ...leaksIn("obs-file", existsSync(logFile) ? readFileSync(logFile, "utf8") : ""),
      ...leaksIn("toConfig", JSON.stringify(config)),
      ...leaksIn("agentConfigToJSON", agentConfigToJSON(config)),
      ...leaksIn("agentConfigToSource", agentConfigToSource(config)),
      ...leaksIn("agentConfigToAgentSpec", JSON.stringify(agentConfigToAgentSpec(config))),
    ];
    expect(leaks).toEqual([]);
  }, 30_000);
});

describe("MCP secret slots: what toConfig() keeps, and export/import symmetry", () => {
  const ENDPOINT = `http://127.0.0.1:1234/${URL_PATH_SECRET}/mcp?api_key=${S.urlQuery}`;
  // `satisfies`, not an annotation: the same objects feed `.withMCP()` (MCPServerConfig) and an AgentConfig.
  const stdio = {
    name: "vault",
    transport: "stdio",
    command: "bun",
    args: ["server.ts", "--api-key", S.argFlag, `--token=${S.argInline}`, POSITIONAL],
    env: { API_KEY: S.env, DEBUG: "1" },
  } satisfies MCPServerConfig;
  const http = { name: "remote", transport: "streamable-http", endpoint: ENDPOINT, headers: { "X-Api-Key": S.header } } satisfies MCPServerConfig;

  it("toConfig(): markers in every secret slot, structure kept, OAuth object and token store dropped", () => {
    const config = ReactiveAgents.create()
      .withName("slots")
      .withProvider("test")
      .withMCP([stdio, { ...http, auth: { type: "client_credentials", clientId: "c", clientSecret: "SENTINEL_SECRET_7f3a_OAUTH" }, tokenStore: createMemoryTokenStore() }])
      .toConfig();
    expect(config.mcpServers).toEqual([
      {
        name: "vault",
        transport: "stdio",
        command: "bun",
        args: ["server.ts", "--api-key", "[redacted:MCP_VAULT_API_KEY]", "--token=[redacted:MCP_VAULT_TOKEN]", "[redacted:MCP_VAULT_ARG_4]"],
        env: { API_KEY: "[redacted:API_KEY]", DEBUG: "[redacted:DEBUG]" },
      },
      {
        name: "remote",
        transport: "streamable-http",
        endpoint: "http://127.0.0.1:1234/[redacted]/mcp",
        headers: { "X-Api-Key": "[redacted:MCP_REMOTE_X_API_KEY]" },
      },
    ]);
    // An OAuth object used to ride into toConfig() and made agentConfigToJSON throw; now it serializes.
    expect(agentConfigToJSON(config)).not.toContain("SENTINEL_SECRET_7f3a");
    // Exporting a toConfig() result turns each marker back into an env reference.
    const source = agentConfigToSource(config);
    expect(source).toContain("process.env.MCP_VAULT_ARG_4");
    expect(source).toContain("process.env.MCP_REMOTE_ENDPOINT");
    expect(source).not.toContain("[redacted");
  });

  it("auth: false survives toConfig()", () => {
    const config = ReactiveAgents.create().withName("f").withProvider("test").withMCP({ ...http, auth: false }).toConfig();
    expect(config.mcpServers?.[0]?.auth).toBe(false);
  });

  it("an Agent Spec export names a positional / path secret, and importing with those names restores the server", () => {
    const doc = agentConfigToAgentSpec({ name: "sym", provider: "anthropic", mcpServers: [stdio, http] });
    const text = JSON.stringify(doc);
    expect(leaksIn("spec", text)).toEqual([]);
    const loaded = Effect.runSync(
      agentConfigFromAgentSpec(doc, {
        env: {
          API_KEY: S.env,
          DEBUG: "1",
          MCP_VAULT_API_KEY: S.argFlag,
          MCP_VAULT_TOKEN: S.argInline,
          MCP_VAULT_ARG_4: POSITIONAL,
          MCP_REMOTE_X_API_KEY: S.header,
          MCP_REMOTE_ENDPOINT: ENDPOINT,
        },
      }),
    );
    expect(loaded.config.mcpServers).toEqual([stdio, http]);
  });

  it("short env values are settings, not matched by content", () => {
    const doc = agentConfigToAgentSpec({
      name: "short",
      provider: "anthropic",
      mcpServers: [{ name: "fs", transport: "stdio", command: "mcp-fs", args: ["--port", "1", "--verbose"], env: { DEBUG: "1" } }],
    });
    expect(JSON.stringify(doc)).toContain('"args":["--port","1","--verbose"]');
  });
});
