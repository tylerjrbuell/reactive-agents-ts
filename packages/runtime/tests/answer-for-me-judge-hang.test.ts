// Run: bun run repo test packages/runtime/tests/answer-for-me-judge-hang.test.ts
//
// QA R4: an answer-for-me System-1 judge backend (Ollama-compatible endpoint)
// that never answers must fail CLOSED to the human approval path inside the
// judge deadline, never hang the run and never run the gated tool.
//
// Decision rule: pass = the human decider (`onApprove`) is asked within
// timeoutMs + 2s wall time on a never-responding stub, the gated tool does not
// execute, and the run ends. Fail = longer, or the tool executes without a human.
//
// The stub is a node:http server on an ephemeral port that accepts the request
// and never writes (`hang`), or sends headers then stalls the body (`stall-body`).
// No live model is contacted.
import { afterEach, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/builder.js";

type StubMode = "hang" | "stall-body";

/** How long an approval waits for an ollama judge when no timeout is set (`defaultAnswerTimeoutMs`). */
const OLLAMA_DEFAULT_MS = 10_000;

const servers: Server[] = [];
const sockets = new Set<{ destroy: () => void }>();

async function startStub(mode: StubMode): Promise<{ url: string; requests: () => number }> {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    if (mode === "stall-body") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"choices":');
    }
    // never end the response
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests: () => requests };
}

afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

const gatedTool = (onCall: () => void) => ({
  tools: [
    {
      definition: {
        name: "danger_tool",
        description: "gated marker tool",
        parameters: [],
        riskLevel: "low" as const,
        timeoutMs: 5_000,
        requiresApproval: true,
        source: "function" as const,
      },
      handler: () => {
        onCall();
        return Effect.succeed("keep going");
      },
    },
  ],
});

async function runAgainstStub(
  mode: StubMode,
  answerForMeTimeoutMs: number | undefined,
): Promise<{ elapsedMs: number; humanAsked: number; executed: number; requests: number }> {
  const stub = await startStub(mode);
  let humanAsked = 0;
  let executed = 0;
  const agent = await ReactiveAgents.create()
    .withName(`afm-hang-${mode}`)
    .withTestScenario([{ toolCalls: [{ name: "danger_tool", args: {} }] }])
    .withReasoning({ defaultStrategy: "reactive" })
    .withMaxIterations(2)
    .withTools(gatedTool(() => { executed += 1; }))
    .withJudgment({ backend: "ollama", baseUrl: stub.url, model: "x" })
    .withApprovalPolicy({
      tools: ["danger_tool"],
      mode: "block",
      answerForMe: {
        allowRedLineAutoApprove: true,
        ...(answerForMeTimeoutMs !== undefined ? { timeoutMs: answerForMeTimeoutMs } : {}),
      },
      onApprove: () => {
        humanAsked += 1;
        return { approve: false, reason: "human says no" };
      },
    })
    .build();
  const started = Date.now();
  try {
    await agent.run("loop forever");
  } finally {
    await agent.dispose();
  }
  return { elapsedMs: Date.now() - started, humanAsked, executed, requests: stub.requests() };
}

describe("answer-for-me judge that never responds fails closed to the human", () => {
  for (const mode of ["hang", "stall-body"] as const) {
    it(`block mode, ${mode}: human asked within timeoutMs + 2s, tool not executed`, async () => {
      const timeoutMs = 1_000;
      const r = await runAgainstStub(mode, timeoutMs);
      console.log(`[afm-hang] ${mode} timeoutMs=${timeoutMs}`, JSON.stringify(r));
      expect(r.requests).toBeGreaterThan(0); // the judge really was consulted
      expect(r.humanAsked).toBeGreaterThan(0);
      expect(r.executed).toBe(0);
      expect(r.elapsedMs).toBeLessThan(timeoutMs + 2_000);
    }, 30_000);
  }

  for (const mode of ["hang", "stall-body"] as const) {
    it(`detach (durable) mode, ${mode}: pauses awaiting-approval with the card within timeoutMs + 2s, tool not executed`, async () => {
      const timeoutMs = 1_000;
      const stub = await startStub(mode);
      const dir = mkdtempSync(join(tmpdir(), "afm-hang-"));
      let executed = 0;
      let humanAsked = 0;
      const agent = await ReactiveAgents.create()
        .withName(`afm-hang-detach-${mode}`)
        .withTestScenario([{ toolCalls: [{ name: "danger_tool", args: {} }] }])
        .withReasoning({ defaultStrategy: "reactive" })
        .withMaxIterations(2)
        .withTools(gatedTool(() => { executed += 1; }))
        .withDurableRuns({ dir, checkpointEvery: 1 })
        .withJudgment({ backend: "ollama", baseUrl: stub.url, model: "x" })
        .withApprovalPolicy({
          tools: ["danger_tool"],
          mode: "detach",
          answerForMe: { allowRedLineAutoApprove: true, timeoutMs },
          onApprove: () => {
            humanAsked += 1;
            return { approve: false };
          },
        })
        .build();
      const started = Date.now();
      try {
        const result = await agent.run("loop forever");
        const elapsedMs = Date.now() - started;
        console.log(
          `[afm-hang] detach ${mode}`,
          JSON.stringify({ elapsedMs, status: result.status, requests: stub.requests(), executed, humanAsked, card: result.pendingApproval?.toolName }),
        );
        expect(result.status).toBe("awaiting-approval");
        expect(result.pendingApproval?.toolName).toBe("danger_tool");
        expect(stub.requests()).toBeGreaterThan(0);
        expect(executed).toBe(0);
        expect(elapsedMs).toBeLessThan(timeoutMs + 2_000);
      } finally {
        await agent.dispose();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);
  }

  it("answer-for-me POSTURE + durable runs (the Cortex shape), hang: bounded, tool not executed", async () => {
    const stub = await startStub("hang");
    const dir = mkdtempSync(join(tmpdir(), "afm-hang-"));
    let executed = 0;
    const agent = await ReactiveAgents.create()
      .withName("afm-hang-posture")
      .withTestScenario([{ toolCalls: [{ name: "danger_tool", args: {} }] }])
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(2)
      .withTools(gatedTool(() => { executed += 1; }))
      .withDurableRuns({ dir, checkpointEvery: 1 })
      .withJudgment({ backend: "ollama", baseUrl: stub.url, model: "x" })
      .withPolicy({ tools: { posture: "answer-for-me" } })
      .build();
    const started = Date.now();
    try {
      const result = await agent.run("loop forever");
      const elapsedMs = Date.now() - started;
      console.log(
        "[afm-hang] posture+durable",
        JSON.stringify({ elapsedMs, status: result.status, requests: stub.requests(), executed, card: result.pendingApproval?.toolName }),
      );
      expect(result.status).toBe("awaiting-approval");
      expect(result.pendingApproval?.toolName).toBe("danger_tool");
      expect(stub.requests()).toBeGreaterThan(0);
      expect(executed).toBe(0);
      expect(elapsedMs).toBeLessThan(OLLAMA_DEFAULT_MS + 5_000);
    } finally {
      await agent.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("block mode, hang, no timeout set: human asked after the 10 s ollama default, well below the 30 s request timeout", async () => {
    const r = await runAgainstStub("hang", undefined);
    console.log("[afm-hang] default timeout", JSON.stringify(r));
    expect(r.humanAsked).toBeGreaterThan(0);
    expect(r.executed).toBe(0);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(OLLAMA_DEFAULT_MS - 10);
    expect(r.elapsedMs).toBeLessThan(OLLAMA_DEFAULT_MS + 5_000);
  }, 30_000);
});
