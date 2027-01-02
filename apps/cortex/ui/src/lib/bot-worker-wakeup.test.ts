import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatWaitingWorkersLabel,
  parseWorkerWakeTurn,
  type ActiveWorkerWait,
} from "./bot-worker-wakeup.js";
import { floatingRunningSummary } from "./floating-running-pill.js";
import type { BotWorkerRecord } from "./bot-workers.js";

const UI_ROOT = resolve(import.meta.dir, "..");
const readUi = (rel: string) => readFileSync(resolve(UI_ROOT, rel), "utf8");

describe("bot-worker-wakeup UI helpers & surface (Item 212)", () => {
  it("parses WakeupBoundary worker report turns into structured badge metadata and clean summary", () => {
    const raw = `<agent_message messageId="wake-1" senderId="wrk_abc123" kind="handoff" origin="cortex:bot-worker:pr-reviewer" trust="verified-peer" hopCount="1" recipientId="alpha-bot" correlationId="wrk_abc123">
[Worker report: PR Reviewer (pr-reviewer) · completed]
Reviewed PR #42: all checks green.
</agent_message>`;

    const parsed = parseWorkerWakeTurn(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.workerId).toBe("wrk_abc123");
    expect(parsed?.workerName).toBe("PR Reviewer");
    expect(parsed?.workerSlug).toBe("pr-reviewer");
    expect(parsed?.kind).toBe("handoff");
    expect(parsed?.status).toBe("completed");
    expect(parsed?.summary).toBe("Reviewed PR #42: all checks green.");
  });

  it("parses worker question escalations and ignores ordinary user messages", () => {
    const questionRaw = `<agent_message messageId="wake-2" senderId="wrk_q9" kind="question" origin="cortex:bot-worker:schema-bot" trust="verified-peer" hopCount="1">
[Worker question: Schema Bot (schema-bot) · question]
Should we add a unique index?
</agent_message>`;

    const parsed = parseWorkerWakeTurn(questionRaw);
    expect(parsed?.workerId).toBe("wrk_q9");
    expect(parsed?.workerName).toBe("Schema Bot");
    expect(parsed?.kind).toBe("question");
    expect(parsed?.status).toBe("question");
    expect(parsed?.summary).toBe("Should we add a unique index?");

    expect(parseWorkerWakeTurn("Hello, please review PR #42")).toBeNull();
  });

  it("formats low-profile Waiting on worker(s) labels", () => {
    expect(formatWaitingWorkersLabel([])).toBe("");
    const one: ActiveWorkerWait = {
      workerId: "wrk_1",
      workerName: "PR Reviewer",
      workerSlug: "pr-reviewer",
      waitId: "wait_1",
      eventName: "worker.completed",
      createdAt: 1000,
      deadlineAt: 9000,
    };
    expect(formatWaitingWorkersLabel([one])).toBe("Waiting on PR Reviewer");
    expect(
      formatWaitingWorkersLabel([
        one,
        { ...one, workerId: "wrk_2", workerName: "Docs Scout", workerSlug: "docs-scout", waitId: "wait_2" },
      ]),
    ).toBe("Waiting on 2 workers");
  });

  it("surfaces Waiting on <worker> state in FloatingRunningPill summary when parent is suspended at 0 tokens", () => {
    const worker: BotWorkerRecord = {
      id: "wrk_1",
      parentBotId: "alpha-bot",
      name: "PR Reviewer",
      slug: "pr-reviewer",
      sessionId: "sess_w1",
      status: "idle",
      provider: "anthropic",
      model: "claude-sonnet-4",
      toolPosture: "read-only",
      costUsd: 0,
      createdAt: 1000,
      lastActiveAt: 1000,
    };
    const wait: ActiveWorkerWait = {
      workerId: "wrk_1",
      workerName: "PR Reviewer",
      workerSlug: "pr-reviewer",
      waitId: "wait_1",
      eventName: "worker.completed",
      createdAt: 1000,
      deadlineAt: 9000,
    };
    const summary = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      workers: [worker],
      activeWorkerWaits: [wait],
      now: 5000,
    });
    expect(summary.visible).toBe(true);
    expect(summary.label).toBe("Waiting on PR Reviewer");
    expect(summary.tone).toBe("attention");
    expect(summary.rows[0]?.summary).toContain("Wakes parent");
  });

  it("synthesizes a waiting worker row and attention tone when activeWorkerWaits arrives before workers hydrate", () => {
    const wait: ActiveWorkerWait = {
      workerId: "wrk_unhydrated",
      workerName: "Docs Scout",
      workerSlug: "docs-scout",
      waitId: "wait_9",
      eventName: "worker.completed",
      createdAt: 1000,
      deadlineAt: 9000,
    };
    const summary = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      workers: [],
      activeWorkerWaits: [wait],
      now: 5000,
    });
    expect(summary.visible).toBe(true);
    expect(summary.label).toBe("Waiting on Docs Scout");
    expect(summary.tone).toBe("attention");
    expect(summary.agentRows).toHaveLength(1);
    expect(summary.agentRows[0]?.target).toEqual({ kind: "worker", workerId: "wrk_unhydrated" });
  });

  it("deduplicates Waiting on <worker> to FloatingRunningPill only (no duplicate BotWorkspaceHeader pill) and keeps clickable Worker reported badge in ChatUserTurn", () => {
    const headerSrc = readUi("lib/components/autonomics/BotWorkspaceHeader.svelte");
    const workspaceSrc = readUi("lib/components/autonomics/BotWorkspace.svelte");
    const userTurnSrc = readUi("lib/components/chat/ChatUserTurn.svelte");
    const cardSrc = readUi("lib/components/chat/AgentMessageCard.svelte");
    const pillSrc = readUi("lib/components/chat/FloatingRunningPill.svelte");

    expect(headerSrc).not.toContain("bot-waiting-workers-indicator");
    expect(headerSrc).not.toContain("ws-waiting-pill");
    expect(headerSrc).not.toContain("formatWaitingWorkersLabel");
    expect(workspaceSrc).not.toContain("onOpenWaitingWorker");
    expect(pillSrc).toContain("activeWorkerWaits");
    expect(pillSrc).toContain("data-tone={summary.tone}");
    expect(pillSrc).not.toContain("class:idle={summary.runningCount === 0}");
    expect(userTurnSrc).toContain("parseAgentMessageEnvelope");
    expect(userTurnSrc).toContain("AgentMessageCard");
    expect(userTurnSrc).not.toContain("<agent_message");
    expect(cardSrc).toContain("worker-wake-badge");
    expect(cardSrc).toContain("openWorker");
  });
});
