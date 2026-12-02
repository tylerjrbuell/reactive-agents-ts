// Run: bun test apps/cortex/server/tests/chat-awaiting-close.test.ts --timeout 30000
//
// A chat run held at a human gate is stored `awaiting-approval` / `awaiting-interaction`. Deciding it
// (approve, deny, answer) or dismissing it must not leave it awaiting until the next boot
// (`closeOrphanedChatRuns`): a dismissed run ends `stopped`, a decided run that settles ends
// `completed` / `failed` even when its terminal event never reached ingest.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { upsertRun } from "../db/queries.js";
import { closeAwaitingRun, closePhantomChatRun } from "../db/held-run-close.js";
import { ChatSessionService } from "../services/chat-session-service.js";

let root: string;
let db: Database;
let svc: ChatSessionService;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-awaiting-close-"));
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
});
afterAll(async () => {
  await svc.disposeAll();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const statusOf = (runId: string) => db.prepare("SELECT status, completed_at FROM cortex_runs WHERE run_id = ?").get(runId) as { status: string; completed_at: number | null };

/** Mark the run as ingest would after `RunPaused`. */
const hold = (runId: string, status: "awaiting-approval" | "awaiting-interaction") => {
  upsertRun(db, "chat-agent", runId);
  db.prepare("UPDATE cortex_runs SET status = ? WHERE run_id = ?").run(status, runId);
};

/**
 * Mark the run as real ingest does: the row is keyed by the ingest `taskId` (a ULID), NOT by the
 * durable run id the pending approval carries, and the chat-root events carry the chat `sessionId`.
 */
const holdAsIngest = (sessionId: string, taskId: string, status: "awaiting-approval" | "awaiting-interaction") => {
  upsertRun(db, "chat-agent", taskId);
  db.prepare("UPDATE cortex_runs SET status = ? WHERE run_id = ?").run(status, taskId);
  db.prepare("INSERT INTO cortex_events (agent_id, run_id, session_id, seq, ts, type, payload) VALUES ('chat-agent', ?, ?, 0, ?, 'RunPaused', '{}')").run(taskId, sessionId, Date.now());
};

async function gatedSession(tag: string, after: readonly Record<string, unknown>[] = [{ text: "wrote it" }]): Promise<string> {
  const workspace = mkdtempSync(join(root, `ws-${tag}-`));
  return svc.createSession({
    agentConfig: {
      provider: "test",
      strategy: "reactive",
      maxIterations: 4,
      tools: ["file-write"],
      workspace,
      durableRuns: { enabled: true, dir: join(root, `durable-${tag}`), approvalTools: ["file-write"] },
      testScenario: [{ toolCall: { name: "file-write", args: { path: join(workspace, "g.txt"), content: "hi" } } }, ...after],
    },
  });
}

async function pauseTurn(id: string): Promise<string> {
  let runId: string | undefined;
  for await (const ev of svc.chatStream(id, "write the file")) if (ev._tag === "StreamCompleted") runId = ev.pendingApproval?.runId;
  expect(runId).toBeDefined();
  return runId!;
}

const ASK = [
  { toolCall: { name: "request_user_input", args: { kind: "confirmation", prompt: "Which file instead?", schema: {} } } },
  { text: "ok, stopping" },
];

describe("closeAwaitingRun", () => {
  it("ends only a run held at a gate", () => {
    hold("gate-1", "awaiting-approval");
    upsertRun(db, "a", "done-1");
    db.prepare("UPDATE cortex_runs SET status = 'completed' WHERE run_id = 'done-1'").run();
    expect(closeAwaitingRun(db, "gate-1", "stopped", 5)).toBe(1);
    expect(statusOf("gate-1")).toEqual({ status: "stopped", completed_at: 5 });
    expect(closeAwaitingRun(db, "done-1", "stopped", 5)).toBe(0);
    expect(statusOf("done-1").status).toBe("completed");
  });
});

describe("boot sweep of the phantom direct-turn run", () => {
  it("ends an open run named 'chat' (kept, never deleted) and leaves ended ones alone", () => {
    upsertRun(db, "chat-agent", "chat");
    expect(closePhantomChatRun(db, 99)).toBe(1);
    expect(statusOf("chat").status).toBe("stopped");
    expect(closePhantomChatRun(db, 100)).toBe(0);
  });
});

describe("a chat run held at a gate ends when the user acts on it", () => {
  it("approve: the run settles completed, not awaiting", async () => {
    const id = await gatedSession("approve");
    const runId = await pauseTurn(id);
    hold(runId, "awaiting-approval");
    expect((await svc.approvals.resolve(id, runId, "approved")).ok).toBe(true);
    expect(statusOf(runId).status).toBe("completed");
    expect(statusOf(runId).completed_at).not.toBeNull();
  }, 30_000);

  it("deny: the run settles, not awaiting", async () => {
    const id = await gatedSession("deny");
    const runId = await pauseTurn(id);
    hold(runId, "awaiting-approval");
    expect((await svc.approvals.resolve(id, runId, "denied", "no")).ok).toBe(true);
    expect(statusOf(runId).status).toMatch(/^(completed|failed)$/);
  }, 30_000);

  it("answer: a question held by the resumed run is answered and the run settles", async () => {
    const id = await gatedSession("answer", ASK);
    const runId = await pauseTurn(id);
    hold(runId, "awaiting-approval");
    expect(await svc.approvals.resolve(id, runId, "denied", "not that")).toMatchObject({ ok: true, status: "awaiting-interaction" });
    // Still held (ingest would now store awaiting-interaction): not closed by the re-pause.
    hold(runId, "awaiting-interaction");
    expect(await svc.approvals.respond(id, runId, false)).toMatchObject({ ok: true, status: "completed" });
    expect(statusOf(runId).status).toMatch(/^(completed|failed)$/);
  }, 30_000);

  it("dismiss an approval: the run ends stopped at once", async () => {
    const id = await gatedSession("dismiss-a");
    const runId = await pauseTurn(id);
    hold(runId, "awaiting-approval");
    expect(await svc.approvals.dismiss(id, runId)).toBe(true);
    expect(statusOf(runId).status).toBe("stopped");
    expect(statusOf(runId).completed_at).not.toBeNull();
  }, 30_000);

  it("dismiss a question: the run ends stopped at once", async () => {
    const id = await gatedSession("dismiss-q", ASK);
    const runId = await pauseTurn(id);
    expect((await svc.approvals.resolve(id, runId, "denied", "no")).ok).toBe(true);
    hold(runId, "awaiting-interaction");
    expect(await svc.approvals.dismiss(id, runId)).toBe(true);
    expect(statusOf(runId).status).toBe("stopped");
  }, 30_000);

  it("dismiss closes the run row keyed by the ingest taskId, which differs from the durable run id", async () => {
    const id = await gatedSession("dismiss-ids");
    const runId = await pauseTurn(id);
    const taskId = "01TASKULIDNOTTHEDURABLEID0";
    expect(taskId).not.toBe(runId);
    holdAsIngest(id, taskId, "awaiting-approval");
    expect(await svc.approvals.dismiss(id, runId)).toBe(true);
    expect(statusOf(taskId).status).toBe("stopped");
    expect(statusOf(taskId).completed_at).not.toBeNull();
  }, 30_000);

  it("approve settles the run row keyed by the ingest taskId (terminal event never reached ingest)", async () => {
    const id = await gatedSession("approve-ids");
    const runId = await pauseTurn(id);
    const taskId = "01TASKULIDAPPROVEDIFFERENT0";
    holdAsIngest(id, taskId, "awaiting-approval");
    expect((await svc.approvals.resolve(id, runId, "approved")).ok).toBe(true);
    expect(statusOf(taskId).status).toBe("completed");
  }, 30_000);

  it("dismissing one of two paused turns closes only the run it held", async () => {
    const id = await gatedSession("dismiss-two");
    const runId = await pauseTurn(id);
    holdAsIngest(id, "01OTHERPAUSEDRUNOLDER0000", "awaiting-approval");
    db.prepare("UPDATE cortex_events SET ts = ts - 60000 WHERE run_id = '01OTHERPAUSEDRUNOLDER0000'").run();
    holdAsIngest(id, "01THISPAUSEDRUNNEWER00000", "awaiting-approval");
    expect(await svc.approvals.dismiss(id, runId)).toBe(true);
    expect(statusOf("01THISPAUSEDRUNNEWER00000").status).toBe("stopped");
    expect(statusOf("01OTHERPAUSEDRUNOLDER0000").status).toBe("awaiting-approval");
  }, 30_000);

  it("a run that already ended is not overwritten by a dismissal", async () => {
    const id = await gatedSession("dismiss-done");
    const runId = await pauseTurn(id);
    upsertRun(db, "chat-agent", runId);
    db.prepare("UPDATE cortex_runs SET status = 'completed' WHERE run_id = ?").run(runId);
    await svc.approvals.dismiss(id, runId);
    expect(statusOf(runId).status).toBe("completed");
  }, 30_000);
});
