// A chat turn waiting LIVE on an approval (no durable store) whose answer-for-me judge never
// answers must still reach a human approval card within the CONFIGURED judge deadline
// (`approvalPolicy.answerForMe.timeoutMs`), not the framework's 10s Ollama default. The judge backend is
// a local stub that accepts the request and never writes (no Ollama involved).
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatStreamEvent as AgentStreamEvent } from "../services/chat-detached-turn.js";
import { applySchema } from "../db/schema.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { durableApprovals } from "../services/durable-approvals.js";

let root: string;
let svc: ChatSessionService;
const servers: Server[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-live-judge-"));
  const db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
});
afterAll(async () => {
  await svc.disposeAll();
  for (const s of servers) s.close();
  rmSync(root, { recursive: true, force: true });
});

const startHangingJudge = (): Promise<{
  readonly url: string;
  readonly requests: () => number;
  readonly openRequests: () => number;
}> =>
  new Promise((resolve) => {
    let requests = 0;
    let open = 0;
    // A raw TCP stub, not node:http: under Bun the node:http server never emits `close` when the
    // client aborts, but node:net does. A connection counts while its socket is open; a request on
    // the first bytes. It accepts and never answers.
    const sockets = new Set<Socket>();
    const server = createNetServer((sock) => {
      open += 1;
      sockets.add(sock);
      let seen = false;
      sock.on("error", () => {});
      sock.on("close", () => {
        open -= 1;
        sockets.delete(sock);
      });
      sock.on("data", () => {
        if (seen) return;
        seen = true;
        requests += 1;
      });
    });
    const close = server.close.bind(server);
    server.close = ((cb?: (err?: Error) => void) => {
      for (const s of sockets) s.destroy();
      return close(cb);
    }) as typeof server.close;
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, requests: () => requests, openRequests: () => open });
    });
  });

const timeoutMs = 1_000;

/** One gated chat turn against a judge that never answers; the card is denied when it appears. */
async function runGatedTurn(approvalPolicy: Record<string, unknown>): Promise<{
  readonly cardAfterMs: number | undefined;
  readonly target: string;
  readonly judge: Awaited<ReturnType<typeof startHangingJudge>>;
  readonly sessionId: string;
}> {
  const judge = await startHangingJudge();
  const workspace = mkdtempSync(join(root, "ws-"));
  const target = join(workspace, "gated.txt");
  const sessionId = await svc.createSession({
    agentConfig: {
      provider: "test",
      strategy: "reactive",
      maxIterations: 4,
      tools: ["shell-execute"],
      workspace,
      toolPosture: "answer-for-me",
      durableRuns: { enabled: false },
      approvalPolicy,
      judgment: { enabled: true, backend: "ollama", model: "x", baseUrl: judge.url },
      testScenario: [{ toolCall: { name: "shell-execute", args: { command: `touch ${target}` } } }, { text: "done" }],
    },
  });
  const startedAt = Date.now();
  let cardAfterMs: number | undefined;
  const events: AgentStreamEvent[] = [];
  for await (const ev of svc.chatStream(sessionId, "write the file")) {
    events.push(ev);
    if (ev._tag === "ApprovalRequested") {
      cardAfterMs = Date.now() - startedAt;
      expect(existsSync(target)).toBe(false);
      expect(await durableApprovals.decide(ev.runId, "denied", "no")).toEqual({ ok: true });
    }
  }
  return { cardAfterMs, target, judge, sessionId };
}

describe("live detach + answer-for-me judge that never answers (Cortex chat)", () => {
  it("asks the judge, then raises the human card within the configured deadline; the tool does not run", async () => {
    const { cardAfterMs, target, judge, sessionId } = await runGatedTurn({
      mode: "detach",
      tools: ["shell-execute"],
      answerForMe: { timeoutMs },
    });
    expect(judge.requests()).toBeGreaterThan(0);
    expect(cardAfterMs).toBeDefined();
    // The framework's Ollama default is 10s: a card by timeoutMs + 2s proves the configured one applied.
    expect(cardAfterMs!).toBeLessThan(timeoutMs + 2_000);
    expect(existsSync(target)).toBe(false);
    // The judge's abandoned requests must be aborted, not left to the backend's own 30s timeout:
    // an Ollama server keeps loading/generating for them and starves the run's main model call.
    // The run also fires fire-and-forget shadow judgments (comprehension) at this backend; those are
    // bounded by the judgment service's 5s shadow timeout, so allow it before asserting none is left.
    for (let i = 0; i < 140 && judge.openRequests() > 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(judge.openRequests()).toBe(0);
    await svc.deleteSession(sessionId);
  }, 30_000);

  it("honours the deadline of a rule-less policy (answerForMe with no tools or commands)", async () => {
    const { cardAfterMs, judge, sessionId } = await runGatedTurn({ answerForMe: { timeoutMs } });
    expect(judge.requests()).toBeGreaterThan(0);
    expect(cardAfterMs).toBeDefined();
    expect(cardAfterMs!).toBeLessThan(timeoutMs + 2_000);
    await svc.deleteSession(sessionId);
  }, 30_000);
});
