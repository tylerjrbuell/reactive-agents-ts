// A chat run that pauses because the approval judge did not settle a tool call must show what the
// judge said. The run is real (ChatSessionService, durable run, scripted model, `answer-for-me`
// tool posture); only the judge's backend is a local HTTP stub. What is checked is what the run
// view reads: the events Cortex stored for the run, and ui-core's list of its approval judgments.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Layer } from "effect";
import { foldApprovalJudgments, type ApprovalJudgmentRow } from "@reactive-agents/ui-core";
import { applySchema } from "../db/schema.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { CortexEventBridgeLive } from "../services/event-bridge.js";
import { CortexIngestServiceLive } from "../services/ingest-service.js";

let root: string;
let db: Database;
let svc: ChatSessionService;
const servers: Server[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-judge-trail-"));
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db, { ingestLayer: CortexIngestServiceLive(db).pipe(Layer.provide(CortexEventBridgeLive)) });
});
// A paused run sits in a registry the whole test process shares, and disposing the service leaves it
// there. Deleting its chat drops it, also when the test failed before it answered the run.
afterEach(async () => {
  for (const { sessionId } of svc.listSessions()) await svc.deleteSession(sessionId);
});
afterAll(async () => {
  await svc.disposeAll();
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  db.close();
  rmSync(root, { recursive: true, force: true });
});

/** The judge's reply to the approval question: a verdict (after `afterMs`), or `hang` to never answer. */
type JudgeReply = { readonly choice: "approve" | "deny" | "escalate-to-human"; readonly confidence: number; readonly afterMs?: number } | "hang";

/** A judgment endpoint that answers the approval question only; every other judgment gets a 503. */
const startJudge = (reply: JudgeReply): Promise<string> =>
  new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        const { questions } = JSON.parse(body) as { questions: Record<string, unknown> };
        if (questions.verdict === undefined) {
          res.writeHead(503).end();
          return;
        }
        if (reply === "hang") return;
        const verdict = { type: "choice", choice: reply.choice, probabilities: { [reply.choice]: reply.confidence }, confidence: reply.confidence };
        setTimeout(() => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ answers: { verdict } })), reply.afterMs ?? 0);
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });

type StoredEvent = { readonly type: string; readonly payload: Record<string, unknown>; readonly ts: number };

/** What Cortex stored for a run, as the run view loads it. */
const storedEvents = (taskId: string): StoredEvent[] =>
  (db.prepare("SELECT type, payload, ts FROM cortex_events WHERE run_id = ? ORDER BY seq").all(taskId) as { type: string; payload: string; ts: number }[]).map(
    (r) => ({ type: r.type, ts: r.ts, payload: JSON.parse(r.payload) as Record<string, unknown> }),
  );

/** Storing is not awaited by the turn: wait until the run has `count` events of `type`. */
async function untilStored(taskId: string, type: string, count = 1): Promise<StoredEvent[]> {
  for (let i = 0; i < 200; i++) {
    const events = storedEvents(taskId);
    if (events.filter((e) => e.type === type).length >= count) return events;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`run ${taskId} never stored ${count} ${type}`);
}

const judgedEntries = (events: readonly StoredEvent[], restored: boolean): Record<string, unknown>[] =>
  events
    .filter((e) => e.type === "LedgerEntryAppended" && (e.payload.restored === true) === restored)
    .flatMap((e) => e.payload.entries as Record<string, unknown>[])
    .filter((e) => e.kind === "approval-judged");

interface JudgedTurn {
  readonly sessionId: string;
  readonly taskId: string;
  /** Set when the run paused for a person. */
  readonly approvalRunId?: string;
}

/** A chat turn whose one shell command goes to the approval judge; `judgment` and `approvalPolicy` as a user would set them. */
async function judgedTurn(
  reply: JudgeReply,
  judgment: { readonly backend?: "ollama" | "jev"; readonly timeoutMs?: number } = {},
  approvalPolicy?: Record<string, unknown>,
): Promise<JudgedTurn> {
  const baseUrl = await startJudge(reply);
  const dir = mkdtempSync(join(root, "chat-"));
  const sessionId = await svc.createSession({
    agentConfig: {
      provider: "test",
      strategy: "reactive",
      maxIterations: 6,
      tools: ["shell-execute"],
      workspace: dir,
      toolPosture: "answer-for-me",
      ...(approvalPolicy ? { approvalPolicy } : {}),
      durableRuns: { enabled: true, dir: join(dir, "durable") },
      judgment: { enabled: true, backend: "ollama", model: "stub-judge", ...judgment, baseUrl },
      testScenario: [{ toolCall: { name: "shell-execute", args: { command: `python3 -c "open('probe.txt', 'w').write('ok')"` } } }, { text: "done" }],
    },
  });
  let approvalRunId: string | undefined;
  for await (const ev of svc.chatStream(sessionId, "run the script")) if (ev._tag === "StreamCompleted") approvalRunId = ev.pendingApproval?.runId;
  const started = db.prepare("SELECT run_id FROM cortex_events WHERE type = 'AgentStarted' AND session_id = ?").all(sessionId) as { run_id: string }[];
  expect(started).toHaveLength(1);
  const taskId = started[0]!.run_id;
  await untilStored(taskId, approvalRunId === undefined ? "AgentCompleted" : "RunPaused");
  return { sessionId, taskId, ...(approvalRunId !== undefined ? { approvalRunId } : {}) };
}

