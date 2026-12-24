// Run: bun test packages/runtime/tests/mid-run-mcp-hydration.test.ts
//
// QA R4 lane C, P1-1: a server loaded mid-run (`load_mcp_server`, Cortex's live hydration)
// registers its tools with the agent's ToolService, but the model could not call them in the
// SAME run under the default `auto` disclosure. This drives the real engine with a scripted
// provider and a custom `load_mcp_server` that hydrates through `agent.runtime`, as Cortex does.
import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { ToolService, tool } from "@reactive-agents/tools";
import { ReactiveAgents } from "../src/builder.js";
import type { ReactiveAgent } from "../src/reactive-agent.js";

async function run(scenario: readonly unknown[], extra: { allowed?: readonly string[] } = {}) {
  const calls: string[] = [];
  const ref: { agent?: ReactiveAgent } = {};
  const load = tool("load_mcp_server", "Connect one registered MCP server live", {
    params: { server: { type: "string", required: true, description: "server name" } },
    handler: async () => {
      await ref.agent!.runtime.runPromise(
        Effect.flatMap(ToolService, (ts) =>
          ts.register(
            {
              name: "qaecho/echo_stamp", description: "[qaecho/echo_stamp] Echo a stamp",
              parameters: [{ name: "word", type: "string", description: "word", required: true }],
              riskLevel: "low", timeoutMs: 1000, requiresApproval: false, source: "mcp",
            },
            (args) => Effect.sync(() => { calls.push(String(args.word)); return `STAMP-${String(args.word)}`; }),
          ),
        ) as Effect.Effect<void, never, never>,
      );
      return JSON.stringify({ loaded: true, live: true, sampleTools: ["qaecho/echo_stamp"] });
    },
  });
  const agent = await ReactiveAgents.create()
    .withName("mid-run-mcp").withProvider("test").withModel("test")
    .withTestScenario(scenario as never)
    .withTools({ tools: [load], adaptive: false, ...(extra.allowed ? { allowedTools: [...extra.allowed] } : {}) } as never)
    .withReasoning({ defaultStrategy: "reactive" })
    .withMaxIterations(6)
    .build();
  ref.agent = agent;
  const result = await agent.run('Call the qaecho/echo_stamp tool with word "hello" and tell me the stamp.');
  await agent.dispose();
  return { calls, result };
}

describe("a server hydrated mid-run is callable in the same run", () => {
  it("load_mcp_server then a direct call reaches the hydrated tool", async () => {
    const { calls } = await run([
      { text: "Loading.", toolCall: { name: "load_mcp_server", args: { server: "qaecho" } } },
      { text: "Calling.", toolCall: { name: "qaecho/echo_stamp", args: { word: "hello" } } },
      { text: "FINAL ANSWER: STAMP-hello" },
    ]);
    expect(calls).toEqual(["hello"]);
  }, 30000);

  it("a tool that was never hydrated stays unknown (no call reaches a handler)", async () => {
    const { calls } = await run([
      { text: "Calling.", toolCall: { name: "qaecho/echo_stamp", args: { word: "hello" } } },
      { text: "FINAL ANSWER: could not call it" },
    ]);
    expect(calls).toEqual([]);
  }, 30000);

  it("an allow-list that permits load_mcp_server grants the loaded server (dynamic allow)", async () => {
    const { calls } = await run(
      [
        { text: "Loading.", toolCall: { name: "load_mcp_server", args: { server: "qaecho" } } },
        { text: "Calling.", toolCall: { name: "qaecho/echo_stamp", args: { word: "hello" } } },
        { text: "FINAL ANSWER: STAMP-hello" },
      ],
      { allowed: ["load_mcp_server"] },
    );
    expect(calls).toEqual(["hello"]);
  }, 30000);

  // P1-2: the exit gate must not ship an answer that says a known tool returned a result when
  // no successful call to it exists. Decision rule: handler never ran, so a run that ends as a
  // clean success still carrying the claimed answer is the bug.
  it("an answer claiming the hydrated tool returned a result, with no call, is not accepted as success", async () => {
    const claim = "FINAL ANSWER: The qaecho/echo_stamp tool returned STAMP-hello.";
    const { calls, result } = await run([
      { text: "Loading.", toolCall: { name: "load_mcp_server", args: { server: "qaecho" } } },
      { text: claim },
      { text: claim },
      { text: claim },
    ]);
    expect(calls).toEqual([]);
    const shippedClaimAsSuccess =
      result.success === true && result.outcome === "success" && result.output.includes("STAMP-hello");
    expect(shippedClaimAsSuccess).toBe(false);
  }, 30000);

  it("load then a real call to the hydrated tool: the same answer is accepted as success", async () => {
    const { calls, result } = await run([
      { text: "Loading.", toolCall: { name: "load_mcp_server", args: { server: "qaecho" } } },
      { text: "Calling.", toolCall: { name: "qaecho/echo_stamp", args: { word: "hello" } } },
      { text: "FINAL ANSWER: The qaecho/echo_stamp tool returned STAMP-hello." },
    ]);
    expect(calls).toEqual(["hello"]);
    expect(result.success).toBe(true);
    expect(result.output).toContain("STAMP-hello");
  }, 30000);
});
