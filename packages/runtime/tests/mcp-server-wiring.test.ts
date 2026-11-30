// Run: bun test packages/runtime/tests/mcp-server-wiring.test.ts --timeout 20000
//
// `agent.serveMCP()` exposes the agent as one MCP tool over streamable HTTP
// (`@reactive-agents/mcp-server`). A real SDK client talks to a real server on
// 127.0.0.1 port 0, and the tool call runs the real agent (test provider).
import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ReactiveAgents, type ReactiveAgent } from "../src/index.js";
import { declineMessage } from "../src/agent/decline-message.js";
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
  it("a declining run is isError: true with the same message serveA2A() reports", async () => {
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
    // The direct run is the reference: serveA2A() fails its task with declineMessage(result).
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
