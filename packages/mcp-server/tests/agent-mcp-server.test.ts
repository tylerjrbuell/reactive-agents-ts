import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  AGENT_CARD_URI,
  createAgentMcpServer,
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_RUN_TIMEOUT_MS,
  DEFAULT_TOOL_NAME,
  type AgentExecutor,
  type AgentMcpServerHandle,
  type AgentMcpServerOptions,
} from "../src/index.js";
import { MAX_RUN_TIMEOUT_MS, RUN_TIMED_OUT_MESSAGE } from "../src/agent-mcp-server.js";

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

  // RED-ON-CUT: the raw executor error must reach onError, never the caller.
  test("an executor throw becomes a generic isError: true, the detail goes to onError, the server keeps answering", async () => {
    const reported: unknown[] = [];
    const { client } = await connect({
      executor: async () => {
        throw new Error("provider unreachable at 10.0.0.5 key=sk-123");
      },
      onError: (e) => reported.push(e),
    });
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "x" } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Agent run failed");
    expect(JSON.stringify(result)).not.toContain("provider unreachable");
    expect(reported).toHaveLength(1);
    expect(String(reported[0])).toContain("provider unreachable");
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
  });

  test("an onError that throws still yields the generic tool error", async () => {
    const { client } = await connect({
      executor: async () => {
        throw new Error("boom");
      },
      onError: () => {
        throw new Error("reporter broke");
      },
    });
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "x" } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("Agent run failed");
  });

  test("an unknown tool name is not echoed back", async () => {
    const { client } = await connect({ executor: async (i) => ({ output: i, success: true }) });
    const error = await client.callTool({ name: "<script>probe-name</script>", arguments: { input: "hi" } }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(String(error)).toMatch(/Unknown tool/);
    expect(String(error)).not.toContain("probe-name");
  });

  describe("maxConcurrentRuns", () => {
    /** An executor whose runs stay open until `releaseAll()`; counts how many started. */
    function gatedExecutor(): { executor: AgentExecutor; started: () => number; releaseAll: () => void } {
      let count = 0;
      const pending: (() => void)[] = [];
      return {
        executor: (input) => {
          count++;
          return new Promise((resolve) => pending.push(() => resolve({ output: input, success: true })));
        },
        started: () => count,
        releaseAll: () => {
          for (const resolve of pending.splice(0)) resolve();
        },
      };
    }

    // RED-ON-CUT: without the slot check every concurrent call starts a run.
    test("the default (4) lets four runs start; the fifth gets the busy tool error without running", async () => {
      expect(DEFAULT_MAX_CONCURRENT_RUNS).toBe(4);
      const gate = gatedExecutor();
      const { client } = await connect({ executor: gate.executor });
      const call = (i: number) => client.callTool({ name: "run_agent", arguments: { input: `t${i}` } }) as Promise<CallToolResult>;
      const first = [call(1), call(2), call(3), call(4)];
      while (gate.started() < 4) await new Promise((r) => setTimeout(r, 1));
      const fifth = await call(5);
      expect(fifth.isError).toBe(true);
      expect(textOf(fifth)).toMatch(/Server busy/);
      expect(gate.started()).toBe(4);
      gate.releaseAll();
      for (const result of await Promise.all(first)) expect(result.isError).toBeUndefined();
      // Slots come back once runs settle.
      const again = call(6);
      while (gate.started() < 5) await new Promise((r) => setTimeout(r, 1));
      gate.releaseAll();
      expect(textOf(await again)).toBe("t6");
    });

    test("a slot is released when the executor throws", async () => {
      let calls = 0;
      const { client } = await connect({
        maxConcurrentRuns: 1,
        onError: () => undefined,
        executor: async (input) => {
          calls++;
          if (calls === 1) throw new Error("first fails");
          return { output: input, success: true };
        },
      });
      await client.callTool({ name: "run_agent", arguments: { input: "a" } });
      const second = (await client.callTool({ name: "run_agent", arguments: { input: "b" } })) as CallToolResult;
      expect(textOf(second)).toBe("b");
    });

    test("a non-positive or non-integer limit is refused", () => {
      const executor: AgentExecutor = async () => ({ output: "", success: true });
      for (const maxConcurrentRuns of [0, -1, 1.5, Number.NaN]) {
        expect(() => createAgentMcpServer({ name: "n", description: "d", executor, maxConcurrentRuns })).toThrow(
          /maxConcurrentRuns/,
        );
      }
    });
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

  describe("runTimeoutMs", () => {
    // RED-ON-CUT: without the budget a run that never settles holds its slot forever.
    test("a run past the budget gets the timed-out tool error, its signal aborts, and its slot is freed", async () => {
      let hungSignal: AbortSignal | undefined;
      const reported: unknown[] = [];
      const { client } = await connect({
        runTimeoutMs: 30,
        maxConcurrentRuns: 1,
        onError: (e) => reported.push(e),
        executor: (input, ctx) => {
          if (input === "hang") {
            hungSignal = ctx.signal;
            // Never settles and ignores its signal: only the budget can end this run.
            return new Promise<never>(() => undefined);
          }
          return Promise.resolve({ output: input, success: true });
        },
      });
      const timedOut = (await client.callTool({ name: "run_agent", arguments: { input: "hang" } })) as CallToolResult;
      expect(timedOut.isError).toBe(true);
      expect(textOf(timedOut)).toBe(RUN_TIMED_OUT_MESSAGE);
      expect(hungSignal?.aborted).toBe(true);
      expect(reported).toHaveLength(1);
      expect(reported[0]).toMatchObject({ _tag: "McpRunTimeoutError" });
      expect(String(reported[0])).toContain("30 ms");
      // One slot only: the next call runs, so the hung run's slot came back.
      const next = (await client.callTool({ name: "run_agent", arguments: { input: "after" } })) as CallToolResult;
      expect(next.isError).toBeUndefined();
      expect(textOf(next)).toBe("after");
    });

    test("a run that settles inside the budget is unaffected", async () => {
      const { client } = await connect({
        runTimeoutMs: 5_000,
        executor: async (input) => ({ output: `done: ${input}`, success: true }),
      });
      const result = (await client.callTool({ name: "run_agent", arguments: { input: "quick" } })) as CallToolResult;
      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toBe("done: quick");
    });

    test("the default budget is DEFAULT_RUN_TIMEOUT_MS (five minutes)", () => {
      expect(DEFAULT_RUN_TIMEOUT_MS).toBe(300_000);
    });

    test("a zero, negative, fractional, NaN or over-large budget is refused", () => {
      const executor: AgentExecutor = async () => ({ output: "", success: true });
      for (const runTimeoutMs of [0, -1, 1.5, Number.NaN, MAX_RUN_TIMEOUT_MS + 1]) {
        expect(() => createAgentMcpServer({ name: "n", description: "d", executor, runTimeoutMs })).toThrow(/runTimeoutMs/);
      }
    });
  });

  describe("limits in the tool description", () => {
    test("the default limits are appended after the description", async () => {
      const { client } = await connect({ executor: async () => ({ output: "", success: true }) });
      const description = (await client.listTools()).tools[0]?.description ?? "";
      expect(description.startsWith("Answers test questions")).toBe(true);
      expect(description).toContain("at least 1 non-blank character");
      expect(description).toContain(`at most ${DEFAULT_MAX_CONCURRENT_RUNS} runs at once`);
      expect(description).toContain(`each run times out after ${DEFAULT_RUN_TIMEOUT_MS} ms`);
    });

    test("configured limits are the ones the host reads", async () => {
      const { client } = await connect({
        executor: async () => ({ output: "", success: true }),
        maxConcurrentRuns: 2,
        runTimeoutMs: 1500,
      });
      const description = (await client.listTools()).tools[0]?.description ?? "";
      expect(description).toContain("at most 2 runs at once");
      expect(description).toContain("each run times out after 1500 ms");
    });
  });

  describe("agent://card resource", () => {
    test("lists the card resource with a JSON mime type", async () => {
      const { client } = await connect({ executor: async () => ({ output: "", success: true }) });
      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri)).toEqual([AGENT_CARD_URI]);
      expect(resources[0]?.mimeType).toBe("application/json");
    });

    test("reads the default card: identity, the tool and the limits", async () => {
      const { client } = await connect({
        name: "test-agent",
        executor: async () => ({ output: "", success: true }),
        maxConcurrentRuns: 3,
        runTimeoutMs: 2000,
      });
      const read = await client.readResource({ uri: AGENT_CARD_URI });
      const first = read.contents[0];
      expect(first?.mimeType).toBe("application/json");
      const card: unknown = JSON.parse(first && "text" in first ? first.text : "null");
      expect(card).toEqual({
        name: "test-agent",
        description: "Answers test questions",
        version: client.getServerVersion()?.version,
        tool: { name: "run_agent", input: { type: "string", minLength: 1 } },
        limits: { maxConcurrentRuns: 3, runTimeoutMs: 2000 },
      });
    });

    test("a host-supplied card is served verbatim", async () => {
      const supplied = { name: "a2a-card", url: "http://127.0.0.1:3000", skills: [{ id: "research" }] };
      const { client } = await connect({ executor: async () => ({ output: "", success: true }), card: supplied });
      const read = await client.readResource({ uri: AGENT_CARD_URI });
      const first = read.contents[0];
      expect(JSON.parse(first && "text" in first ? first.text : "null")).toEqual(supplied);
    });

    test("an unknown resource is refused without echoing its URI", async () => {
      const { client } = await connect({ executor: async () => ({ output: "", success: true }) });
      const error = await client.readResource({ uri: "file:///probe-resource" }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(String(error)).toMatch(/Unknown resource/);
      expect(String(error)).not.toContain("probe-resource");
    });
  });

  describe("structuredContent", () => {
    test("the advertised outputSchema requires answer and types the optional fields", async () => {
      const { client } = await connect({ executor: async () => ({ output: "", success: true }) });
      const schema = (await client.listTools()).tools[0]?.outputSchema;
      expect(schema?.required).toEqual(["answer"]);
      expect(Object.keys(schema?.properties ?? {}).sort()).toEqual(["answer", "receipt", "runId", "sources", "tool_calls", "unknowns"]);
      expect(schema?.additionalProperties).toBe(true);
    });

    const fullRun: AgentExecutor = async () => ({
      output: "Paris",
      success: true,
      structured: {
        runId: "run-1",
        receipt: { verified: true, steps: 3, nested: { a: [1, 2] } },
        extra: { cost: 0.002, answer: "must not win" },
      },
    });

    const everything: AgentExecutor = async () => ({
      output: "Paris",
      success: true,
      structured: {
        runId: "run-1",
        receipt: { verified: true },
        sources: ["atlas.md"],
        tool_calls: ["search"],
        unknowns: ["population"],
        extra: { cost: 0.002 },
      },
    });
    const call = async (
      client: Client,
      args: Record<string, unknown>,
    ): Promise<CallToolResult> => (await client.callTool({ name: "run_agent", arguments: { input: "x", ...args } })) as CallToolResult;

    // RED-ON-CUT: making structuredOf ignore `include` (always full, or never full) turns these red.
    // The real SDK Client validates structuredContent against the advertised outputSchema in callTool,
    // so a schema/payload mismatch for any combination throws here.
    test("default is minimal: answer and runId only, however much the executor reports", async () => {
      const { client } = await connect({ executor: everything });
      const result = await call(client, {});
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ answer: "Paris", runId: "run-1" });
      expect(textOf(result)).toBe("Paris");
    });

    test.each([
      ["receipt", { receipt: { verified: true } }],
      ["tool_calls", { tool_calls: ["search"] }],
      ["sources", { sources: ["atlas.md"] }],
      ["unknowns", { unknowns: ["population"] }],
      ["extra", { cost: 0.002 }],
    ] as const)("include [%s] adds only that field", async (field, added) => {
      const { client } = await connect({ executor: everything });
      const result = await call(client, { include: [field] });
      expect(result.structuredContent).toEqual({ answer: "Paris", runId: "run-1", ...added });
    });

    test("every include together, and an empty include, validate against outputSchema", async () => {
      const { client } = await connect({ executor: everything });
      const all = await call(client, { include: ["receipt", "tool_calls", "sources", "unknowns", "extra", "receipt"] });
      expect(all.structuredContent).toEqual({
        answer: "Paris",
        runId: "run-1",
        receipt: { verified: true },
        sources: ["atlas.md"],
        tool_calls: ["search"],
        unknowns: ["population"],
        cost: 0.002,
      });
      expect((await call(client, { include: [] })).structuredContent).toEqual({ answer: "Paris", runId: "run-1" });
    });

    test("include never invents a field the executor did not report; extra cannot overwrite answer", async () => {
      const { client } = await connect({ executor: fullRun });
      const result = await call(client, { include: ["sources", "extra"] });
      expect(result.structuredContent).toEqual({ answer: "Paris", runId: "run-1", cost: 0.002 });
    });

    // RED-ON-CUT: spreading `extra` unfiltered returns these reserved keys unrequested, with the wrong type.
    test("extra cannot carry reserved keys: typed fields stay intact and unrequested ones stay absent", async () => {
      const hostile: AgentExecutor = async () => ({
        output: "Paris",
        success: true,
        structured: {
          runId: "run-1",
          sources: ["atlas.md"],
          extra: { cost: 1, receipt: "bad", sources: 5, tool_calls: "bad", unknowns: null, answer: "x", runId: "y" },
        },
      });
      const { client } = await connect({ executor: hostile });
      const extraOnly = await call(client, { include: ["extra"] });
      expect(extraOnly.structuredContent).toEqual({ answer: "Paris", runId: "run-1", cost: 1 });
      const withSources = await call(client, { include: ["extra", "sources"] });
      expect(withSources.structuredContent).toEqual({ answer: "Paris", runId: "run-1", cost: 1, sources: ["atlas.md"] });
    });

    test.each([
      ["include not an array", { include: "receipt" }],
      ["include entry unknown", { include: ["receipt", "secret-probe"] }],
      ["include entry not a string", { include: [1] }],
      ["format unknown", { format: "yaml-probe" }],
      ["format not a string", { format: 5 }],
    ])("bad value (%s) is InvalidParams, never echoed, and the executor does not run", async (_name, args) => {
      let runs = 0;
      const { client } = await connect({ executor: async () => (runs++, { output: "x", success: true }) });
      const error = await call(client, args).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(String(error)).toMatch(/Invalid arguments/);
      expect(String(error)).not.toContain("probe");
      expect(runs).toBe(0);
    });

    test("format json per call: the text block parses to the same object as structuredContent", async () => {
      const { client } = await connect({ executor: everything });
      const result = await call(client, { format: "json", include: ["receipt"] });
      expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
      expect(JSON.parse(textOf(result))).toHaveProperty("receipt", { verified: true });
    });

    test("per-call format text overrides a server responseFormat json, and the reverse", async () => {
      const { client } = await connect({ executor: everything, responseFormat: "json" });
      expect(textOf(await call(client, {}))).toBe(JSON.stringify({ answer: "Paris", runId: "run-1" }));
      expect(textOf(await call(client, { format: "text" }))).toBe("Paris");
    });

    test("the tool advertises include and format in its inputSchema and description", async () => {
      const { client } = await connect({ executor: everything });
      const tool = (await client.listTools()).tools[0];
      expect(tool?.inputSchema.required).toEqual(["input"]);
      expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["format", "include", "input", "runId"]);
      expect(tool?.description).toContain("include");
    });

    test("a caller-chosen runId reaches the executor context and is echoed when the executor reports none", async () => {
      const seen: (string | undefined)[] = [];
      const { client } = await connect({
        executor: async (_input, ctx) => {
          seen.push(ctx.runId);
          return { output: "ok", success: true };
        },
      });
      const result = (await client.callTool({ name: "run_agent", arguments: { input: "x", runId: "steer-1.a:b_c" } })) as CallToolResult;
      expect(seen).toEqual(["steer-1.a:b_c"]);
      expect(result.structuredContent).toEqual({ answer: "ok", runId: "steer-1.a:b_c" });
    });

    test("an executor-reported runId wins over the requested one; no runId argument means no context key", async () => {
      const keys: string[][] = [];
      const { client } = await connect({
        executor: async (_input, ctx) => {
          keys.push(Object.keys(ctx));
          return { output: "ok", success: true, structured: { runId: "real-1" } };
        },
      });
      const withId = (await client.callTool({ name: "run_agent", arguments: { input: "x", runId: "mine" } })) as CallToolResult;
      expect(withId.structuredContent).toEqual({ answer: "ok", runId: "real-1" });
      await client.callTool({ name: "run_agent", arguments: { input: "x" } });
      expect(keys).toEqual([["signal", "runId"], ["signal"]]);
    });

    test("a malformed runId is InvalidParams, never reaches the executor and is never echoed", async () => {
      let ran = false;
      const { client } = await connect({
        executor: async () => {
          ran = true;
          return { output: "ok", success: true };
        },
      });
      const bad: unknown[] = ["", "has space SECRET", "x".repeat(129), "semi;colon", 7, ["a"]];
      for (const runId of bad) {
        const error = await client.callTool({ name: "run_agent", arguments: { input: "x", runId } }).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(Error);
        const message = (error as Error).message;
        expect(message).toContain("-32602");
        expect(message).toContain("`runId`");
        expect(message).not.toContain("SECRET");
        expect(message).not.toContain("xxxxxxxx");
      }
      expect(ran).toBe(false);
    });

    test("responseFormat json: the text block parses to the same object as structuredContent", async () => {
      const { client } = await connect({ executor: fullRun, responseFormat: "json" });
      const result = await call(client, {});
      expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
      expect(JSON.parse(textOf(result))).toHaveProperty("runId", "run-1");
    });

    test("responseFormat json leaves errors as plain text", async () => {
      const { client } = await connect({
        executor: async () => ({ output: "declined", success: false }),
        responseFormat: "json",
      });
      const result = (await client.callTool({ name: "run_agent", arguments: { input: "x" } })) as CallToolResult;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("declined");
    });

    test("default responseFormat is text: the plain answer, even when run data is reported", async () => {
      const { client } = await connect({ executor: fullRun });
      const result = (await client.callTool({ name: "run_agent", arguments: { input: "x" } })) as CallToolResult;
      expect(textOf(result)).toBe("Paris");
    });

    test("an invalid responseFormat fails at startup", () => {
      const executor: AgentExecutor = async () => ({ output: "", success: true });
      expect(() => createAgentMcpServer({ name: "n", description: "d", executor, responseFormat: "yaml" as never })).toThrow(/responseFormat/);
    });

    // The original {output, success} contract: text unchanged, structuredContent added.
    test("a plain {output, success} run returns the text and an answer-only structuredContent", async () => {
      const { client } = await connect({ executor: async () => ({ output: "Paris", success: true }) });
      const result = (await client.callTool({ name: "run_agent", arguments: { input: "capital of France?" } })) as CallToolResult;
      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toBe("Paris");
      expect(result.structuredContent).toEqual({ answer: "Paris" });
    });

    test("requested fields pass through; unreported fields are not invented", async () => {
      const { client } = await connect({
        executor: async () => ({
          output: "Paris, per the atlas.",
          success: true,
          structured: { sources: ["atlas.md"], tool_calls: ["search"] },
        }),
      });
      const result = (await client.callTool({
        name: "run_agent",
        arguments: { input: "x", include: ["sources", "tool_calls", "unknowns"] },
      })) as CallToolResult;
      expect(result.structuredContent).toEqual({
        answer: "Paris, per the atlas.",
        sources: ["atlas.md"],
        tool_calls: ["search"],
      });
      expect(result.structuredContent).not.toHaveProperty("unknowns");
    });

    test("structured.answer replaces output in structuredContent only; the text stays the output", async () => {
      const { client } = await connect({
        executor: async () => ({ output: "long form text", success: true, structured: { answer: "short" } }),
      });
      const result = (await client.callTool({ name: "run_agent", arguments: { input: "x" } })) as CallToolResult;
      expect(textOf(result)).toBe("long form text");
      expect(result.structuredContent).toEqual({ answer: "short" });
    });

    test("a failed run (success: false) carries no structuredContent", async () => {
      const { client } = await connect({
        executor: async () => ({ output: "declined", success: false, structured: { unknowns: ["scope"] } }),
      });
      const result = (await client.callTool({ name: "run_agent", arguments: { input: "x" } })) as CallToolResult;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
    });
  });
});
