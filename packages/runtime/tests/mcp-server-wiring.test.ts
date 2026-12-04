// Run: bun test packages/runtime/tests/mcp-server-wiring.test.ts --timeout 20000
//
// `agent.serveMCP()` exposes the agent as one MCP tool over streamable HTTP
// (`@reactive-agents/mcp-server`). A real SDK client talks to a real server on
// 127.0.0.1 port 0, and the tool call runs the real agent (test provider).
import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ReactiveAgents, type McpOAuthOptions, type ReactiveAgent } from "../src/index.js";
import { declineMessage } from "../src/agent/decline-message.js";
import { defaultMcpDescription } from "../src/agent/serve-facade.js";
import type { AgentResult } from "../src/builder/types.js";

const handles: { stop(): Promise<void> }[] = [];
const clients: Client[] = [];
const agents: ReactiveAgent[] = [];

async function connect(url: string, headers?: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "serve-mcp-wiring-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  clients.push(client);
  return client;
}

/**
 * Serve `agent` over stdio on a pair of in-memory pipes and connect a client
 * to the other ends. Newline-delimited JSON-RPC framing is symmetric, so the
 * client side reuses the SDK's stdio transport with the streams swapped.
 */
async function connectStdio(agent: ReactiveAgent): Promise<Client> {
  const hostToServer = new PassThrough();
  const serverToHost = new PassThrough();
  const handle = await agent.serveMCP({ transport: "stdio", stdin: hostToServer, stdout: serverToHost });
  handles.push(handle);
  const client = new Client({ name: "serve-mcp-stdio-test", version: "0.0.0" });
  await client.connect(new StdioServerTransport(serverToHost, hostToServer));
  clients.push(client);
  return client;
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

async function callAgent(client: Client, input: string): Promise<CallToolResult> {
  return (await client.callTool({ name: "run_agent", arguments: { input } })) as CallToolResult;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const handle of handles.splice(0)) await handle.stop();
  for (const agent of agents.splice(0)) await agent.dispose();
});

