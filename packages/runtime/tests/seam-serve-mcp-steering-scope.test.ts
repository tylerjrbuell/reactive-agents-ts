// Run: bun run repo test packages/runtime/tests/seam-serve-mcp-steering-scope.test.ts
//
// Seam pin: the steerable-run registry is process-wide, but a serveMCP server's
// steer_run reaches only the runs that server started (a run_agent call with a
// caller runId). A caller authenticated to server A cannot steer, or learn the
// liveness of, a run of agent B. The in-process agent.steer stays process-wide.
// Also pins: HTTP steering needs token or oauth, and the registry never keeps
// an entry after a run fails, is terminated, times out or pauses for approval.
// Zero tokens: the scripted test provider answers every call.
import { afterEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpExecutor } from "../src/agent/serve-facade.js";
import type { AgentResult } from "../src/builder/types.js";
import { processSteerableRuns } from "../src/engine/steerable-runs.js";
import { ReactiveAgents, type ReactiveAgent } from "../src/index.js";

const handles: { stop(): Promise<void> }[] = [];
const clients: Client[] = [];
const agents: ReactiveAgent[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const handle of handles.splice(0)) await handle.stop();
  for (const agent of agents.splice(0)) await agent.dispose();
});

const probeTool = (onCall: () => void | Promise<unknown>, name = "probe-tool") => ({
  definition: {
    name,
    description: "Reads a probe value.",
    parameters: [{ name: "input", type: "string" as const, description: "Input", required: false }],
    riskLevel: "low" as const,
    requiresApproval: false,
    timeoutMs: 5_000,
    source: "function" as const,
  },
  handler: () => Effect.promise(async () => { await onCall(); return "probe ok"; }),
});

const scenario = [
  { toolCall: { name: "probe-tool", args: { input: "a" } } },
  { toolCall: { name: "probe-tool", args: { input: "b" } } },
  { text: "FINAL ANSWER: done" },
];

const buildAgent = async (name: string, onCall: () => void | Promise<unknown>): Promise<ReactiveAgent> => {
  const agent = await ReactiveAgents.create()
    .withName(name)
    .withProvider("test")
    .withTestScenario(scenario as never)
    .withTools({ tools: [probeTool(onCall)] })
    .withReasoning({ defaultStrategy: "reactive" })
    .withRequiredTools({ adaptive: false })
    .withMaxIterations(6)
    .build();
  agents.push(agent);
  return agent;
};

const connect = async (agent: ReactiveAgent): Promise<Client> => {
  const hostToServer = new PassThrough();
  const serverToHost = new PassThrough();
  handles.push(await agent.serveMCP({ transport: "stdio", stdin: hostToServer, stdout: serverToHost, steering: true }));
  const client = new Client({ name: "scope-client", version: "0.0.0" });
  await client.connect(new StdioServerTransport(serverToHost, hostToServer));
  clients.push(client);
  return client;
};

type Structured = { structuredContent?: { accepted?: boolean; reason?: string } };

describe("seam: serveMCP steer_run is scoped to the runs its server started", () => {
  it("server A cannot steer or probe agent B's live run; B's own agent.steer still works", async () => {
    const holder: { clientA?: Client; idB: string; viaA?: Structured; probeViaA?: { isError?: boolean; content?: unknown }; own?: ReturnType<ReactiveAgent["steer"]> } = { idB: "" };
    let fired = false;
    let agentB: ReactiveAgent | undefined;
    agentB = await buildAgent("agent-b", async () => {
      if (fired) return;
      fired = true;
      holder.viaA = (await holder.clientA?.callTool({ name: "steer_run", arguments: { runId: holder.idB, text: "FROM-A" } })) as Structured;
      holder.probeViaA = (await holder.clientA?.callTool({ name: "run_agent", arguments: { input: "x", runId: holder.idB } })) as { isError?: boolean };
      holder.own = agentB?.steer(holder.idB, "FROM-B-OWN");
    });
    const agentA = await buildAgent("agent-a", () => undefined);
    holder.clientA = await connect(agentA);
    await agentB.subscribe("AgentStreamStarted" as never, ((e: { taskId: string }) => { holder.idB = e.taskId; }) as never);
    const exchanges: string[] = [];
    await agentB.subscribe("LLMExchangeEmitted" as never, ((e: { messages?: unknown }) => { exchanges.push(JSON.stringify(e.messages)); }) as never);

    for await (const e of agentB.runStream("use the probe tool twice")) void e;

    expect(holder.viaA?.structuredContent).toMatchObject({ accepted: false, reason: "no-live-run" });
    // Refused like a malformed id, never "already in use": no liveness oracle.
    expect(JSON.stringify(holder.probeViaA?.content)).toContain("Invalid runId.");
    expect(holder.own?.accepted).toBe(true);
    expect(exchanges.some((m) => m.includes("FROM-B-OWN"))).toBe(true);
    expect(exchanges.some((m) => m.includes("FROM-A"))).toBe(false);
  }, 60_000);

  it("the executor records only the ids it started, and only while they run", async () => {
    const started = new Set<string>();
    let release: (r: AgentResult) => void = () => undefined;
    const gate = new Promise<AgentResult>((resolve) => { release = resolve; });
    const executor = mcpExecutor(() => gate, () => undefined, () => false, undefined, started);
    const pending = executor("t", { runId: "mine-1" } as never);
    expect([...started]).toEqual(["mine-1"]);
    release({ success: true, output: "ok", taskId: "mine-1" } as AgentResult);
    await pending;
    expect([...started]).toEqual([]);
  });

  it("an id live elsewhere answers like an invalid id", async () => {
    const executor = mcpExecutor(async () => ({ success: true, output: "ok", taskId: "t" } as AgentResult), () => undefined, (id) => id === "elsewhere");
    expect(await executor("t", { runId: "elsewhere" } as never)).toEqual(await executor("t", { runId: "bad id" } as never));
  });
});

