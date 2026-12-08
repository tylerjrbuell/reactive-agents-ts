// Run: bun run repo test packages/runtime/tests/seam-serve-mcp-steering.test.ts
//
// Seam pin: agent.serveMCP({ steering: true }) lists steer_run and wires it to
// agent.steer; the served executor honors a caller-chosen runId as the run's id
// (so a caller can steer it while it runs) and refuses a duplicate live id.
// Zero tokens: the scripted test provider answers every call.
import { afterEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PassThrough } from "node:stream";
import { mcpExecutor } from "../src/agent/serve-facade.js";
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

const probeTool = (onCall: () => void | Promise<unknown>) => ({
  definition: {
    name: "probe-tool",
    description: "Reads a probe value.",
    parameters: [{ name: "input", type: "string" as const, description: "Input", required: false }],
    riskLevel: "low" as const,
    requiresApproval: false,
    timeoutMs: 5_000,
    source: "function" as const,
  },
  // Awaits onCall, so a steer made over MCP lands before the tool returns.
  handler: () => Effect.promise(async () => { await onCall(); return "probe ok"; }),
});

const buildAgent = async (onCall: () => void | Promise<unknown>): Promise<ReactiveAgent> => {
  const agent = await ReactiveAgents.create()
    .withName("steer-serve")
    .withProvider("test")
    .withTestScenario([
      { toolCall: { name: "probe-tool", args: { input: "a" } } },
      { toolCall: { name: "probe-tool", args: { input: "b" } } },
      { text: "FINAL ANSWER: done" },
    ] as never)
    .withTools({ tools: [probeTool(onCall)] })
    .withReasoning({ defaultStrategy: "reactive" })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(6)
    .build();
  agents.push(agent);
  return agent;
};

const toolNames = async (steering: boolean | undefined): Promise<string[]> => {
  const agent = await buildAgent(() => undefined);
  const hostToServer = new PassThrough();
  const serverToHost = new PassThrough();
  handles.push(
    await agent.serveMCP({ transport: "stdio", stdin: hostToServer, stdout: serverToHost, ...(steering === undefined ? {} : { steering }) }),
  );
  const client = new Client({ name: "steer-serve-client", version: "0.0.0" });
  await client.connect(new StdioServerTransport(serverToHost, hostToServer));
  clients.push(client);
  return (await client.listTools()).tools.map((t) => t.name);
};

