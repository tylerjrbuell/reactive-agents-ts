// Run: bun test apps/cortex/server/tests/chat-deny-dismiss-stop.test.ts --timeout 30000
//
// The desk deny route (`POST /api/runs/:runId/deny`) of a paused chat turn must record the decision and
// answer; it must not wait for the resumed run (QA round 6: HTTP 500 / minutes blocked). Dismiss ends the
// run and every gate it still holds. Deny-and-stop ends the turn with no further model call.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { ChatApprovals, type ApprovableAgent, type ChatApprovalHost } from "../services/chat-approvals.js";
import { durableApprovals } from "../services/durable-approvals.js";
import type { AgentResult } from "@reactive-agents/runtime";

const SESSION = "sess-1";
const RUN = "run-1";
const GATE = { runId: RUN, gateId: "g1", toolName: "file-write", args: { path: "a.txt" } };

interface Calls {
  denied: Array<{ runId: string; reason: string }>;
  stopped: string[];
  exchanges: Array<{ user: string; reply: string }>;
  turnsHeld: number;
}

let db: Database;
let calls: Calls;
let releaseDeny: ((r: AgentResult) => void) | undefined;
let approvals: ChatApprovals;

const resumed = (output: string): AgentResult => ({ output, success: true, status: "completed" }) as unknown as AgentResult;

beforeEach(() => {
  db = new Database(":memory:");
  applySchema(db);
  db.prepare(`INSERT INTO cortex_chat_sessions (session_id, agent_config) VALUES (?, '{}')`).run(SESSION);
  calls = { denied: [], stopped: [], exchanges: [], turnsHeld: 0 };
  releaseDeny = undefined;
  const agent = {
    // The resumed run: stays working until the test lets it end.
    denyRun: (runId: string, reason: string) => {
      calls.denied.push({ runId, reason });
      return new Promise<AgentResult>((resolve) => {
        releaseDeny = resolve;
      });
    },
    approveRun: () => Promise.reject(new Error("unused")),
    respondToInteraction: () => Promise.reject(new Error("unused")),
    resumeRun: () => Promise.reject(new Error("unused")),
    stopRun: (id: string) => {
      calls.stopped.push(id);
      return Promise.resolve(true);
    },
  } as unknown as ApprovableAgent;
  const host: ChatApprovalHost = {
    acquireTurn: () => {
      calls.turnsHeld++;
      let released = false;
      return () => {
        if (!released) calls.turnsHeld--;
        released = true;
      };
    },
    agentFor: async () => agent,
    agentIdFor: () => "agent-1",
    persistExchange: (_s, user, reply) => {
      calls.exchanges.push({ user, reply });
    },
    evict: async () => {},
  };
  approvals = new ChatApprovals(db, host);
  approvals.onPaused(SESSION, "write the file", GATE);
});

afterEach(async () => {
  await durableApprovals.finalize(RUN);
  db.close();
});

describe("desk deny of a paused chat turn does not wait for the resumed run", () => {
  it("answers ok while the resumed run is still working, and the gate leaves the pending list at once", async () => {
    const out = await durableApprovals.decide(RUN, "denied", "not now");
    expect(out).toEqual({ ok: true });
    // The resumed run has not ended: the request did not wait for it.
    expect(calls.denied).toEqual([{ runId: RUN, reason: "not now" }]);
    expect(releaseDeny).toBeDefined();
    expect(durableApprovals.get(RUN)).toBeUndefined();
    expect((await durableApprovals.listPending()).some((r) => r.runId === RUN)).toBe(false);
    expect(calls.exchanges).toEqual([]);

    // When the run ends its reply lands in the thread and the turn guard is released.
    releaseDeny!(resumed("understood"));
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.exchanges).toEqual([{ user: "write the file", reply: "understood" }]);
    expect(calls.turnsHeld).toBe(0);
  });

  it("a second decision while the first is being carried out is refused, not a crash", async () => {
    expect(await durableApprovals.decide(RUN, "denied")).toEqual({ ok: true });
    // The entry left the registry: nothing is waiting, so the answer is not-found (logged no-op upstream).
    expect(await durableApprovals.decide(RUN, "denied")).toMatchObject({ ok: false, code: "not-found" });
    releaseDeny!(resumed("done"));
    await new Promise((r) => setTimeout(r, 20));
  });

  it("when the session is busy the answer says busy (a conflict), never an unexplained failure", async () => {
    const busyHost: ChatApprovalHost = {
      acquireTurn: () => {
        throw new Error("Chat session is busy");
      },
      agentFor: async () => ({}) as ApprovableAgent,
      agentIdFor: () => "agent-1",
      persistExchange: () => {},
      evict: async () => {},
    };
    await durableApprovals.finalize(RUN);
    const busy = new ChatApprovals(db, busyHost);
    busy.onPaused(SESSION, "write the file", GATE);
    expect(await durableApprovals.decide(RUN, "denied")).toMatchObject({ ok: false, code: "busy" });
    // Still paused where it was.
    expect(durableApprovals.get(RUN)).toBeDefined();
  });
});

describe("deny and stop", () => {
  it("ends the turn with no model call: the run stops, the exchange lands, nothing is resumed", async () => {
    const out = await durableApprovals.decide(RUN, "denied", "wrong file", undefined, { stop: true });
    expect(out).toEqual({ ok: true });
    expect(calls.denied).toEqual([]); // denyRun resumes the run; stopping never does
    expect(durableApprovals.get(RUN)).toBeUndefined();
    expect(approvals.hasPending(SESSION)).toBe(false);
    expect(calls.exchanges).toHaveLength(1);
    expect(calls.exchanges[0]!.user).toBe("write the file");
    expect(calls.exchanges[0]!.reply).toContain("file-write");
    expect(calls.exchanges[0]!.reply).toContain("wrong file");
    expect(await durableApprovals.decide(RUN, "denied", undefined, undefined, { stop: true })).toMatchObject({ ok: false, code: "not-found" });
  });
});

describe("dismiss ends the gates the run still holds", () => {
  it("denies and stops a live sub-agent gate of the same chat session, so it leaves pending-approvals", async () => {
    const live: Array<{ runId: string; gateId: string; toolName: string; args: unknown; subAgent: string }> = [
      { runId: "root-run", gateId: "sub-gate", toolName: "file-write", args: {}, subAgent: "worker" },
    ];
    const liveCalls: string[] = [];
    const unwatch = durableApprovals.watchLive({
      agentId: "agent-1",
      chatSessionId: SESSION,
      agent: {
        listPendingApprovals: async () => [...live],
        approveRun: async () => resumed("x"),
        denyRun: async (runId: string, _reason: string, opts?: { gateId?: string }) => {
          liveCalls.push(`deny:${runId}:${opts?.gateId}`);
          live.length = 0;
          return resumed("x");
        },
        stopRun: async (runId: string) => {
          liveCalls.push(`stop:${runId}`);
          return true;
        },
      } as never,
    });
    try {
      expect((await durableApprovals.listPending()).some((r) => r.gateId === "sub-gate")).toBe(true);
      expect(await approvals.dismiss(SESSION, RUN)).toBe(true);
      expect((await durableApprovals.listPending()).some((r) => r.gateId === "sub-gate" || r.runId === RUN)).toBe(false);
      expect(liveCalls).toContain("deny:root-run:sub-gate");
      expect(liveCalls).toContain("stop:root-run");
    } finally {
      unwatch();
    }
  });
});
