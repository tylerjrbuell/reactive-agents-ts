// Run: bun test apps/cortex/server/tests/chat-approval-subagent-gate.test.ts --timeout 30000
//
// QA round 6 P1: the user approves a chat turn's parent `spawn-agent` gate; the resumed run
// (`approveRun`) then blocks while the sub-agent waits on its OWN approval gate (a live wait
// under the root run id, `agent.listPendingApprovals()` with `subAgent`). The decision's live
// turn only followed the event bus, so the chat showed "Running file-write" and no card until
// a reload. The stream must surface the sub-agent gate as an `ApprovalRequested` event, and the
// desk approve route must reach it while the run waits.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import type { AgentResult } from "@reactive-agents/runtime";
import { applySchema } from "../db/schema.js";
import { createChatSession } from "../db/chat-queries.js";
import { ChatApprovals, type ApprovableAgent } from "../services/chat-approvals.js";
import type { ChatStreamEvent } from "../services/chat-detached-turn.js";
import { durableApprovals } from "../services/durable-approvals.js";

const RUN = "root-run";
const subGate = { runId: RUN, gateId: "sub-gate", toolName: "file-write", args: { path: "a.md" }, subAgent: "worker", task: "", updatedAt: 0 };

const done = { output: "all done", success: true, taskId: "t", agentId: "a", metadata: { duration: 1, cost: 0, tokensUsed: 1, stepsCount: 1 } } as AgentResult;

/** An agent whose resumed run blocks on a live sub-agent gate until that gate is answered. */
function blockedAgent() {
  let release: (() => void) | undefined;
  let waiting: typeof subGate[] = [];
  const answers: string[] = [];
  const agent: ApprovableAgent & { listPendingApprovals: () => Promise<readonly typeof subGate[]> } = {
    approveRun: async (runId, opts) => {
      if (opts?.gateId === undefined) {
        // The parent decision: the run resumes, spawns the sub-agent, which asks its own gate.
        waiting = [subGate];
        await new Promise<void>((r) => (release = r));
        return done;
      }
      answers.push(`approve:${runId}:${opts.gateId}`);
      waiting = [];
      release?.();
      return done;
    },
    denyRun: async () => done,
    respondToInteraction: async () => done,
    resumeRun: async () => done,
    listPendingApprovals: async () => waiting,
  };
  return { agent, answers };
}

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
});
afterEach(async () => {
  await durableApprovals.finalize(RUN);
  db.close();
});

describe("a decided chat turn that reaches a sub-agent's gate", () => {
  it("streams the sub-agent's ApprovalRequested while the run waits, and the desk route can answer it", async () => {
    const { agent, answers } = blockedAgent();
    const approvals = new ChatApprovals(db, {
      acquireTurn: () => () => undefined,
      agentFor: async () => agent,
      agentIdFor: () => "chat-agent",
      persistExchange: () => undefined,
      evict: async () => undefined,
    });
    const SESSION = createChatSession(db, { agentConfig: {} });
    approvals.onPaused(SESSION,"make the file", { runId: RUN, gateId: "parent-gate", toolName: "spawn-agent", args: { name: "worker" } });

    const started = await approvals.startResolve(SESSION, RUN, "approved");
    if (!started.ok) throw new Error(started.message);

    const seen: ChatStreamEvent[] = [];
    const reader = (async () => {
      for await (const e of started.events) seen.push(e);
    })();

    // The sub-agent's gate reaches the stream while approveRun is still blocked.
    const deadline = Date.now() + 5_000;
    while (!seen.some((e) => e._tag === "ApprovalRequested") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    const asked = seen.find((e) => e._tag === "ApprovalRequested");
    expect(asked).toMatchObject({ _tag: "ApprovalRequested", runId: RUN, gateId: "sub-gate", toolName: "file-write", subAgent: "worker" });

    // The desk list shows it against the chat, and approving it (by gate) resumes the run.
    const listed = (await durableApprovals.listPending()).filter((r) => r.gateId === "sub-gate");
    expect(listed).toMatchObject([{ chatSessionId: SESSION, subAgent: "worker" }]);
    expect(await durableApprovals.decide(RUN, "approved", undefined, "sub-gate")).toEqual({ ok: true });
    await reader;
    expect(answers).toEqual([`approve:${RUN}:sub-gate`]);
    expect(seen.at(-1)).toMatchObject({ _tag: "StreamCompleted", output: "all done" });
    // Each gate is announced once, however long the wait.
    expect(seen.filter((e) => e._tag === "ApprovalRequested")).toHaveLength(1);
  }, 30_000);
});