interface JudgeCase {
  readonly name: string;
  readonly reply: JudgeReply;
  readonly deadlineMs: number;
  readonly then: "approved" | "denied";
  /** The judge's confidence as stored; absent when it gave no answer. */
  readonly confidence?: number;
  readonly rationale: string;
}

const cases: readonly JudgeCase[] = [
  { name: "the judge leaves it to a person", reply: { choice: "escalate-to-human", confidence: 0.95 }, deadlineMs: 10_000, then: "approved", confidence: 0.95, rationale: "escalated" },
  { name: "the judge would approve but is not sure enough", reply: { choice: "approve", confidence: 0.3 }, deadlineMs: 10_000, then: "denied", confidence: 0.3, rationale: "confidence" },
  { name: "the judge does not answer before its deadline", reply: "hang", deadlineMs: 300, then: "approved", rationale: "timed out after 300ms" },
];

describe("a chat run paused by the approval judge keeps what the judge said", () => {
  for (const c of cases) {
    it(`${c.name}: one ledger entry and one event on the run, still one after the user ${c.then === "approved" ? "approves" : "denies"}`, async () => {
      const { sessionId, approvalRunId, taskId } = await judgedTurn(c.reply, {}, { mode: "detach", answerForMe: { timeoutMs: c.deadlineMs } });
      if (approvalRunId === undefined) throw new Error("the run did not pause for an approval");

      const expectSaid = (said: Readonly<Record<string, unknown>>): void => {
        expect([said.toolName, said.tier, said.model, said.decision, said.confidence]).toEqual([
          "shell-execute",
          "system1",
          "stub-judge",
          "escalate-to-human",
          c.confidence,
        ]);
        expect(said.rationale).toContain(c.rationale);
        expect(said.latencyMs).toBeNumber();
      };
      const check = (events: readonly StoredEvent[]): readonly ApprovalJudgmentRow[] => {
        const entries = judgedEntries(events, false);
        expect(entries).toHaveLength(1);
        expectSaid(entries[0]!);

        const judged = events.filter((e) => e.type === "ApprovalJudged");
        expect(judged).toHaveLength(1);
        expect(judged[0]!.payload.taskId).toBe(taskId);
        expectSaid(judged[0]!.payload);

        const rows = foldApprovalJudgments(events);
        expect(rows).toHaveLength(1);
        expectSaid({ ...rows[0]! });
        return rows;
      };
      const paused = check(storedEvents(taskId));

      const resolved = await svc.approvals.startResolve(sessionId, approvalRunId, c.then);
      if (!resolved.ok) throw new Error(resolved.message);
      for await (const _ of resolved.events) void _;
      const after = await untilStored(taskId, "AgentCompleted");

      // The resumed run got its ledger back with the judgment in it, and that is not a second judgment.
      expect(judgedEntries(after, true)).toHaveLength(1);
      expect(check(after)).toEqual(paused);
    }, 30_000);
  }
});

// The judge approves, but only after 4 s: about what a shared local GPU takes. Whether the command
// runs or a person is asked therefore depends on the approval deadline alone; nothing is timed here.
describe("how long a chat run waits for a judge that needs 4 s", () => {
  const slow: JudgeReply = { choice: "approve", confidence: 0.95, afterMs: 4_000 };
  const shellResults = (events: readonly StoredEvent[]): unknown[] =>
    events.filter((e) => e.type === "ToolCallCompleted" && e.payload.toolName === "shell-execute").map((e) => e.payload.success);

  /** The judge settled the call: the command ran, no person was asked. */
  const expectRan = ({ taskId, approvalRunId }: JudgedTurn): void => {
    expect(approvalRunId).toBeUndefined();
    const events = storedEvents(taskId);
    expect(foldApprovalJudgments(events).map((r) => r.decision)).toEqual(["approve"]);
    expect(shellResults(events)).toEqual([true]);
  };

  it("Ollama's default deadline is enough: the command runs and no person is asked", async () => {
    expectRan(await judgedTurn(slow));
  }, 30_000);

  it("a judgment timeout of 1000 ms is too short: a person is asked, and the run says the judge ran out of time", async () => {
    const { taskId, approvalRunId } = await judgedTurn(slow, { timeoutMs: 1_000 });
    expect(approvalRunId).toBeDefined();
    const events = storedEvents(taskId);
    const [row, ...more] = foldApprovalJudgments(events);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ toolName: "shell-execute", decision: "escalate-to-human" });
    // The request limit and the approval deadline are both 1000 ms, so either may end the wait.
    expect(row?.rationale).toMatch(/timed out after 1000ms|JudgmentTimeout/);
    expect(row?.confidence).toBeUndefined();
    expect(shellResults(events)).toEqual([]);
  }, 30_000);

  it("a judgment timeout above the backend's 3 s default gives the judge the time it needs", async () => {
    const key = process.env.TYPESAFE_API_KEY;
    process.env.TYPESAFE_API_KEY = "test-key"; // jev needs a key; the requests go to the local stub
    try {
      expectRan(await judgedTurn(slow, { backend: "jev", timeoutMs: 8_000 }));
    } finally {
      if (key === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = key;
    }
  }, 30_000);
});
