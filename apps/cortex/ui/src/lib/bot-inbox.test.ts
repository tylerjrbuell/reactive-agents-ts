import { describe, expect, test } from "bun:test";
import {
  buildBotInboxQueryString,
  DECISION_GATE_KINDS,
  DECISION_GATE_STATUSES,
  fetchBotInbox,
  fetchWorkItemDetail,
  formatGateResolution,
  formatInboxTimestamp,
  formatWaitDeadline,
  gateKindLabel,
  gateStatusLabel,
  gateStatusTone,
  hasActiveInboxFilters,
  isFilteredInboxEmpty,
  isInboxEmpty,
  sliceInspectorFacts,
  summarizeLeftRail,
  STIMULUS_OUTCOMES,
  stimulusOutcomeLabel,
  stimulusOutcomeTone,
  waitStatusLabel,
  waitStatusTone,
  WORK_ITEM_STATUSES,
  workItemStatusLabel,
  workItemStatusTone,
  type BotInboxDecisionGate,
  type BotInboxProjection,
  type BotInboxStimulus,
  type BotInboxWait,
  type BotInboxWorkItem,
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

  test("isFilteredInboxEmpty detects zero visible rows across all three sections", () => {
    const base: BotInboxProjection = {
      summary: {
        workItemsTotal: 3,
        needsYouCount: 1,
        pendingGatesCount: 1,
        activeWorkItemsCount: 1,
        recentStimuliCount: 1,
        firedCount: 1,
        suppressedCount: 0,
        agents: ["bot-a"],
        ledgerCount: 1,
      },
      workItems: [],
      decisionGates: [],
      stimuli: [],
      warnings: [],
      readOnly: true,
    };
    expect(isFilteredInboxEmpty(base)).toBe(true);
    expect(isInboxEmpty(base)).toBe(false);

    const workItem: BotInboxWorkItem = {
      workItemId: "w-1",
      agentId: "bot-a",
      title: "Triage PR",
      status: "planned",
      version: 1,
      createdAt: 1000,
      updatedAt: 2000,
      pendingGateCount: 0,
    };
    expect(isFilteredInboxEmpty({ ...base, workItems: [workItem] })).toBe(false);
  });

  test("sliceInspectorFacts partitions RunLedger facts and deduplicates attention count", () => {
    expect(sliceInspectorFacts(null)).toEqual({
      needsYouGates: [],
      needsYouItems: [],
      waitingItems: [],
      pendingWaits: [],
      pendingWaitsCount: 0,
      activeItems: [],
      closedItems: [],
      closedTotal: 0,
      recentStimuli: [],
      stimuliTotal: 0,
      firedStimuliCount: 0,
      skippedStimuliCount: 0,
      attentionCount: 0,
      totalFacts: 0,
    });

    const mkItem = (id: string, status: BotInboxWorkItem["status"]): BotInboxWorkItem => ({
      workItemId: id,
      agentId: "bot-alpha",
      title: `Item ${id}`,
      status,
      version: 1,
      createdAt: 1000,
      updatedAt: 2000,
      pendingGateCount: 0,
    });
    const mkGate = (id: string, workItemId: string, status: BotInboxDecisionGate["status"]): BotInboxDecisionGate => ({
      gateId: id,
      workItemId,
      kind: "approval",
      prompt: `Gate ${id}`,
      status,
      createdAt: 1500,
    });
    const mkStim = (id: string, outcome: BotInboxStimulus["outcome"]): BotInboxStimulus => ({
      evaluationId: id,
      ruleId: `rule-${id}`,
      entityKey: `ent-${id}`,
      stateHash: `hash-${id}`,
      outcome,
      reason: `reason-${id}`,
      timestamp: 3000,
    });

    const projection: BotInboxProjection = {
      summary: {
        workItemsTotal: 8,
        needsYouCount: 2,
        pendingGatesCount: 1,
        activeWorkItemsCount: 2,
        recentStimuliCount: 4,
        firedCount: 2,
        suppressedCount: 2,
        agents: ["bot-alpha"],
        ledgerCount: 1,
      },
      decisionGates: [
        mkGate("g-1", "w-needs-gated", "pending"),
        mkGate("g-2", "w-done-1", "answered"),
      ],
      workItems: [
        mkItem("w-needs-gated", "needs_you"),
        mkItem("w-needs-ungated", "needs_you"),
        mkItem("w-wait", "waiting"),
        mkItem("w-prog", "in_progress"),
        mkItem("w-plan", "planned"),
        mkItem("w-done-1", "done"),
        mkItem("w-done-2", "done"),
        mkItem("w-cancel", "cancelled"),
      ],
      stimuli: [
        mkStim("s-1", "fired"),
        mkStim("s-2", "deduped"),
        mkStim("s-3", "fired"),
        mkStim("s-4", "quiet_hours_deferred"),
      ],
      warnings: [],
      readOnly: true,
    };

    const slices = sliceInspectorFacts(projection, { maxClosed: 2, maxStimuli: 3 });
    expect(slices.needsYouGates.map((g) => g.gateId)).toEqual(["g-1"]);
    expect(slices.needsYouItems.map((i) => i.workItemId)).toEqual(["w-needs-gated", "w-needs-ungated"]);
    expect(slices.waitingItems.map((i) => i.workItemId)).toEqual(["w-wait"]);
    expect(slices.activeItems.map((i) => i.workItemId)).toEqual(["w-prog", "w-plan"]);
    expect(slices.closedItems.map((i) => i.workItemId)).toEqual(["w-done-1", "w-done-2"]);
    expect(slices.closedTotal).toBe(3);
    expect(slices.recentStimuli.map((s) => s.evaluationId)).toEqual(["s-1", "s-2", "s-3"]);
    expect(slices.stimuliTotal).toBe(4);
    expect(slices.firedStimuliCount).toBe(2);
    expect(slices.skippedStimuliCount).toBe(2);
    // 1 pending gate (covers w-needs-gated) + 1 ungated needs_you item (w-needs-ungated)
    expect(slices.attentionCount).toBe(2);
    expect(slices.totalFacts).toBe(14);
  });

  test("summarizeLeftRail derives pending badge count and sorted distinct Bots summaries", () => {
    expect(summarizeLeftRail(null)).toEqual({ pendingCount: 0, bots: [] });

    const mkItem = (
      id: string,
      agentId: string,
      status: BotInboxWorkItem["status"],
      updatedAt: number,
    ): BotInboxWorkItem => ({
      workItemId: id,
      agentId,
      title: `Item ${id}`,
      status,
      version: 1,
      createdAt: 1000,
      updatedAt,
      pendingGateCount: 0,
    });
    const mkGate = (
      id: string,
      workItemId: string,
      status: BotInboxDecisionGate["status"],
    ): BotInboxDecisionGate => ({
      gateId: id,
      workItemId,
      kind: "approval",
      prompt: `Gate ${id}`,
      status,
      createdAt: 1500,
    });

    const projection: BotInboxProjection = {
      summary: {
        workItemsTotal: 5,
        needsYouCount: 2,
        pendingGatesCount: 2,
        activeWorkItemsCount: 2,
        recentStimuliCount: 0,
        firedCount: 0,
        suppressedCount: 0,
        agents: ["bot-quiet", "bot-alpha"],
        ledgerCount: 2,
      },
      workItems: [
        mkItem("w-a1", "bot-alpha", "in_progress", 3000),
        mkItem("w-a2", "bot-alpha", "done", 2000),
        mkItem("w-b1", "bot-beta", "needs_you", 4000),
        mkItem("w-b2", "bot-beta", "needs_you", 5000),
        mkItem("w-c1", "bot-gamma", "planned", 6000),
      ],
      decisionGates: [
        // covers w-b1 (deduplicated against needs_you)
        mkGate("g-b1", "w-b1", "pending"),
        // orphan pending gate not tied to a visible work item still counts in global badge
        mkGate("g-orphan", "w-missing", "pending"),
        // resolved gate should not count
        mkGate("g-done", "w-a2", "answered"),
      ],
      stimuli: [
        {
          evaluationId: "e1",
          ruleId: "r1",
          entityKey: "k",
          stateHash: "h",
          outcome: "deduped",
          reason: "same",
          timestamp: 7000,
          workItemId: "w-c1",
        },
        {
          evaluationId: "e2",
          ruleId: "r1",
          entityKey: "k",
          stateHash: "h2",
          outcome: "fired",
          reason: "changed",
          timestamp: 8000,
          metadata: { agentId: "bot-gamma" },
        },
      ],
      warnings: [],
      readOnly: true,
    };

    const summary = summarizeLeftRail(projection);
    // Matches sliceInspectorFacts: 2 pending gates + 1 ungated needs_you item (w-b2)
    expect(summary.pendingCount).toBe(sliceInspectorFacts(projection).attentionCount);
    expect(summary.pendingCount).toBe(3);
    // Ordered by attention desc, active desc, lastUpdatedAt desc, agentId asc
    expect(summary.bots).toEqual([
      {
        agentId: "bot-beta",
        workItemCount: 2,
        attentionCount: 2,
        activeCount: 0,
        pendingWaitCount: 0,
        pendingGateCount: 1,
        lastStimulusAt: null,
        lastStimulusOutcome: null,
        lastUpdatedAt: 5000,
      },
      {
        agentId: "bot-gamma",
        workItemCount: 1,
        attentionCount: 0,
        activeCount: 1,
        pendingWaitCount: 0,
        pendingGateCount: 0,
        lastStimulusAt: 8000,
        lastStimulusOutcome: "fired",
        lastUpdatedAt: 6000,
      },
      {
        agentId: "bot-alpha",
        workItemCount: 2,
        attentionCount: 0,
        activeCount: 1,
        pendingWaitCount: 0,
        pendingGateCount: 0,
        lastStimulusAt: null,
        lastStimulusOutcome: null,
        lastUpdatedAt: 3000,
      },
      {
        agentId: "bot-quiet",
        workItemCount: 0,
        attentionCount: 0,
        activeCount: 0,
        pendingWaitCount: 0,
        pendingGateCount: 0,
        lastStimulusAt: null,
        lastStimulusOutcome: null,
        lastUpdatedAt: null,
      },
    ]);
  });

  test("wait presentation helpers and WaitService slicing/rollup work accurately", () => {
    expect(waitStatusLabel("pending")).toBe("Waiting");
    expect(waitStatusTone("pending")).toBe("io");
    expect(waitStatusLabel("resolved_event")).toBe("Event received");
    expect(waitStatusTone("resolved_event")).toBe("ok");
    expect(waitStatusLabel("resolved_deadline")).toBe("Deadline reached");
    expect(waitStatusTone("resolved_deadline")).toBe("warn");
    expect(waitStatusLabel("cancelled")).toBe("Cancelled");
    expect(waitStatusTone("cancelled")).toBe("neutral");

    const now = 1_000_000;
    expect(formatWaitDeadline(now + 2_000, now)).toBe("due now");
    expect(formatWaitDeadline(now + 45_000, now)).toBe("in 45s");
    expect(formatWaitDeadline(now + 12 * 60_000, now)).toBe("in 12m");
    expect(formatWaitDeadline(now - 3 * 60_000, now)).toBe("overdue 3m");
    expect(formatWaitDeadline(Number.NaN, now)).toBe("—");

    const waits: readonly BotInboxWait[] = [
      {
        waitId: "wait-1",
        dedupKey: "dk-1",
        eventName: "deploy.approved",
        workItemId: "w-1",
        deadlineAt: now + 600_000,
        status: "pending",
        createdAt: now - 10_000,
      },
      {
        waitId: "wait-2",
        dedupKey: "dk-2",
        eventName: "build.done",
        workItemId: "w-1",
        deadlineAt: now - 60_000,
        status: "resolved_event",
        createdAt: now - 20_000,
        resolvedAt: now - 5_000,
      },
    ];
    const projection: BotInboxProjection = {
      summary: {
        workItemsTotal: 1,
        needsYouCount: 0,
        pendingGatesCount: 0,
        pendingWaitsCount: 1,
        activeWorkItemsCount: 1,
        recentStimuliCount: 0,
        firedCount: 0,
        suppressedCount: 0,
        agents: ["bot-waiter"],
        ledgerCount: 1,
      },
      workItems: [
        {
          workItemId: "w-1",
          agentId: "bot-waiter",
          title: "Wait for deploy",
          status: "waiting",
          version: 1,
          createdAt: now - 20_000,
          updatedAt: now - 5_000,
          pendingGateCount: 0,
        },
      ],
      decisionGates: [],
      stimuli: [],
      waits,
      warnings: [],
      readOnly: true,
    };

    const slices = sliceInspectorFacts(projection);
    expect(slices.pendingWaits.map((w) => w.waitId)).toEqual(["wait-1"]);
    expect(slices.pendingWaitsCount).toBe(1);
    expect(slices.totalFacts).toBe(2);

    const rail = summarizeLeftRail(projection);
    expect(rail.bots).toEqual([
      {
        agentId: "bot-waiter",
        workItemCount: 1,
        attentionCount: 0,
        activeCount: 0,
        pendingWaitCount: 1,
        pendingGateCount: 0,
        lastStimulusAt: null,
        lastStimulusOutcome: null,
        lastUpdatedAt: now - 5_000,
      },
    ]);
  });
});