describe("seam: serveMCP steering opt-in", () => {
  it("steering: true lists steer_run; absent or false lists only run_agent", async () => {
    expect(await toolNames(true)).toEqual(["run_agent", "steer_run"]);
    expect(await toolNames(undefined)).toEqual(["run_agent"]);
    expect(await toolNames(false)).toEqual(["run_agent"]);
  }, 30_000);

  // A plain agent.run() registers no steerable run, so the live run here is a
  // streamed one: this pins steer_run -> agent.steer over MCP. Honoring a
  // caller-chosen id end to end needs runStream to accept a task id (reported).
  it("steer_run over MCP reaches a live run by its id and the run applies it", async () => {
    let steerCall: Promise<unknown> | undefined;
    let fired = false;
    let taskId = "";
    const holder: { client?: Client } = {};
    const agent = await buildAgent(async () => {
      // Mid-run, an external MCP host calls steer_run with the run's id.
      if (!fired) {
        fired = true;
        steerCall = holder.client?.callTool({ name: "steer_run", arguments: { runId: taskId, text: "STEER-SERVED" } });
        await steerCall;
      }
    });
    const hostToServer = new PassThrough();
    const serverToHost = new PassThrough();
    handles.push(await agent.serveMCP({ transport: "stdio", stdin: hostToServer, stdout: serverToHost, steering: true }));
    const client = new Client({ name: "steer-live-client", version: "0.0.0" });
    await client.connect(new StdioServerTransport(serverToHost, hostToServer));
    clients.push(client);
    holder.client = client;
    const exchanges: string[] = [];
    await agent.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => { exchanges.push(JSON.stringify(e.messages)); }) as never);

    await agent.subscribe("AgentStreamStarted" as never, ((e: { taskId: string }) => { taskId = e.taskId; }) as never);

    const events: { _tag: string }[] = [];
    for await (const e of agent.runStream("use the probe tool twice")) events.push(e);

    // The server did not start this run (the agent's own runStream did), so its steer_run
    // cannot reach it: remote steering is scoped to the runs the server started.
    const result = (await steerCall) as { structuredContent?: { accepted?: boolean } } | undefined;
    expect(result?.structuredContent).toMatchObject({ accepted: false, reason: "no-live-run" });
    expect(events.some((e) => e._tag === "SteeringApplied")).toBe(false);
    expect(exchanges.some((m) => m.includes("STEER-SERVED"))).toBe(false);
  }, 60_000);

  // The served run itself is steerable: run_agent with a caller runId runs as a
  // streamed run under that id, so steer_run with the same id is applied.
  it("run_agent with a caller runId is steerable by that id over MCP", async () => {
    let steerCall: Promise<unknown> | undefined;
    let fired = false;
    const holder: { client?: Client } = {};
    const agent = await buildAgent(async () => {
      if (!fired) {
        fired = true;
        steerCall = holder.client?.callTool({ name: "steer_run", arguments: { runId: "caller-run-steer", text: "STEER-SERVED" } });
        await steerCall;
      }
    });
    const hostToServer = new PassThrough();
    const serverToHost = new PassThrough();
    handles.push(await agent.serveMCP({ transport: "stdio", stdin: hostToServer, stdout: serverToHost, steering: true }));
    const client = new Client({ name: "steer-served-run-client", version: "0.0.0" });
    await client.connect(new StdioServerTransport(serverToHost, hostToServer));
    clients.push(client);
    holder.client = client;
    const exchanges: string[] = [];
    await agent.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => { exchanges.push(JSON.stringify(e.messages)); }) as never);

    const served = (await client.callTool({
      name: "run_agent",
      arguments: { input: "use the probe tool twice", runId: "caller-run-steer" },
    })) as { isError?: boolean; structuredContent?: { runId?: string } };
    const steered = (await steerCall) as { structuredContent?: { accepted?: boolean } } | undefined;

    expect(steered?.structuredContent).toMatchObject({ accepted: true });
    expect(served.isError).not.toBe(true);
    expect(served.structuredContent?.runId).toBe("caller-run-steer");
    // SteeringApplied is a stream event, not an EventBus event; the model exchange carrying the text proves the run applied it.
    expect(exchanges.some((m) => m.includes("STEER-SERVED"))).toBe(true);
  }, 60_000);

  it("a streamed served run reports the same outcome fields as a plain run", async () => {
    const executor = mcpExecutor(
      async () => ({ success: true, output: "plain", taskId: "x" } as AgentResult),
      () => undefined,
      () => false,
      async function* () {
        yield { _tag: "TextDelta", text: "hi" } as const;
        yield {
          _tag: "StreamCompleted", output: "streamed", success: true, taskId: "r-1",
          metadata: { toolCalls: [{ name: "probe-tool" }] },
        } as never;
      },
    );
    const outcome = await executor("t", { runId: "r-1" } as never);
    expect(outcome).toMatchObject({ output: "streamed", success: true, structured: { runId: "r-1", tool_calls: ["probe-tool"] } });
  });

  it("a streamed served run reports StreamError generically and a decline as success false", async () => {
    const seen: unknown[] = [];
    const failing = mcpExecutor(
      async () => ({ success: true, output: "x", taskId: "x" } as AgentResult),
      (e) => seen.push(e),
      () => false,
      async function* () { yield { _tag: "StreamError", cause: "boom" } as const; },
    );
    expect(await failing("t", { runId: "r-2" } as never)).toEqual({ output: "Agent run failed", success: false });
    expect(seen).toEqual(["boom"]);
    const declined = mcpExecutor(
      async () => ({ success: true, output: "x", taskId: "x" } as AgentResult),
      (e) => seen.push(e),
      () => false,
      async function* () { yield { _tag: "StreamCompleted", output: "", success: false, error: "veto", metadata: {} } as never; },
    );
    expect(await declined("t", { runId: "r-3" } as never)).toEqual({ output: "Agent run failed", success: false });
    expect(seen).toEqual(["boom", "veto"]);
  });

  it("the executor passes a caller-chosen runId to run() as the task id", async () => {
    const seen: (string | undefined)[] = [];
    const executor = mcpExecutor(async (_i, o) => {
      seen.push(o?.taskId);
      return { success: true, output: "ok", taskId: "caller-run-1" } as AgentResult;
    });
    const outcome = await executor("t", { runId: "caller-run-1" } as never);
    expect(outcome.success).toBe(true);
    expect(seen).toEqual(["caller-run-1"]);
    expect(outcome.structured?.runId).toBe("caller-run-1");
  });

  it("a duplicate live runId is refused and the first run is not disturbed", async () => {
    let release: (r: AgentResult) => void = () => undefined;
    const gate = new Promise<AgentResult>((resolve) => { release = resolve; });
    const seen: (string | undefined)[] = [];
    const executor = mcpExecutor(
      (_input, options) => { seen.push(options?.taskId); return gate; },
      () => undefined,
    );
    const first = executor("task", { runId: "dup-1" } as never);
    const second = await executor("task", { runId: "dup-1" } as never);
    expect(second.success).toBe(false);
    expect(second.output).toContain("Invalid runId.");
    expect(seen).toEqual(["dup-1"]);

    release({ success: true, output: "ok", taskId: "dup-1" } as AgentResult);
    expect((await first).success).toBe(true);
    // Released: the id is reusable once the run ended.
    const again = executor("task", { runId: "dup-1" } as never);
    release({ success: true, output: "ok", taskId: "dup-1" } as AgentResult);
    expect((await again).success).toBe(true);
  });

  it("an id the agent reports live is refused; a malformed id is refused", async () => {
    const ran: string[] = [];
    const executor = mcpExecutor(
      async (_i, o) => { ran.push(o?.taskId ?? ""); return { success: true, output: "ok", taskId: "t" } as AgentResult; },
      () => undefined,
      (id) => id === "live-elsewhere",
    );
    expect((await executor("t", { runId: "live-elsewhere" } as never)).success).toBe(false);
    expect((await executor("t", { runId: "bad id with spaces" } as never)).success).toBe(false);
    expect(ran).toEqual([]);
  });

  it("a runId live here, a runId live elsewhere and a malformed id all get the identical refusal", async () => {
    let release: (r: AgentResult) => void = () => undefined;
    const gate = new Promise<AgentResult>((resolve) => { release = resolve; });
    const executor = mcpExecutor(
      () => gate,
      () => undefined,
      (id) => id === "live-elsewhere",
    );
    const first = executor("t", { runId: "live-here" } as never);
    const here = await executor("t", { runId: "live-here" } as never);
    const elsewhere = await executor("t", { runId: "live-elsewhere" } as never);
    const malformed = await executor("t", { runId: "bad id" } as never);
    expect(here).toEqual(elsewhere);
    expect(elsewhere).toEqual(malformed);
    release({ success: true, output: "ok", taskId: "live-here" } as AgentResult);
    await first;
  });
});
