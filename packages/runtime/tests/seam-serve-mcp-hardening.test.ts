// Run: bun test packages/runtime/tests/seam-serve-mcp-hardening.test.ts --timeout 20000
//
// Direct-import pin for agent/serve-facade.ts (v0.20 security audit F1s/F3s,
// runtime half): a failed run never sends its `error` text to a remote MCP
// caller (it goes to `onError`), the call's abort signal reaches `run()`, and
// `maxConcurrentRuns` / `onError` are forwarded to @reactive-agents/mcp-server
// on both transports.
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PassThrough } from "node:stream";
import { mcpExecutor, serveMcpFacade, type ServeDeps, type ServeMcpHandle } from "../src/agent/serve-facade.js";
import { RUN_FAILED_MESSAGE as MCP_RUN_FAILED_MESSAGE, declineMessage, serveRunErrorLogger } from "../src/agent/decline-message.js";
import type { AgentResult } from "../src/builder/types.js";
import { ReactiveAgents, type ReactiveAgent } from "../src/index.js";

const SECRET_ERROR = "ECONNREFUSED 10.0.0.7:5432 at /srv/app/internal/db.ts:42 (token=sk-internal-xyz)";

const failed = (extra: Partial<AgentResult> = {}): AgentResult =>
  ({ success: false, output: "", error: SECRET_ERROR, ...extra }) as AgentResult;

const handles: { stop(): Promise<void> }[] = [];
const clients: Client[] = [];
const agents: ReactiveAgent[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const handle of handles.splice(0)) await handle.stop();
  for (const agent of agents.splice(0)) await agent.dispose();
});

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

async function connectHttp(url: string): Promise<Client> {
  const client = new Client({ name: "serve-mcp-hardening", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  clients.push(client);
  return client;
}

async function connectStdio(
  deps: ServeDeps,
  options: { maxConcurrentRuns?: number; runTimeoutMs?: number; onError?: (e: unknown) => void },
): Promise<Client> {
  const hostToServer = new PassThrough();
  const serverToHost = new PassThrough();
  const handle = await serveMcpFacade(deps, { transport: "stdio", stdin: hostToServer, stdout: serverToHost, ...options });
  handles.push(handle);
  const client = new Client({ name: "serve-mcp-hardening-stdio", version: "0.0.0" });
  await client.connect(new StdioServerTransport(serverToHost, hostToServer));
  clients.push(client);
  return client;
}

const call = async (client: Client, input: string, signal?: AbortSignal): Promise<CallToolResult> =>
  (await client.callTool({ name: "run_agent", arguments: { input } }, undefined, signal ? { signal } : undefined)) as CallToolResult;

/** A run() that stays in flight until `release()` (or its signal aborts). */
function gatedRun(): { deps: ServeDeps; started: Promise<AbortSignal | undefined>; release: () => void } {
  let onStart: (s: AbortSignal | undefined) => void = () => undefined;
  const started = new Promise<AbortSignal | undefined>((r) => (onStart = r));
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const deps: ServeDeps = {
    name: "gated",
    run: async (_input, options) => {
      onStart(options?.signal);
      await gate;
      return { success: true, output: "done" } as AgentResult;
    },
  };
  return { deps, started, release };
}

describe("mcpExecutor: failed runs", () => {
  it("RED-ON-CUT: a run error never reaches the caller; it goes to onError", async () => {
    const reported: unknown[] = [];
    const executor = mcpExecutor(async () => failed(), (e) => reported.push(e));
    const out = await executor("task", {});
    expect(out).toEqual({ output: MCP_RUN_FAILED_MESSAGE, success: false });
    expect(out.output).not.toContain("ECONNREFUSED");
    expect(reported).toEqual([SECRET_ERROR]);
  });

  it("an abstaining run keeps its abstention wording, not the error", async () => {
    const executor = mcpExecutor(async () => failed({ abstention: { reason: "needs a tool I do not have" } } as Partial<AgentResult>), () => undefined);
    const out = await executor("task", {});
    expect(out.output).toBe("Agent declined to complete the task: needs a tool I do not have");
  });

  it("a decline without an error is worded as declineMessage words it", async () => {
    const result = { success: false, output: "partial answer" } as AgentResult;
    expect(declineMessage(result)).toBe("partial answer");
    const out = await mcpExecutor(async () => result, () => undefined)("task", {});
    expect(out.output).toBe("partial answer");
  });

  it("RED-ON-CUT: with no onError, the detail goes to one stderr line, never stdout or the caller", async () => {
    const stderr = spyOn(console, "error").mockImplementation(() => undefined);
    const stdout = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const out = await mcpExecutor(async () => failed())("task", {});
      expect(out).toEqual({ output: MCP_RUN_FAILED_MESSAGE, success: false });
      expect(stderr.mock.calls).toEqual([[`[serveMCP] agent run failed: ${SECRET_ERROR}`]]);
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
  });

  it("serveRunErrorLogger labels the line with the server and reads a rejection's message", () => {
    const stderr = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      serveRunErrorLogger("serveA2A")(new RangeError("pool exhausted"));
      expect(stderr.mock.calls).toEqual([["[serveA2A] agent run failed: pool exhausted"]]);
    } finally {
      stderr.mockRestore();
    }
  });

  it("a throwing onError does not replace the decline text", async () => {
    const out = await mcpExecutor(async () => failed(), () => {
      throw new TypeError("reporter broke");
    })("task", {});
    expect(out.output).toBe(MCP_RUN_FAILED_MESSAGE);
  });

  it("RED-ON-CUT: the call's abort signal is passed to run()", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const controller = new AbortController();
    await mcpExecutor(async (_input, options) => {
      seen.push(options?.signal);
      return { success: true, output: "ok" } as AgentResult;
    })("task", { signal: controller.signal });
    expect(seen).toEqual([controller.signal]);
  });
});

