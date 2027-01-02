import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  floatingRunningSummary,
  mergeLiveTurnApprovals,
  steerDrilledAgent,
  steerAutonomousRun,
} from "./floating-running-pill.js";
import { isLiveNode, runningCount } from "./beacon-board.js";
import { runStatusAfter } from "./run-live-status.js";
import type { BotAutonomousRunCard } from "./bot-home-chat.js";
import type { BotWorkerRecord } from "./bot-workers.js";
import type { FleetDelegationBatch } from "./fleet-team.js";
import type { BackgroundProcessWire } from "./stores/process-watcher.js";
import type { ChatSubAgent } from "./sub-agent-view.js";

function makeRun(runId: string, status: string): BotAutonomousRunCard {
  return {
    runId,
    agentId: "bot-1",
    status,
    ending: null,
    startedAt: 1000,
    completedAt: status === "running" || status === "live" ? null : 2000,
    durationMs: status === "running" || status === "live" ? null : 1000,
    tokensUsed: 100,
    costUsd: 0.001,
    costComplete: true,
    provider: "anthropic",
    model: "claude-sonnet-4",
    triggerLabel: "Schedule",
    triggerKind: "schedule",
    summary: "Working",
  };
}

function makeBatch(batchId: string, legStatuses: readonly string[]): FleetDelegationBatch {
  return {
    batchId,
    orchestratorAgentId: "bot-1",
    orchestratorRunId: "orch-run-1",
    pattern: "parallel",
    status: legStatuses.some((s) => s === "running" || s === "live") ? "running" : "completed",
    createdAt: 1000,
    completedAt: null,
    totalTokens: 100,
    totalCostUsd: 0.001,
    legs: legStatuses.map((status, idx) => ({
      legId: `${batchId}-leg-${idx}`,
      peerAgentId: `peer-${idx}`,
      peerName: `Peer ${idx}`,
      role: "worker",
      status: status as "running" | "completed" | "failed" | "pending",
      runId: `leg-run-${idx}`,
      prompt: "Check status",
      summary: null,
      tokensUsed: 50,
      costUsd: 0.0005,
      startedAt: 1000,
      completedAt: status === "running" ? null : 2000,
      durationMs: status === "running" ? null : 1000,
      depth: 1,
    })),
  } as unknown as FleetDelegationBatch;
}

