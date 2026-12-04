// Run: bun test packages/runtime/tests/seam-serve-mcp-run-data.test.ts --timeout 20000
//
// Direct-import pin for mcpStructuredOf in agent/serve-facade.ts: agent.serveMCP()
// reports the run's own data (runId, receipt, tool_calls, unknowns) as the MCP
// result's `structured` fields. The server sends runId by default and the heavy
// fields only when the call names them in `include`.
import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PassThrough } from "node:stream";
import { mcpStructuredOf, serveMcpFacade, type ServeDeps, type ServeMcpHandle } from "../src/agent/serve-facade.js";
import type { AgentResult } from "../src/builder/types.js";
import { ReactiveAgents, type ReactiveAgent } from "../src/index.js";

const handles: { stop(): Promise<void> }[] = [];
const clients: Client[] = [];
const agents: ReactiveAgent[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const handle of handles.splice(0)) await handle.stop();
  for (const agent of agents.splice(0)) await agent.dispose();
});

const realDeps = async (): Promise<ServeDeps> => {
  const agent = await ReactiveAgents.create()
    .withName("run-data-agent")
    .withProvider("test")
    .withTestScenario([{ text: "forty-two" }])
    .build();
  agents.push(agent);
  return { name: "run-data-agent", run: (input, options) => agent.run(input, options) };
};

/** A successful result with only the fields a case sets; the rest of AgentResult is irrelevant to the mapping. */
const resultOf = (fields: Record<string, unknown>): AgentResult =>
  ({ success: true, output: "ok", taskId: "task-1", ...fields }) as AgentResult;

const stubDeps = (fields: Record<string, unknown>): ServeDeps => ({
  name: "stub",
  run: async () => resultOf(fields),
});

type Format = { readonly responseFormat?: "text" | "json" };

async function connectStdio(deps: ServeDeps, format: Format = {}): Promise<Client> {
  const hostToServer = new PassThrough();
  const serverToHost = new PassThrough();
  handles.push(await serveMcpFacade(deps, { transport: "stdio", stdin: hostToServer, stdout: serverToHost, ...format }));
  const client = new Client({ name: "run-data-stdio", version: "0.0.0" });
  await client.connect(new StdioServerTransport(serverToHost, hostToServer));
  clients.push(client);
  return client;
}

async function connectHttp(deps: ServeDeps, format: Format = {}): Promise<Client> {
  const handle = (await serveMcpFacade(deps, { port: 0, ...format })) as ServeMcpHandle;
  handles.push(handle);
  const client = new Client({ name: "run-data-http", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
  clients.push(client);
  return client;
}

const call = async (client: Client, args: Record<string, unknown>): Promise<CallToolResult> =>
  (await client.callTool({ name: "run_agent", arguments: args })) as CallToolResult;

describe("mcpStructuredOf", () => {
  it("maps runId, receipt, tool names and unknowns from the run result", () => {
    const structured = mcpStructuredOf(
      resultOf({
        metadata: { toolCalls: [{ name: "web-search" }, { name: "read-file", arguments: { p: 1 } }], outstandingCriteria: ["c1"] },
        receipt: { verdict: "tool-grounded", toolsUsed: ["web-search"] },
      }),
    );
    expect(structured).toEqual({
      runId: "task-1",
      receipt: { verdict: "tool-grounded", toolsUsed: ["web-search"] },
      tool_calls: ["web-search", "read-file"],
      unknowns: ["c1"],
    });
  });

  it("prefers the trace run id and reports no fields the run did not have", () => {
    const structured = mcpStructuredOf(resultOf({ metadata: { runId: "run-9" } }));
    expect(structured).toEqual({ runId: "run-9" });
  });
});

for (const [label, connect] of [
  ["stdio", connectStdio],
  ["http", connectHttp],
] as const) {
  describe(`serveMCP over ${label}: run data`, () => {
    it("a default call returns the answer and runId only; include receipt adds the receipt", async () => {
      const client = await connect(await realDeps());
      const plain = await call(client, { input: "go" });
      expect(plain.structuredContent).toMatchObject({ answer: "forty-two" });
      expect(typeof (plain.structuredContent as { runId?: unknown }).runId).toBe("string");
      expect(plain.structuredContent).not.toHaveProperty("receipt");

      const withReceipt = await call(client, { input: "go", include: ["receipt"] });
      const receipt = (withReceipt.structuredContent as { receipt?: Record<string, unknown> }).receipt;
      expect(receipt).toBeDefined();
      expect(typeof receipt?.verdict).toBe("string");
      expect(JSON.parse(JSON.stringify(receipt))).toEqual(receipt);
    }, 20000);

    it("responseFormat json renders the text block as JSON with answer and runId; the default stays plain text", async () => {
      const plain = await call(await connect(await realDeps()), { input: "go" });
      expect((plain.content[0] as { text: string }).text).toBe("forty-two");

      const json = await call(await connect(await realDeps(), { responseFormat: "json" }), { input: "go" });
      const parsed = JSON.parse((json.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(parsed.answer).toBe("forty-two");
      expect(typeof parsed.runId).toBe("string");
    }, 20000);

    it("include tool_calls and unknowns returns them from the run result", async () => {
      const client = await connect(
        stubDeps({ metadata: { toolCalls: [{ name: "a" }, { name: "b" }] }, abstention: { reason: "r", missing: ["tool:x"] } }),
      );
      const out = await call(client, { input: "go", include: ["tool_calls", "unknowns"] });
      expect(out.structuredContent).toMatchObject({ runId: "task-1", tool_calls: ["a", "b"], unknowns: ["tool:x"] });
    }, 20000);
  });
}