describe("agent.serveMCP()", () => {
  it("RED-ON-CUT: an MCP tools/call over HTTP runs the real agent and returns its answer", async () => {
    const agent = await ReactiveAgents.create()
      .withName("mcp-wiring-agent")
      .withProvider("test")
      .withTestScenario([{ text: "the answer is 42" }])
      .build();
    agents.push(agent);
    const handle = await agent.serveMCP({ port: 0 });
    handles.push(handle);

    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}/mcp`);
    const client = await connect(handle.url);
    const result = await callAgent(client, "what is the answer?");

    // Cutting the executor wiring makes this red.
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("the answer is 42");
  }, 20000);

  // Same abstention trigger as a2a-wiring.test.ts: a required tool that does not exist.
  it("a declining run is isError: true with the MCP decline wording", async () => {
    const agent = await ReactiveAgents.create()
      .withName("mcp-abstain-agent")
      .withProvider("test")
      .withModel("test")
      .withTestScenario([
        { text: "I cannot ground this without the required tool." },
        { text: "I cannot ground this without the required tool." },
      ] as never)
      .withTools({ builtins: [], adaptive: false } as never)
      .withRequiredTools({ tools: ["tool-that-does-not-exist"] })
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(2)
      .build();
    agents.push(agent);

    const task = "What is the population of the fictional city of Aetheria?";
    // The direct run is the reference: serveMCP() words it with declineMessage(result)
    // (shared with serveA2A(); never carries the run's `error` text).
    const direct: AgentResult = await agent.run(task);
    expect(direct.success).toBe(false);

    const handle = await agent.serveMCP({ port: 0 });
    handles.push(handle);
    const client = await connect(handle.url);
    const result = await callAgent(client, task);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(declineMessage(direct));
  }, 20000);

  it("no token passthrough: the bearer token authenticates HTTP and never reaches the run", async () => {
    const token = "mcp-secret-token-7f3a9c";
    const agent = await ReactiveAgents.create()
      .withName("mcp-token-agent")
      .withProvider("test")
      // Any model prompt that carries the token gets LEAKED back as the answer.
      .withTestScenario([{ match: token, text: "LEAKED" }, { text: "clean answer" }])
      .build();
    agents.push(agent);
    const events: string[] = [];
    const unsubscribe = await agent.subscribe((event) => {
      events.push(JSON.stringify(event));
    });

    const handle = await agent.serveMCP({ port: 0, token });
    handles.push(handle);

    // The token is enforced on the HTTP request...
    await expect(connect(handle.url)).rejects.toThrow();
    const client = await connect(handle.url, { Authorization: `Bearer ${token}` });
    const result = await callAgent(client, "say something");
    unsubscribe();

    // ...and absent from everything the run saw or emitted.
    expect(textOf(result)).toContain("clean answer");
    expect(textOf(result)).not.toContain("LEAKED");
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e) => e.includes("say something"))).toBe(true);
    expect(events.some((e) => e.includes(token))).toBe(false);
  }, 20000);

  it("tools/list title defaults to the .withName() value; options override name and tool", async () => {
    const agent = await ReactiveAgents.create().withName("mcp-named-agent").withProvider("test").build();
    agents.push(agent);
    const handle = await agent.serveMCP({ port: 0 });
    handles.push(handle);
    const listed = await (await connect(handle.url)).listTools();
    expect(listed.tools).toHaveLength(1);
    expect(listed.tools[0]?.name).toBe("run_agent");
    expect(listed.tools[0]?.title).toBe("mcp-named-agent");
    expect(listed.tools[0]?.description).toContain("mcp-named-agent");

    const custom = await agent.serveMCP({ port: 0, name: "Researcher", toolName: "research", path: "/agent" });
    handles.push(custom);
    expect(custom.url.endsWith("/agent")).toBe(true);
    const customList = await (await connect(custom.url)).listTools();
    expect(customList.tools[0]?.name).toBe("research");
    expect(customList.tools[0]?.title).toBe("Researcher");
  }, 20000);
});

/** A JWKS endpoint on 127.0.0.1 with no keys; an unauthenticated request never reaches it. */
async function emptyJwksServer(): Promise<{ uri: string; stop(): Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    uri: `http://127.0.0.1:${port}/jwks`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe("agent.serveMCP({ oauth })", () => {
  const RESOURCE = "https://agents.example.com/mcp";
  const ISSUER = "https://auth.example.com";

  it("oauth and token together reject with McpServerConfigError", async () => {
    const agent = await ReactiveAgents.create().withName("mcp-oauth-conflict").withProvider("test").build();
    agents.push(agent);
    const jwks = await emptyJwksServer();
    handles.push(jwks);
    const oauth: McpOAuthOptions = { resource: RESOURCE, authorizationServers: [ISSUER], jwksUri: jwks.uri };

    const outcome = await agent.serveMCP({ port: 0, token: "t", oauth }).then(
      (handle) => {
        handles.push(handle);
        return undefined;
      },
      (error: unknown) => error,
    );
    expect(outcome).toMatchObject({ _tag: "McpServerConfigError" });
  }, 20000);

  it("RED-ON-CUT: an unauthenticated POST gets 401 with the resource_metadata challenge", async () => {
    const agent = await ReactiveAgents.create()
      .withName("mcp-oauth-agent")
      .withProvider("test")
      .withTestScenario([{ text: "should never run" }])
      .build();
    agents.push(agent);
    const jwks = await emptyJwksServer();
    handles.push(jwks);
    const handle = await agent.serveMCP({
      port: 0,
      oauth: { resource: RESOURCE, authorizationServers: [ISSUER], jwksUri: jwks.uri },
    });
    handles.push(handle);

    const res = await fetch(handle.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    // Dropping the oauth forwarding leaves the loopback server open, so this goes red.
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://agents.example.com/.well-known/oauth-protected-resource/mcp"',
    );
  }, 20000);
});

describe("agent.serveMCP({ transport: 'stdio' })", () => {
  it("RED-ON-CUT: an MCP tools/call over stdio runs the real agent and returns its answer", async () => {
    const agent = await ReactiveAgents.create()
      .withName("mcp-stdio-agent")
      .withProvider("test")
      .withTestScenario([{ text: "the answer is 42" }])
      .build();
    agents.push(agent);
    const client = await connectStdio(agent);

    const listed = await client.listTools();
    expect(listed.tools[0]?.name).toBe("run_agent");
    expect(listed.tools[0]?.title).toBe("mcp-stdio-agent");
    // Same default description as HTTP: one home, defaultMcpDescription, then the
    // run-limit sentence the MCP server appends (limitsSentence, default limits).
    // The server also appends what a result carries and the `include` options.
    expect(listed.tools[0]?.description).toContain(defaultMcpDescription("mcp-stdio-agent"));
    expect(listed.tools[0]?.description).toContain(
      "Limits: input must be at least 1 non-blank character; at most 4 runs at once (a call past that gets a busy error); each run times out after 300000 ms.",
    );
    expect(listed.tools[0]?.description).toContain("include");

    const result = await callAgent(client, "what is the answer?");
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain("the answer is 42");
  }, 20000);

  it("a declining run gives the same isError text over stdio and HTTP (one shared executor)", async () => {
    const agent = await ReactiveAgents.create()
      .withName("mcp-stdio-abstain-agent")
      .withProvider("test")
      .withModel("test")
      .withTestScenario([
        { text: "I cannot ground this without the required tool." },
        { text: "I cannot ground this without the required tool." },
      ] as never)
      .withTools({ builtins: [], adaptive: false } as never)
      .withRequiredTools({ tools: ["tool-that-does-not-exist"] })
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(2)
      .build();
    agents.push(agent);
    const task = "What is the population of the fictional city of Aetheria?";
    const direct: AgentResult = await agent.run(task);
    expect(direct.success).toBe(false);

    const overStdio = await callAgent(await connectStdio(agent), task);
    const httpHandle = await agent.serveMCP({ port: 0 });
    handles.push(httpHandle);
    const overHttp = await callAgent(await connect(httpHandle.url), task);

    expect(overStdio.isError).toBe(true);
    expect(overHttp.isError).toBe(true);
    expect(textOf(overStdio)).toBe(declineMessage(direct));
    expect(textOf(overStdio)).toBe(textOf(overHttp));
  }, 20000);
});