describe("seam: serveMCP steering over HTTP needs authentication", () => {
  it("throws McpServerConfigError without token or oauth; allowed with token or an explicit opt-out; stdio unaffected", async () => {
    const agent = await buildAgent("http-steer", () => undefined);
    await expect(agent.serveMCP({ port: 0, steering: true })).rejects.toMatchObject({ _tag: "McpServerConfigError" });
    handles.push((await agent.serveMCP({ port: 0, steering: true, token: "t0ken-t0ken-t0ken" })) as { stop(): Promise<void> });
    handles.push((await agent.serveMCP({ port: 0, steering: true, allowUnauthenticatedSteering: true })) as { stop(): Promise<void> });
    handles.push(await agent.serveMCP({ port: 0 }) as { stop(): Promise<void> });
    handles.push(await agent.serveMCP({ transport: "stdio", stdin: new PassThrough(), stdout: new PassThrough(), steering: true }));
  }, 30_000);
});

describe("seam: the registry keeps no entry after a run ends", () => {
  const ids = () => processSteerableRuns().ids();

  it("after a failed run", async () => {
    const before = ids().length;
    const agent = await ReactiveAgents.create().withName("fails").withProvider("test")
      .withTestScenario([{ error: "boom" }] as never).withReasoning({ defaultStrategy: "reactive" }).withMaxIterations(2).build();
    agents.push(agent);
    try { for await (const e of agent.runStream("go")) void e; } catch { /* a failed stream may reject */ }
    expect(ids().length).toBe(before);
  }, 30_000);

  it("after a terminated run", async () => {
    const before = ids().length;
    const holder: { handle?: ReturnType<ReactiveAgent["runStream"]> } = {};
    let fired = false;
    const agent = await buildAgent("terminated", async () => {
      if (!fired) { fired = true; holder.handle?.terminate({ reason: "test" }); }
    });
    holder.handle = agent.runStream("use the probe tool twice");
    try { for await (const e of holder.handle) void e; } catch { /* cancelled */ }
    expect(ids().length).toBe(before);
  }, 30_000);

  it("after a timed-out run", async () => {
    const before = ids().length;
    const agent = await ReactiveAgents.create().withName("slow").withProvider("test")
      .withTestScenario(scenario as never)
      .withTools({ tools: [probeTool(() => new Promise((r) => setTimeout(r, 400)))] })
      .withReasoning({ defaultStrategy: "reactive" }).withRequiredTools({ adaptive: false })
      .withMaxIterations(6).withTimeout(150).build();
    agents.push(agent);
    try { for await (const e of agent.runStream("use the probe tool twice")) void e; } catch { /* timeout */ }
    await new Promise((r) => setTimeout(r, 600));
    expect(ids().length).toBe(before);
  }, 30_000);

  it("after a durable run pauses for approval", async () => {
    const before = ids().length;
    const dir = mkdtempSync(join(tmpdir(), "ra-steer-pause-"));
    try {
      const agent = await ReactiveAgents.create().withName("pauses").withProvider("test")
        .withTestScenario([{ toolCall: { name: "risky-tool", args: { input: "go" } } }, { text: "FINAL ANSWER: done" }] as never)
        .withTools({ tools: [{ definition: { ...probeTool(() => undefined, "risky-tool").definition }, handler: () => Effect.succeed("ran") }] })
        .withReasoning({ defaultStrategy: "reactive" }).withRequiredTools({ adaptive: false }).withMaxIterations(4)
        .withDurableRuns({ dir, checkpointEvery: 1 })
        .withApprovalPolicy({ tools: ["risky-tool"], mode: "detach" }).build();
      agents.push(agent);
      const result = await agent.run("use the risky tool");
      expect(result.status).toBe("awaiting-approval");
      expect(ids().length).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
