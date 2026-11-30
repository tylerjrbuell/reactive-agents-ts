import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  createAgentMcpServer,
  DEFAULT_TOOL_NAME,
  type AgentExecutor,
  type AgentMcpServerHandle,
  type AgentMcpServerOptions,
} from "../src/index.js";

// Real protocol round-trip: an SDK Client talks to the server over a linked in-memory transport pair.
const open: { client: Client; handle: AgentMcpServerHandle }[] = [];

async function connect(
  overrides: Partial<AgentMcpServerOptions> & { executor: AgentExecutor },
): Promise<{ client: Client; handle: AgentMcpServerHandle }> {
  const handle = createAgentMcpServer({ name: "test-agent", description: "Answers test questions", ...overrides });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await handle.connect(serverTransport);
  const client = new Client({ name: "agent-mcp-server-test", version: "0.0.0" });
  await client.connect(clientTransport);
  const pair = { client, handle };
  open.push(pair);
  return pair;
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

afterEach(async () => {
  for (const { client, handle } of open.splice(0)) {
    await client.close();
    await handle.close();
  }
});

describe("createAgentMcpServer", () => {
  test("advertises exactly one tool, run_agent by default, with the configured description", async () => {
    const { client } = await connect({ executor: async () => ({ output: "", success: true }) });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe(DEFAULT_TOOL_NAME);
    expect(DEFAULT_TOOL_NAME).toBe("run_agent");
    expect(tools[0]?.description).toContain("Answers test questions");
    expect(tools[0]?.title).toBe("test-agent");
    expect(tools[0]?.inputSchema.required).toEqual(["input"]);
  });

  // RED-ON-CUT: the handshake default must be the package version, never a hand-typed literal
  // (live 2026-11-30: `rax serve --protocol mcp` advertised serverInfo.version "0.0.0").
  test("serverInfo.version defaults to the package.json version; an explicit version wins", async () => {
    const pkg: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const expected = typeof pkg === "object" && pkg !== null && "version" in pkg ? pkg.version : undefined;
    expect(typeof expected).toBe("string");
    expect(expected).not.toBe("0.0.0");

    const executor: AgentExecutor = async () => ({ output: "", success: true });
    const { client: byDefault } = await connect({ executor });
    expect(byDefault.getServerVersion()).toEqual({ name: "test-agent", version: expected as string });

    const { client: explicit } = await connect({ executor, version: "9.8.7" });
    expect(explicit.getServerVersion()?.version).toBe("9.8.7");
  });

  // RED-ON-CUT: the tool callback must call the executor with the caller's input and return its output.
  test("tools/call runs the executor with the caller's input and returns its output", async () => {
    const seen: string[] = [];
    const { client } = await connect({
      executor: async (input) => {
        seen.push(input);
        return { output: `answer to: ${input}`, success: true };
      },
    });
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "what is 2+2?" } })) as CallToolResult;
    expect(seen).toEqual(["what is 2+2?"]);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toBe("answer to: what is 2+2?");
  });

  test("success: false becomes isError: true with the output text", async () => {
    const { client } = await connect({ executor: async () => ({ output: "declined: out of scope", success: false }) });
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "x" } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("declined: out of scope");
  });

  test("an executor throw becomes isError: true and the server keeps answering", async () => {
    const { client } = await connect({
      executor: async () => {
        throw new Error("provider unreachable");
      },
    });
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "x" } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("provider unreachable");
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
  });

  test("a custom toolName is honored", async () => {
    const { client } = await connect({ toolName: "ask_researcher", executor: async (i) => ({ output: i, success: true }) });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["ask_researcher"]);
    const result = (await client.callTool({ name: "ask_researcher", arguments: { input: "hi" } })) as CallToolResult;
    expect(textOf(result)).toBe("hi");
    await expect(client.callTool({ name: "run_agent", arguments: { input: "hi" } })).rejects.toThrow(/Unknown tool/);
  });

  test("missing, empty or non-string input is an InvalidParams error and the executor does not run", async () => {
    let calls = 0;
    const { client } = await connect({
      executor: async () => {
        calls++;
        return { output: "", success: true };
      },
    });
    await expect(client.callTool({ name: "run_agent", arguments: {} })).rejects.toThrow(/input/);
    await expect(client.callTool({ name: "run_agent", arguments: { input: 42 } })).rejects.toThrow(/input/);
    await expect(client.callTool({ name: "run_agent", arguments: { input: "  " } })).rejects.toThrow(/input/);
    expect(calls).toBe(0);
  });

  test("the executor context carries only an abort signal, which aborts when the server closes", async () => {
    let context: { readonly signal?: AbortSignal } | undefined;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    const { client, handle } = await connect({
      executor: (_input, ctx) => {
        context = ctx;
        started();
        return new Promise((resolve) =>
          ctx.signal?.addEventListener("abort", () => resolve({ output: "aborted", success: false })),
        );
      },
    });
    const call = client.callTool({ name: "run_agent", arguments: { input: "long task" } }).catch(() => undefined);
    await startedP;
    expect(Object.keys(context ?? {})).toEqual(["signal"]);
    expect(context?.signal?.aborted).toBe(false);
    await handle.close();
    expect(context?.signal?.aborted).toBe(true);
    await call;
  });
});
