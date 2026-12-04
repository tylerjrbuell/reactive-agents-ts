import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  createAgentMcpServer,
  McpServerConfigError,
  serveAgentMcpHttp,
  STEER_TOOL_NAME,
  type AgentExecutor,
  type AgentMcpHttpServer,
  type AgentMcpServerHandle,
  type AgentSteerFn,
} from "../src/index.js";
import { MAX_STEER_TEXT_CHARS, STEER_FAILED_MESSAGE } from "../src/agent-mcp-server.js";

const executor: AgentExecutor = async (input) => ({ output: `echo: ${input}`, success: true });

const open: { client: Client; handle: AgentMcpServerHandle }[] = [];
const servers: AgentMcpHttpServer[] = [];
const httpClients: Client[] = [];

async function connect(steer?: AgentSteerFn, onError?: (e: unknown) => void): Promise<Client> {
  const handle = createAgentMcpServer({
    name: "steer-agent",
    description: "Echoes the input",
    executor,
    ...(steer === undefined ? {} : { steer }),
    ...(onError === undefined ? {} : { onError }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await handle.connect(serverTransport);
  const client = new Client({ name: "steer-test", version: "0.0.0" });
  await client.connect(clientTransport);
  open.push({ client, handle });
  return client;
}

afterEach(async () => {
  for (const { client, handle } of open.splice(0)) {
    await client.close();
    await handle.close();
  }
  for (const client of httpClients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.stop();
});

const steerCall = (client: Client, args: Record<string, unknown>): Promise<CallToolResult> =>
  client.callTool({ name: STEER_TOOL_NAME, arguments: args }) as Promise<CallToolResult>;

describe("steer_run tool", () => {
  // RED-ON-CUT: without steer the tool list must stay exactly run_agent, unchanged.
  test("without steer, listTools is exactly the run_agent tool and steer_run is unknown", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["run_agent"]);
    expect(Object.keys(tools[0] ?? {}).sort()).toEqual(["description", "inputSchema", "name", "outputSchema", "title"]);
    await expect(steerCall(client, { runId: "r1", text: "go" })).rejects.toThrow("Unknown tool");
  });

  test("with steer, run_agent is unchanged and steer_run is listed second", async () => {
    const plain = await connect();
    const steered = await connect(async () => ({ accepted: true, id: "m1" }));
    const { tools: plainTools } = await plain.listTools();
    const { tools } = await steered.listTools();
    expect(tools.map((t) => t.name)).toEqual(["run_agent", STEER_TOOL_NAME]);
    expect(tools[0]).toEqual(plainTools[0] as NonNullable<(typeof plainTools)[0]>);
    expect(tools[1]?.inputSchema.required).toEqual(["runId", "text"]);
  });

  test("an accepted steer returns the receipt as structuredContent and passes runId and text through", async () => {
    const calls: [string, string][] = [];
    const client = await connect(async (runId, text) => {
      calls.push([runId, text]);
      return { accepted: true, id: "msg-1" };
    });
    const result = await steerCall(client, { runId: "task-9", text: "use the second source" });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ accepted: true, id: "msg-1" });
    expect(calls).toEqual([["task-9", "use the second source"]]);
  });

  for (const reason of ["queue-full", "too-long", "empty", "no-live-run"]) {
    test(`a rejected steer (${reason}) returns accepted:false with the reason, not a tool error`, async () => {
      const client = await connect(async () => ({ accepted: false, reason }));
      const result = await steerCall(client, { runId: "t", text: "x" });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ accepted: false, reason });
    });
  }

  test("the receipt is reduced to accepted, id and reason", async () => {
    const leaky = (async () => ({ accepted: true, id: "m", secret: "token" })) as AgentSteerFn;
    const client = await connect(leaky);
    expect((await steerCall(client, { runId: "t", text: "x" })).structuredContent).toEqual({ accepted: true, id: "m" });
  });

  test("bad arguments are InvalidParams, never echo values, and do not call steer", async () => {
    let called = 0;
    const client = await connect(async () => {
      called++;
      return { accepted: true };
    });
    for (const args of [{}, { runId: "t" }, { text: "x" }, { runId: "", text: "x" }, { runId: "t", text: "   " }, { runId: 5, text: "x" }, { runId: "t", text: 7 }]) {
      await expect(steerCall(client, args)).rejects.toThrow("Invalid arguments");
    }
    await expect(steerCall(client, { runId: "SECRET-ID", text: 7 })).rejects.not.toThrow("SECRET-ID");
    expect(called).toBe(0);
  });

  // RED-ON-CUT: dropping the runId pattern or the text cap lets these through to steer.
  test("runId must match the run_agent pattern and text is capped; refused before steer, values not echoed", async () => {
    let called = 0;
    const client = await connect(async () => {
      called++;
      return { accepted: true };
    });
    const badRunIds = ["has space", "a/b", "x".repeat(129), "semi;colon"];
    for (const runId of badRunIds) {
      await expect(steerCall(client, { runId, text: "x" })).rejects.toThrow("Invalid arguments");
    }
    await expect(steerCall(client, { runId: "SECRET id", text: "x" })).rejects.not.toThrow("SECRET");
    await expect(steerCall(client, { runId: "t", text: "x".repeat(MAX_STEER_TEXT_CHARS + 1) })).rejects.toThrow("Invalid arguments");
    await expect(steerCall(client, { runId: "t", text: "" })).rejects.toThrow("Invalid arguments");
    expect(called).toBe(0);
    const ok = await steerCall(client, { runId: "a_b.c:d-1", text: "x".repeat(MAX_STEER_TEXT_CHARS) });
    expect(ok.structuredContent).toEqual({ accepted: true });
    expect(called).toBe(1);
  });

  test("steer_run inputSchema advertises the runId pattern and the text cap", async () => {
    const client = await connect(async () => ({ accepted: true }));
    const steerTool = (await client.listTools()).tools.find((t) => t.name === STEER_TOOL_NAME);
    const props = steerTool?.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props["runId"]).toMatchObject({ maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" });
    expect(props["text"]).toMatchObject({ maxLength: MAX_STEER_TEXT_CHARS });
  });

  test("a throwing steer is a generic tool error and the detail goes to onError", async () => {
    const seen: unknown[] = [];
    const client = await connect(
      async () => {
        throw new Error("db password leaked");
      },
      (e) => seen.push(e),
    );
    const result = await steerCall(client, { runId: "t", text: "x" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(STEER_FAILED_MESSAGE);
    expect(JSON.stringify(result.content)).not.toContain("password");
    expect(seen).toHaveLength(1);
  });

  test("toolName steer_run clashes with the steer tool and is refused", () => {
    expect(() =>
      createAgentMcpServer({ name: "a", description: "d", executor, toolName: STEER_TOOL_NAME, steer: async () => ({ accepted: true }) }),
    ).toThrow(McpServerConfigError);
  });

  test("works over streamable HTTP, and an HTTP server without steer lists only run_agent", async () => {
    const withSteer = await serveAgentMcpHttp({
      name: "h",
      description: "d",
      executor,
      port: 0,
      steer: async (runId, text) => ({ accepted: runId === "live", ...(runId === "live" ? { id: text } : { reason: "no-live-run" }) }),
    });
    const without = await serveAgentMcpHttp({ name: "h", description: "d", executor, port: 0 });
    servers.push(withSteer, without);
    const a = new Client({ name: "t", version: "0.0.0" });
    await a.connect(new StreamableHTTPClientTransport(new URL(withSteer.url)));
    const b = new Client({ name: "t", version: "0.0.0" });
    await b.connect(new StreamableHTTPClientTransport(new URL(without.url)));
    httpClients.push(a, b);
    expect((await a.listTools()).tools.map((t) => t.name)).toEqual(["run_agent", STEER_TOOL_NAME]);
    expect((await b.listTools()).tools.map((t) => t.name)).toEqual(["run_agent"]);
    expect((await steerCall(a, { runId: "live", text: "hi" })).structuredContent).toEqual({ accepted: true, id: "hi" });
    expect((await steerCall(a, { runId: "gone", text: "hi" })).structuredContent).toEqual({ accepted: false, reason: "no-live-run" });
  });
});
