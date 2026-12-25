import { describe, it, expect } from "bun:test";
import type { ReactiveAgent } from "@reactive-agents/runtime";
import { durableApprovals, type PendingApprovalEntry } from "../services/durable-approvals.js";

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
      const decided = durableApprovals.decide(`rc-${decision}`, decision);
      await new Promise((r) => setTimeout(r, 20));
      expect(log).toEqual([]);
      release();
      expect(await decided).toEqual({ ok: true });
      expect(log).toEqual(["cost-final", "dispose"]);
    });
  }
});
