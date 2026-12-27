import { describe, it, expect } from "bun:test";
import type { ReactiveAgent } from "@reactive-agents/runtime";
import { durableApprovals, type PendingApprovalEntry } from "../services/durable-approvals.js";
import { addResourceChangeListener } from "../services/resource-events.js";

const fakeAgent = (log: string[], name: string) => ({ dispose: async () => void log.push(name) }) as unknown as ReactiveAgent;

describe("durableApprovals.supersedeForAgent", () => {
  it("drops + disposes earlier paused runs of the same agent only", async () => {
    const log: string[] = [];
    const entry = (agentId: string, durableRunId: string) => ({ agentId, durableRunId, agent: fakeAgent(log, durableRunId), startedAt: 0 });
    // The registry is process-wide: another test file (or a chat turn) may hold a paused run in it,
    // so this test asserts on its own ids only. `held` stands for such a run, under the same agent.
    const held: PendingApprovalEntry = {
      agentId: "a1",
      durableRunId: "held",
      startedAt: 0,
      owner: { kind: "chat", sessionId: "s", gate: { gateId: "g", toolName: "t", args: null }, decide: async () => ({ ok: true }) },
    };
    const own = ["held", "r1", "r2", "r3", "r4"];
    const listed = () => durableApprovals.list().map((e) => e.durableRunId);
    try {
      durableApprovals.register(held);
      durableApprovals.register(entry("a1", "r1"));
      durableApprovals.register(entry("a1", "r2"));
      durableApprovals.register(entry("a2", "r3"));
      durableApprovals.register(entry("a1", "r4"));

      expect(await durableApprovals.supersedeForAgent("a1", "r4")).toEqual(["r1", "r2"]);
      expect(listed().filter((id) => own.includes(id)).sort()).toEqual(["held", "r3", "r4"]);
      expect(log.sort()).toEqual(["r1", "r2"]);
    } finally {
      for (const id of own) await durableApprovals.finalize(id);
    }
  });
});

describe("durableApprovals.decide waits for the resumed run's final cost", () => {
  for (const decision of ["approved", "denied"] as const) {
    it(`${decision}: the agent is disposed only after result.totalCost() settles (RunCostFinalized forwarded)`, async () => {
      const log: string[] = [];
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      const result = {
        status: "completed",
        totalCost: () => gate.then(() => (log.push("cost-final"), { usd: 1, complete: true })),
      };
      const agent = {
        approveRun: async () => result,
        denyRun: async () => result,
        dispose: async () => void log.push("dispose"),
      } as unknown as ReactiveAgent;
      durableApprovals.register({ agentId: "a", durableRunId: `rc-${decision}`, agent, startedAt: 0 });
      expect(await durableApprovals.decide(`rc-${decision}`, decision)).toEqual({ ok: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(log).toEqual([]);
      release();
      await new Promise((r) => setTimeout(r, 20));
      expect(log).toEqual(["cost-final", "dispose"]);
    });
  }
});

describe("durableApprovals.decide detaches desk resume & resolves Cortex runId", () => {
  for (const decision of ["approved", "denied"] as const) {
    it(`${decision}: returns promptly without awaiting the full resumed LLM run and drops pending gate immediately`, async () => {
      let releaseResume: () => void = () => undefined;
      const resumeGate = new Promise<void>((r) => (releaseResume = r));
      const log: string[] = [];
      const agent = {
        approveRun: async () => {
          await resumeGate;
          log.push("resumed-approved");
          return { status: "completed" };
        },
        denyRun: async () => {
          await resumeGate;
          log.push("resumed-denied");
          return { status: "completed" };
        },
        dispose: async () => void log.push("dispose"),
      } as unknown as ReactiveAgent;
      const durableId = `detach-${decision}-durable`;
      const cortexId = `detach-${decision}-cortex`;
      durableApprovals.register({ agentId: "a-detach", durableRunId: durableId, cortexRunId: cortexId, agent, startedAt: 0 });
      // Must return before resumeGate resolves!
      const out = await Promise.race([
        durableApprovals.decide(cortexId, decision),
        new Promise<"timed-out">((r) => setTimeout(() => r("timed-out"), 150)),
      ]);
      expect(out).toEqual({ ok: true });
      // Pending gate is dropped immediately so duplicate clicks / listPending don't see it.
      expect(durableApprovals.get(durableId)).toBeUndefined();
      // Background resume has not finished yet.
      expect(log).toEqual([]);
      releaseResume();
      await new Promise((r) => setTimeout(r, 30));
      expect(log).toEqual([`resumed-${decision}`, "dispose"]);
    });
  }

  it("unknown runId returns not-found", async () => {
    const out = await durableApprovals.decide("no-such-run-id-xyz", "denied");
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("not-found");
  });
});

describe("durableApprovals live/subagent approval resource events (P1-4)", () => {
  it("emits cortex.resource.changed (resource: approvals) when live child approvals appear and resolve", async () => {
    const events: Array<{ resource: string; action: string | undefined; id: string | undefined }> = [];
    const off = addResourceChangeListener((resource, action, id) => {
      events.push({ resource, action, id });
    });
    const unwatch = durableApprovals.watchLive({
      agentId: "chat-agent-1",
      chatSessionId: "sess-1",
      agent: {
        listPendingApprovals: async () => [
          {
            runId: "root-run-1",
            gateId: "child-gate-1",
            toolName: "shell-execute",
            args: { command: "ls" },
            task: "check files",
            updatedAt: Date.now(),
            subAgent: "researcher",
          },
        ],
        approveRun: async () => ({ status: "completed" }) as never,
        denyRun: async () => ({ status: "completed" }) as never,
      },
    });
    try {
      durableApprovals.notifyLiveApproval("root-run-1", "requested");
      const res = await durableApprovals.decideLive("root-run-1", "approved", undefined, "child-gate-1");
      expect(res).toEqual({ ok: true });
      expect(
        events.some((e) => e.resource === "approvals" && e.action === "requested" && e.id === "root-run-1"),
      ).toBe(true);
      expect(
        events.some((e) => e.resource === "approvals" && e.action === "approved" && e.id === "root-run-1"),
      ).toBe(true);
    } finally {
      unwatch();
      off();
    }
  });
});
