/** Null/empty-prop safety and WS reconciliation tests for `BotInspectorOverview`, `BotWorkspaceHeader`, and `BotRightPaneBody`. */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";
import { canonicalRunsStore } from "../../stores/canonical-runs.js";
import type { AutonomicEntry } from "../../autonomics.js";

const overviewFile = join(import.meta.dir, "BotInspectorOverview.svelte");
const headerFile = join(import.meta.dir, "BotWorkspaceHeader.svelte");
const rightPaneFile = join(import.meta.dir, "BotRightPaneBody.svelte");

const noop = () => undefined;

afterEach(() => {
  canonicalRunsStore.reset();
});

describe("BotInspectorOverview null-safety", () => {
  test("renders safely without crashing when context is null or undefined", async () => {
    const htmlNull = await renderComponent(overviewFile, {
      context: null,
      onInspectRun: noop,
      onInspectDelegation: noop,
    });
    expect(htmlNull).toContain('data-testid="bot-inspector-overview"');

    const htmlUndef = await renderComponent(overviewFile, {
      context: undefined,
      onInspectRun: noop,
      onInspectDelegation: noop,
    });
    expect(htmlUndef).toContain('data-testid="bot-inspector-overview"');
  });

  test("renders safely without crashing when context.entry or arrays are null/undefined", async () => {
    const html = await renderComponent(overviewFile, {
      context: {
        botId: "bot-1",
        botName: "Bot 1",
        entry: null,
        allEntries: [],
        autonomousRuns: null,
        delegationBatches: null,
        pendingGates: null,
        pendingWaits: null,
        workItems: null,
        triggers: null,
        firings: null,
        triggersBusyById: {},
        autonomicNames: {},
        workItemVersions: {},
        busy: false,
        onNotice: noop,
        onDelete: noop,
      },
      onInspectRun: noop,
      onInspectDelegation: noop,
    });
    expect(html).toContain('data-testid="bot-inspector-overview"');
  });
});

describe("BotRightPaneBody null-safety", () => {
  test("renders safely across all tabs when context is null", async () => {
    for (const tab of ["home", "settings", "triggers", "team"] as const) {
      const html = await renderComponent(rightPaneFile, {
        tab,
        context: null,
        onInspectRun: noop,
        onInspectDelegation: noop,
        onSwitchTab: noop,
      });
      expect(html).toBeTypeOf("string");
    }
  });
});

describe("P2-2: instant WS status reconciliation in BotWorkspaceHeader and BotInspectorOverview", () => {
  const makeEntry = (over: Partial<AutonomicEntry> = {}): AutonomicEntry => ({
    id: "bot-ws-reconcile",
    name: "Digest Bot",
    configured: true,
    status: "active",
    manifest: null,
    policySummary: null,
    provider: "anthropic",
    model: "claude-sonnet-4",
    systemPrompt: null,
    prompt: null,
    trigger: null,
    schedule: null,
    processRunning: true,
    lastFiredAt: null,
    lastRunAt: null,
    runCount: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    summary: {
      workItemCount: 0,
      pendingGateCount: 0,
      pendingWaitCount: 0,
      activeCount: 0,
      needsYouCount: 0,
      lastStimulusAt: null,
      lastStimulusOutcome: null,
      lastUpdatedAt: null,
    },
    ...over,
  });

  test("BotWorkspaceHeader immediately clears stale Running badge when WS delivers AgentStopped / AgentCompleted", async () => {
    const staleEntry = makeEntry({ processRunning: true });

    const beforeHtml = await renderComponent(headerFile, {
      entry: staleEntry,
      onTogglePause: noop,
      onRunNow: noop,
    });
    expect(beforeHtml).toContain("Running");

    canonicalRunsStore.reconcileEvent({
      type: "AgentStopped",
      runId: "run-hdr-1",
      agentId: staleEntry.id,
      ts: 5_000,
    });

    const afterHtml = await renderComponent(headerFile, {
      entry: staleEntry,
      onTogglePause: noop,
      onRunNow: noop,
    });
    expect(afterHtml).toContain("Active");
    expect(afterHtml).not.toContain(">Running<");
  });

  test("BotInspectorOverview immediately clears stale Running badge on WS event and styles stopped runs distinctly", async () => {
    const staleEntry = makeEntry({ processRunning: true });

    canonicalRunsStore.reconcileEvent({
      type: "AgentCompleted",
      runId: "run-ov-1",
      agentId: staleEntry.id,
      ts: 6_000,
      payload: { success: false, terminatedBy: "user-stop" },
    });

    const html = await renderComponent(overviewFile, {
      context: {
        botId: staleEntry.id,
        botName: staleEntry.name,
        entry: staleEntry,
        allEntries: [staleEntry],
        autonomousRuns: [
          {
            runId: "run-ov-1",
            agentId: staleEntry.id,
            status: "running",
            ending: null,
            startedAt: 1_000,
            completedAt: null,
            durationMs: null,
            tokensUsed: 0,
            costUsd: 0,
            costComplete: true,
            provider: "anthropic",
            model: "claude-sonnet-4",
            triggerLabel: "Manual run",
            triggerKind: "manual",
            summary: "Autonomous run in progress…",
          },
        ],
        delegationBatches: [],
        pendingGates: [],
        pendingWaits: [],
        workItems: [],
        triggers: [],
        firings: [],
        triggersBusyById: {},
        autonomicNames: {},
        workItemVersions: {},
        busy: false,
        onNotice: noop,
        onDelete: noop,
      },
      onInspectRun: noop,
      onInspectDelegation: noop,
    });

    expect(html).toContain("Active · claude-sonnet-4");
    expect(html).not.toContain("Running · claude-sonnet-4");
    expect(html).toContain('data-run-status="stopped"');
    expect(html).toContain("ov-tone-muted");
  });
});
