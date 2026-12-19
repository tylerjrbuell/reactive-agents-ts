import { describe, expect, test } from "bun:test";
import {
  buildBotInboxQueryString,
  DECISION_GATE_KINDS,
  DECISION_GATE_STATUSES,
  fetchBotInbox,
  fetchWorkItemDetail,
  formatGateResolution,
  formatInboxTimestamp,
  gateKindLabel,
  gateStatusLabel,
  gateStatusTone,
  hasActiveInboxFilters,
  isInboxEmpty,
  STIMULUS_OUTCOMES,
  stimulusOutcomeLabel,
  stimulusOutcomeTone,
  WORK_ITEM_STATUSES,
  workItemStatusLabel,
  workItemStatusTone,
  type BotInboxDecisionGate,
  type BotInboxProjection,
} from "./bot-inbox.js";

describe("bot-inbox UI helpers", () => {
  test("maps every WorkItemStatus, DecisionGateStatus, DecisionGateKind, and StimulusOutcome", () => {
    for (const s of WORK_ITEM_STATUSES) {
      expect(workItemStatusLabel(s).length).toBeGreaterThan(0);
      expect(workItemStatusTone(s)).toBeTruthy();
    }
    expect(workItemStatusTone("needs_you")).toBe("warn");
    expect(workItemStatusTone("done")).toBe("ok");

    for (const s of DECISION_GATE_STATUSES) {
      expect(gateStatusLabel(s).length).toBeGreaterThan(0);
      expect(gateStatusTone(s)).toBeTruthy();
    }
    expect(gateStatusTone("pending")).toBe("warn");

    for (const k of DECISION_GATE_KINDS) {
      expect(gateKindLabel(k).length).toBeGreaterThan(0);
    }

    for (const o of STIMULUS_OUTCOMES) {
      expect(stimulusOutcomeLabel(o).length).toBeGreaterThan(0);
      expect(stimulusOutcomeTone(o)).toBeTruthy();
    }
    expect(stimulusOutcomeTone("fired")).toBe("ok");
    expect(stimulusOutcomeTone("quiet_hours_deferred")).toBe("warn");
  });

  test("formats relative and fallback timestamps cleanly", () => {
    const now = 1_700_000_000_000;
    expect(formatInboxTimestamp(now - 2_000, now)).toBe("just now");
    expect(formatInboxTimestamp(now - 45_000, now)).toBe("45s ago");
    expect(formatInboxTimestamp(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatInboxTimestamp(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(formatInboxTimestamp(now - 2 * 86_400_000, now)).toBe("2d ago");
    expect(formatInboxTimestamp(now - 10 * 86_400_000, now)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatInboxTimestamp(Number.NaN, now)).toBe("—");
  });

  test("formats DecisionGate resolutions", () => {
    const base: BotInboxDecisionGate = {
      gateId: "g-1",
      workItemId: "w-1",
      kind: "approval",
      prompt: "Deploy?",
      status: "pending",
      createdAt: 1000,
    };
    expect(formatGateResolution(base)).toBeUndefined();
    expect(
      formatGateResolution({
        ...base,
        status: "answered",
        decision: "approved",
        decidedBy: "tyler",
        reason: "looks good",
      }),
    ).toBe("Approved by tyler — looks good");
    expect(
      formatGateResolution({
        ...base,
        kind: "interaction",
        status: "answered",
        answer: "90d",
      }),
    ).toBe("90d");
    expect(formatGateResolution({ ...base, status: "cancelled" })).toBe("Cancelled");
  });

  test("builds query strings and detects active filters / empty projections", () => {
    expect(buildBotInboxQueryString({})).toBe("");
    expect(hasActiveInboxFilters({})).toBe(false);
    expect(
      buildBotInboxQueryString({
        agentId: "bot-alpha",
        status: "needs_you",
        gateStatus: "pending",
        outcome: "fired",
        limit: 50,
      }),
    ).toBe("?agentId=bot-alpha&status=needs_you&gateStatus=pending&outcome=fired&limit=50");
    expect(hasActiveInboxFilters({ agentId: "bot-alpha" })).toBe(true);

    const empty: BotInboxProjection = {
      summary: {
        workItemsTotal: 0,
        needsYouCount: 0,
        pendingGatesCount: 0,
        activeWorkItemsCount: 0,
        recentStimuliCount: 0,
        firedCount: 0,
        suppressedCount: 0,
        agents: [],
        ledgerCount: 0,
      },
      workItems: [],
      decisionGates: [],
      stimuli: [],
      warnings: [],
      readOnly: true,
    };
    expect(isInboxEmpty(empty)).toBe(true);
    expect(isInboxEmpty({ ...empty, summary: { ...empty.summary, workItemsTotal: 1 } })).toBe(false);
  });

  test("fetchBotInbox and fetchWorkItemDetail use GET only and handle error responses", async () => {
    const seen: { url: string; method?: string }[] = [];
    const okFetcher = async (input: string, init?: RequestInit): Promise<Response> => {
      seen.push({ url: input, method: init?.method });
      return new Response(JSON.stringify({ readOnly: true }), { status: 200 });
    };

    const r1 = await fetchBotInbox({ agentId: "bot-a" }, "http://cortex.test", okFetcher);
    expect(r1.ok).toBe(true);
    expect(seen[0]).toEqual({ url: "http://cortex.test/api/bot-inbox?agentId=bot-a", method: "GET" });

    const r2 = await fetchWorkItemDetail("wi/1", "http://cortex.test", okFetcher);
    expect(r2.ok).toBe(true);
    expect(seen[1]).toEqual({ url: "http://cortex.test/api/bot-inbox/work-items/wi%2F1", method: "GET" });

    const errFetcher = async (): Promise<Response> =>
      new Response(JSON.stringify({ error: "Work item not found" }), { status: 404 });
    const r3 = await fetchWorkItemDetail("missing", "http://cortex.test", errFetcher);
    expect(r3).toEqual({ ok: false, error: "Work item not found" });
  });
});