describe("serveMcpFacade: forwarding over real transports", () => {
  it("HTTP: a failed run reaches the caller as the generic text and onError gets the detail", async () => {
    const reported: unknown[] = [];
    const handle = (await serveMcpFacade(
      { name: "failing", run: async () => failed() },
      { port: 0, onError: (e) => reported.push(e) },
    )) as ServeMcpHandle;
    handles.push(handle);
    const result = await call(await connectHttp(handle.url), "task");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(MCP_RUN_FAILED_MESSAGE);
    expect(JSON.stringify(result)).not.toContain("ECONNREFUSED");
    expect(reported).toEqual([SECRET_ERROR]);
  }, 20000);

  it("RED-ON-CUT: onError is forwarded, so a run() rejection's detail reaches it (stdio)", async () => {
    const reported: unknown[] = [];
    const client = await connectStdio(
      { name: "rejecting", run: async () => Promise.reject(new RangeError(SECRET_ERROR)) },
      { onError: (e) => reported.push(e) },
    );
    const result = await call(client, "task");
    expect(textOf(result)).toBe(MCP_RUN_FAILED_MESSAGE);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBeInstanceOf(RangeError);
  }, 20000);

  it("RED-ON-CUT: maxConcurrentRuns is forwarded over HTTP", async () => {
    const gated = gatedRun();
    const handle = (await serveMcpFacade(gated.deps, { port: 0, maxConcurrentRuns: 1 })) as ServeMcpHandle;
    handles.push(handle);
    const first = call(await connectHttp(handle.url), "one");
    await gated.started;
    const second = await call(await connectHttp(handle.url), "two");
    expect(second.isError).toBe(true);
    expect(textOf(second)).toContain("Server busy");
    gated.release();
    expect(textOf(await first)).toBe("done");
  }, 20000);

  it("RED-ON-CUT: maxConcurrentRuns is forwarded over stdio", async () => {
    const gated = gatedRun();
    const client = await connectStdio(gated.deps, { maxConcurrentRuns: 1 });
    const first = call(client, "one");
    await gated.started;
    const second = await call(client, "two");
    expect(textOf(second)).toContain("Server busy");
    gated.release();
    expect(textOf(await first)).toBe("done");
  }, 20000);

  it("RED-ON-CUT: a host cancel aborts the signal run() received", async () => {
    const gated = gatedRun();
    const client = await connectStdio(gated.deps, {});
    const controller = new AbortController();
    const pending = call(client, "long task", controller.signal).catch((e: unknown) => e);
    const runSignal = await gated.started;
    expect(runSignal?.aborted).toBe(false);
    controller.abort();
    await pending;
    await new Promise<void>((resolve) => {
      if (runSignal?.aborted) resolve();
      else runSignal?.addEventListener("abort", () => resolve(), { once: true });
    });
    expect(runSignal?.aborted).toBe(true);
    gated.release();
  }, 20000);
});

describe("serveMcpFacade: run budget (runTimeoutMs)", () => {
  it("RED-ON-CUT: runTimeoutMs is forwarded over HTTP; a hung run returns the timed-out tool error", async () => {
    const gated = gatedRun();
    const handle = (await serveMcpFacade(gated.deps, { port: 0, runTimeoutMs: 50 })) as ServeMcpHandle;
    handles.push(handle);
    const result = await call(await connectHttp(handle.url), "hangs");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Agent run timed out");
    gated.release();
  }, 20000);

  it("RED-ON-CUT: runTimeoutMs is forwarded over stdio; a hung run returns the timed-out tool error", async () => {
    const gated = gatedRun();
    const client = await connectStdio(gated.deps, { runTimeoutMs: 50 });
    const result = await call(client, "hangs");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Agent run timed out");
    gated.release();
  }, 20000);
});

describe("run(input, { signal })", () => {
  it("RED-ON-CUT: an aborted signal stops the real agent's run", async () => {
    const agent = await ReactiveAgents.create()
      .withName("signal-agent")
      .withProvider("test")
      .withTestScenario([{ text: "should not be returned" }])
      .build();
    agents.push(agent);
    const controller = new AbortController();
    controller.abort();
    const outcome = await agent.run("task", { signal: controller.signal }).then(
      (r) => ({ resolved: r.output }),
      (e: unknown) => ({ rejected: e }),
    );
    // Same rejection terminate() produces: AgentRunError wrapping KillSwitchTriggeredError.
    expect(outcome).toMatchObject({ rejected: { cause: { _tag: "KillSwitchTriggeredError" } } });
  }, 20000);
});