describe("floating-running-pill", () => {
  test("is hidden when no autonomous runs or delegation legs are active", () => {
    const out = floatingRunningSummary({
      autonomousRuns: [makeRun("r1", "completed")],
      delegationBatches: [makeBatch("b1", ["completed"])],
    });
    expect(out.visible).toBe(false);
    expect(out.count).toBe(0);
  });

  test("counts active autonomous runs and selects the first active run as target", () => {
    const active = makeRun("r-live", "running");
    const out = floatingRunningSummary({
      autonomousRuns: [makeRun("r1", "completed"), active],
      delegationBatches: [],
    });
    expect(out.visible).toBe(true);
    expect(out.count).toBe(1);
    expect(out.label).toBe("1 running");
    expect(out.target).toEqual({ kind: "run", run: active });
  });

  test("counts active delegation legs alongside active autonomous runs", () => {
    const batch = makeBatch("b-live", ["running", "running", "completed"]);
    const out = floatingRunningSummary({
      autonomousRuns: [makeRun("r-live", "live")],
      delegationBatches: [batch],
    });
    expect(out.visible).toBe(true);
    expect(out.count).toBe(3);
    expect(out.label).toBe("3 running");
  });

  test("falls back to delegation target when only delegation legs are running", () => {
    const batch = makeBatch("b-live", ["completed", "running"]);
    const out = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [batch],
    });
    expect(out.visible).toBe(true);
    expect(out.count).toBe(1);
    expect(out.target?.kind).toBe("delegation");
  });

  test("combines Agents and Background processes into two sections with total running count", () => {
    const subAgent: ChatSubAgent = {
      key: "sa-1",
      name: "Market researcher",
      depth: 1,
      status: "running",
      startedAt: 1_000,
      turn: {
        id: 1,
        role: "assistant",
        content: "",
        tokensUsed: 0,
        ts: 1_000,
        toolCalls: [{ id: "tc-1", name: "web-search", status: "running", iteration: 1 }],
      } as unknown as ChatSubAgent["turn"],
    };
    const procs: BackgroundProcessWire[] = [
      {
        id: "proc-live",
        label: "Vite dev server",
        command: "bun run dev",
        isDaemon: true,
        status: "running",
        startedAt: 1_000,
        durationMs: 5_000,
        lastLine: "ready",
        tail: "ready",
        truncated: false,
        canStop: true,
      },
      {
        id: "proc-done",
        label: "Test suite",
        command: "bun test",
        isDaemon: false,
        status: "completed",
        exitCode: 0,
        startedAt: 500,
        endedAt: 1_500,
        durationMs: 1_000,
        lastLine: "42 pass",
        tail: "42 pass",
        truncated: false,
        canStop: false,
      },
    ];

    const out = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      subAgents: [subAgent],
      processes: procs,
      now: 11_000,
    });

    expect(out.visible).toBe(true);
    expect(out.runningAgentCount).toBe(1);
    expect(out.runningProcessCount).toBe(1);
    expect(out.runningCount).toBe(2);
    expect(out.label).toBe("2 running");
    expect(out.hasBothSections).toBe(true);
    expect(out.agentRows).toHaveLength(1);
    expect(out.agentRows[0]?.kind).toBe("subagent");
    expect(out.processRows).toHaveLength(2);
    expect(out.processRows[0]?.id).toBe("proc-live");
    expect(out.processRows[0]?.canStop).toBe(true);
    expect(out.processRows[1]?.exitCode).toBe(0);
    expect(out.processRows[1]?.canStop).toBe(false);
  });

  test("renders unified popover with Agents, hairline divider, Background processes, log viewer, and Stop", () => {
    const pillSrc = readFileSync(
      resolve(import.meta.dir, "components/chat/FloatingRunningPill.svelte"),
      "utf8",
    );
    const procRowSrc = readFileSync(
      resolve(import.meta.dir, "components/chat/FloatingProcessRow.svelte"),
      "utf8",
    );
    const overlaysSrc = readFileSync(
      resolve(import.meta.dir, "components/chat/ChatComposerOverlays.svelte"),
      "utf8",
    );
    const homeChatSrc = readFileSync(
      resolve(import.meta.dir, "components/autonomics/BotHomeChatTab.svelte"),
      "utf8",
    );

    expect(pillSrc).toContain('data-testid="floating-popover-agents-section"');
    expect(pillSrc).toContain('data-testid="floating-popover-divider"');
    expect(pillSrc).toContain('data-testid="floating-popover-processes-section"');
    expect(pillSrc).toMatch(/class="pop-row"\s+data-testid="floating-process-row"/);
    expect(pillSrc).toContain("FloatingProcessRow");
    expect(procRowSrc).toContain('class="proc-row" data-testid="floating-process-row"');
    expect(procRowSrc).toContain('data-testid="process-log-viewer-');
    expect(procRowSrc).toContain('data-testid="process-stop-btn-');
    expect(procRowSrc).toContain("fetchProcessOutput");
    expect(procRowSrc).toContain("stopBackgroundProcess");
    expect(overlaysSrc).toContain("<FloatingRunningPill");
    expect(homeChatSrc).toContain("<ChatPanel");
    // P1-3: never post to the nonexistent /steer route
    expect(pillSrc).not.toContain(")/steer");
  });

  test("P1-3: steerDrilledAgent POSTs { text, runId } to /chat/steer and reports 2xx vs non-2xx truthfully", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ accepted: true, id: "s1" }), { status: 200 });
    }) as unknown as typeof fetch;

    const okRes = await steerDrilledAgent({
      sessionId: "sess-42",
      message: "focus on pricing",
      sending: true,
      runId: "run-99",
      subAgentName: "Researcher",
      sendMessage: () => undefined,
      fetchImpl: okFetch,
    });
    expect(okRes).toEqual({ ok: true, message: "Guidance sent to agent." });
    expect(calls[0]?.url).toContain("/api/chat/sessions/sess-42/chat/steer");
    expect(calls[0]?.body).toEqual({
      text: "[For sub-agent Researcher] focus on pricing",
      runId: "run-99",
    });

    const errFetch = (async () =>
      new Response(JSON.stringify({ accepted: false, reason: "no-live-run", error: "No active run" }), {
        status: 409,
      })) as unknown as typeof fetch;
    const errRes = await steerDrilledAgent({
      sessionId: "sess-42",
      message: "too late",
      sending: true,
      runId: "run-99",
      sendMessage: () => undefined,
      fetchImpl: errFetch,
    });
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) expect(errRes.error).toContain("No active run");

    const notFoundFetch = (async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch;
    const nfRes = await steerDrilledAgent({
      sessionId: "sess-42",
      message: "lost",
      sending: true,
      sendMessage: () => undefined,
      fetchImpl: notFoundFetch,
    });
    expect(nfRes.ok).toBe(false);
  });

  test("steerAutonomousRun POSTs { text } to /api/runs/:id/steer and surfaces 404/409 truthfully", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const ok = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ ok: true, receipt: { id: "s1" } }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await steerAutonomousRun({ runId: "run 1", message: "  tighten scope ", fetchImpl: ok })).toEqual({ ok: true, message: "Guidance sent to run." });
    expect(calls[0]?.url).toContain("/api/runs/run%201/steer");
    expect(calls[0]?.body).toEqual({ text: "tighten scope" });

    const notLive = (async () =>
      new Response(JSON.stringify({ ok: false, reason: "not-live", error: "Run is not live" }), { status: 409 })) as unknown as typeof fetch;
    expect(await steerAutonomousRun({ runId: "r", message: "x", fetchImpl: notLive })).toEqual({ ok: false, error: "Run is not live" });
    const bare404 = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    const nf = await steerAutonomousRun({ runId: "r", message: "x", fetchImpl: bare404 });
    expect(nf.ok).toBe(false);
    expect((await steerAutonomousRun({ runId: "r", message: "  ", fetchImpl: ok })).ok).toBe(false);
  });

  test("a live run row without a summary says Working, never the removed stub copy", () => {
    const out = floatingRunningSummary({
      autonomousRuns: [{ ...makeRun("r-live", "running"), summary: "" }],
      delegationBatches: [],
      now: 5_000,
    });
    expect(out.agentRows[0]?.summary).toBe("Working…");
    const stale = floatingRunningSummary({
      autonomousRuns: [{ ...makeRun("r-live", "running"), summary: "Autonomous run in progress…" }],
      delegationBatches: [],
      now: 5_000,
    });
    expect(stale.agentRows[0]?.summary).toBe("Working…");
  });

  test("P1-4: mergeLiveTurnApprovals immediately surfaces live child approval in Agents popover without reload", () => {
    const subAgent: ChatSubAgent = {
      key: "sa-child-1",
      name: "Docs researcher",
      depth: 1,
      status: "running",
      startedAt: 1_000,
      turn: {
        id: 1,
        role: "assistant",
        content: "",
        tokensUsed: 0,
        ts: 1_000,
      } as unknown as ChatSubAgent["turn"],
    };

    const merged = mergeLiveTurnApprovals(
      [],
      [
        {
          runId: "root-run-1",
          gateId: "gate-child-1",
          toolName: "shell-execute",
          args: { command: "ls" },
          subAgent: "Docs researcher",
        },
      ],
      "sess-1",
    );
    expect(merged).toHaveLength(1);
    const out = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      subAgents: [subAgent],
      pendingApprovals: merged,
      now: 5_000,
    });
    expect(out.agentRows[0]?.needsApproval).toBe(true);
    expect(out.agentRows[0]?.tone).toBe("attention");
    expect(out.agentRows[0]?.summary).toBe("Paused — waiting on you");
  });

  describe("child rows keyed by canonical child runId", () => {
    const worker = (over: Partial<BotWorkerRecord>): BotWorkerRecord => ({
      id: "w-1",
      parentBotId: "bot-1",
      name: "Researcher",
      slug: "researcher",
      sessionId: "s-1",
      status: "running",
      provider: "anthropic",
      model: null,
      toolPosture: "explicit",
      costUsd: 0,
      createdAt: 1_000,
      lastActiveAt: 1_000,
      subAgentId: "child-run-1",
      ...over,
    });
    const liveChild = (key: string): ChatSubAgent => ({
      key,
      name: "Researcher",
      depth: 1,
      status: "running",
      startedAt: 1_000,
      turn: { id: 1, role: "assistant", content: "", tokensUsed: 0, ts: 1_000 } as ChatSubAgent["turn"],
    });

    test("an active child whose worker row lags (idle) renders running, never idle", () => {
      const out = floatingRunningSummary({
        autonomousRuns: [],
        delegationBatches: [],
        workers: [worker({ status: "idle" })],
        subAgents: [liveChild("child-run-1")],
        now: 5_000,
      });
      expect(out.agentRows).toHaveLength(1);
      expect(out.agentRows[0]?.active).toBe(true);
      expect(out.agentRows[0]?.tone).toBe("running");
      expect(out.runningAgentCount).toBe(1);
    });

    test("a non-terminal status unknown to the UI renders running when the row is active", () => {
      const out = floatingRunningSummary({
        autonomousRuns: [],
        delegationBatches: [],
        workers: [],
        subAgents: [{ ...liveChild("child-run-2"), status: "executing" as ChatSubAgent["status"] }],
        canonicalRuns: {},
        now: 5_000,
      });
      expect(out.agentRows[0]?.active).toBe(true);
      expect(out.agentRows[0]?.tone).toBe("running");
    });

    test("a continued child (same runId, new attempt) updates one row in place", () => {
      const first = worker({ id: "w-1", status: "completed", attempts: 1, lastActiveAt: 2_000 });
      const second = worker({
        id: "w-2",
        status: "running",
        createdAt: 3_000,
        lastActiveAt: 3_000,
        continuedFrom: "child-run-1",
        subAgentId: "child-run-1",
      });
      const out = floatingRunningSummary({
        autonomousRuns: [],
        delegationBatches: [],
        workers: [first, second],
        subAgents: [liveChild("child-run-1")],
        now: 5_000,
      });
      expect(out.agentRows).toHaveLength(1);
      expect(out.agentRows[0]?.tone).toBe("running");
      expect(out.agentRows[0]?.active).toBe(true);
    });

    test("header runningCount excludes settled runs even if cognitive state lagged, and runStatusAfter settles SubAgentCompleted/SubAgentFailed", () => {
      expect(
        isLiveNode({ state: "running", runStatus: "completed" } as Parameters<typeof isLiveNode>[0]),
      ).toBe(false);
      expect(
        runningCount([
          { runId: "parent-1", state: "completed", runStatus: "completed" } as Parameters<typeof runningCount>[0][number],
          { runId: "child-1", state: "running", runStatus: "completed" } as Parameters<typeof runningCount>[0][number],
          { runId: "child-2", state: "running", runStatus: "failed" } as Parameters<typeof runningCount>[0][number],
        ]),
      ).toBe(0);
      expect(runStatusAfter("live", "SubAgentCompleted", { success: true })).toBe("completed");
      expect(runStatusAfter("live", "SubAgentCompleted", { success: false })).toBe("failed");
      expect(runStatusAfter("live", "SubAgentFailed", {})).toBe("failed");
    });

    test("pill tone is consistent across running, waiting-on-workers, waiting-on-you, and settled states", () => {
      const runningOut = floatingRunningSummary({
        autonomousRuns: [makeRun("r-live", "running")],
        delegationBatches: [],
      });
      expect(runningOut.tone).toBe("running");

      const waitingOut = floatingRunningSummary({
        autonomousRuns: [],
        delegationBatches: [],
        workers: [worker({ id: "w-1", status: "waiting" })],
        activeWorkerWaits: [
          {
            workerId: "w-1",
            workerName: "Researcher",
            workerSlug: "researcher",
            waitId: "wait-1",
            eventName: "worker.completed",
            createdAt: 1_000,
            deadlineAt: 9_000,
          },
        ],
        now: 5_000,
      });
      expect(waitingOut.label).toBe("Waiting on Researcher");
      expect(waitingOut.tone).toBe("attention");

      const settledOut = floatingRunningSummary({
        autonomousRuns: [],
        delegationBatches: [],
        workers: [worker({ id: "w-done", status: "completed" })],
        now: 5_000,
      });
      expect(settledOut.tone).toBe("done");
    });

    test("reserves clean composer clearance and compact empty-state rhythm so starter chips never overlap at 1280x720 or 1440x900", () => {
      const pillSrc = readFileSync(
        resolve(import.meta.dir, "components/chat/FloatingRunningPill.svelte"),
        "utf8",
      );
      const emptySrc = readFileSync(
        resolve(import.meta.dir, "components/chat/ChatEmptyState.svelte"),
        "utf8",
      );
      const threadSrc = readFileSync(
        resolve(import.meta.dir, "components/chat/ChatThread.svelte"),
        "utf8",
      );

      expect(pillSrc).toMatch(/\.floating-pill-wrap\s*\{[^}]*padding:\s*8px\s+0;/);
      expect(pillSrc).toMatch(/\.floating-pill-wrap\s*\{[^}]*flex-shrink:\s*0;/);
      expect(pillSrc).toMatch(/\.floating-pill-wrap\s*\{[^}]*min-height:\s*42px;/);
      expect(emptySrc).toContain("@media (max-height: 780px)");
      expect(emptySrc).toMatch(/\.empty\s*:global\(\.cx-empty\)/);
      expect(threadSrc).toMatch(/\.thread-scroll\.is-empty\s*\{[^}]*padding-bottom:\s*24px;/);
    });
  });
});
