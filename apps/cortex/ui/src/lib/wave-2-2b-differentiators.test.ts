import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  floatingRunningSummary,
  formatPopoverElapsed,
} from "./floating-running-pill.js";
import { partitionPinnedSemantic, type SemanticMemory } from "./memory-studio.js";
import { cacheSavingsSummary } from "./cost-rollup.js";
import { verificationBadgeView } from "./run-assessment.js";
import type { BotWorkerRecord } from "./bot-workers.js";

const uiRoot = resolve(import.meta.dir, "..");
const readUi = (rel: string): string => readFileSync(resolve(uiRoot, rel), "utf8");

describe("Wave 2.2b UI: Floating Worker Popover & Clean Chat Stream", () => {
  it("builds active & recent worker popover rows with live tool summary and drill-in target", () => {
    const now = 1_700_000_060_000;
    const workers: BotWorkerRecord[] = [
      {
        id: "w-done",
        parentBotId: "bot-alpha",
        name: "Docs Auditor",
        slug: "docs-auditor",
        sessionId: "sess-w-done",
        status: "completed",
        provider: "anthropic",
        model: "claude-sonnet-4",
        toolPosture: "read-only",
        costUsd: 0.01,
        createdAt: now - 120_000,
        lastActiveAt: now - 30_000,
      },
      {
        id: "w-live",
        parentBotId: "bot-alpha",
        name: "Code Reviewer",
        slug: "code-reviewer",
        sessionId: "sess-w-live",
        status: "running",
        provider: "anthropic",
        model: "claude-sonnet-4",
        toolPosture: "explicit",
        costUsd: 0,
        createdAt: now - 45_000,
        lastActiveAt: now - 2_000,
        subAgentId: "sa-live",
      },
    ];

    const summary = floatingRunningSummary({
      autonomousRuns: [],
      delegationBatches: [],
      workers,
      subAgents: [
        {
          key: "sa-live",
          name: "Code Reviewer",
          depth: 1,
          status: "running",
          startedAt: now - 45_000,
          turn: {
            id: 1,
            role: "assistant",
            content: "",
            tokensUsed: 0,
            ts: now - 45_000,
            toolCalls: [
              { id: "tc-1", name: "file-read", status: "running", args: {} },
            ],
          },
        },
      ],
      now,
    });

    expect(summary.visible).toBe(true);
    expect(summary.runningCount).toBe(1);
    expect(summary.label).toBe("1 running");
    expect(summary.rows.length).toBe(2);
    // Running worker comes first with live tool step summary
    expect(summary.rows[0]?.name).toBe("Code Reviewer");
    expect(summary.rows[0]?.active).toBe(true);
    expect(summary.rows[0]?.elapsedLabel).toBe("45s");
    expect(summary.rows[0]?.summary).toContain("file-read");
    expect(summary.rows[0]?.target).toEqual({ kind: "worker", workerId: "w-live" });
    // Recent completed worker is second
    expect(summary.rows[1]?.name).toBe("Docs Auditor");
    expect(summary.rows[1]?.target).toEqual({ kind: "worker", workerId: "w-done" });
  });

  it("formats elapsed durations cleanly", () => {
    expect(formatPopoverElapsed(12_000)).toBe("12s");
    expect(formatPopoverElapsed(125_000)).toBe("2m 05s");
    expect(formatPopoverElapsed(3_660_000)).toBe("1h 01m");
  });

  it("wires FloatingRunningPill popover & removes bulky inline ChatSubAgentCards from ChatTranscript", () => {
    const pillSrc = readUi("lib/components/chat/FloatingRunningPill.svelte");
    expect(pillSrc).toContain('data-testid="floating-worker-popover"');
    expect(pillSrc).toContain("botNav.openWorker");
    expect(pillSrc).toContain("botCtx?.onOpenWorker");

    const transcriptSrc = readUi("lib/components/ChatTranscript.svelte");
    expect(transcriptSrc).not.toContain("<ChatSubAgentCards");
    expect(transcriptSrc).toContain('data-testid="work-subagent-chips"');
    expect(transcriptSrc).toContain("botSubAgentNavigator");
  });
});

describe("Wave 2.2b UI: Soul & Memory Pinned Core, Tidy & Graph", () => {
  it("partitions pinned semantic entries cleanly ahead of regular facts", () => {
    const base = {
      content: "c",
      summary: "s",
      importance: 0.7,
      verified: false,
      tags: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      accessCount: 0,
      lastAccessedAt: "2026-01-01T00:00:00.000Z",
    };
    const entries: SemanticMemory[] = [
      { ...base, id: "a", pinned: false },
      { ...base, id: "b", pinned: true },
      { ...base, id: "c" },
    ];
    const { pinned, regular } = partitionPinnedSemantic(entries);
    expect(pinned.map((e) => e.id)).toEqual(["b"]);
    expect(regular.map((e) => e.id)).toEqual(["a", "c"]);
  });

  it("renders Pinned Core, Graph sub-tab, and Scheduled Tidy memory controls in Soul & Memory", () => {
    const drawerSrc = readUi("lib/components/autonomics/BotMemoryDrawer.svelte");
    expect(drawerSrc).toContain('data-testid="bot-memory-pinned-core"');
    expect(drawerSrc).toContain('data-testid="bot-memory-pin-{item.id}"');
    expect(drawerSrc).toContain("BotMemoryGraph");

    const soulSrc = readUi("lib/components/autonomics/BotSoulMemoryCard.svelte");
    expect(soulSrc).toContain('data-testid="bs-row-tidy"');
    expect(soulSrc).toContain("BotMemoryTidyCard");

    const tidySrc = readUi("lib/components/autonomics/BotMemoryTidyCard.svelte");
    expect(tidySrc).toContain('data-testid="bot-memory-tidy-card"');
    expect(tidySrc).toContain('data-testid="tidy-preview-btn"');
    expect(tidySrc).toContain('data-testid="tidy-now-btn"');
    expect(tidySrc).toContain("Select.svelte");
    expect(tidySrc).not.toContain("<select");
  });
});

describe("Wave 2.2b UI: Cost Cache-Savings & Inspector Run Intelligence", () => {
  it("formats cache savings honestly and suppresses when zero", () => {
    expect(cacheSavingsSummary({ cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCacheSavingsUsd: 0 })).toBe("");
    const line = cacheSavingsSummary({
      cacheReadTokens: 12_500,
      cacheWriteTokens: 1_200,
      estimatedCacheSavingsUsd: 0.045,
    });
    expect(line).toContain("saved");
    expect(line).toContain("cache read");
    expect(line).toContain("cache write");
  });

  it("maps C5 verification status honestly without fabricating scores", () => {
    expect(verificationBadgeView("verified")).toEqual({ label: "verified", tone: "ok" });
    expect(verificationBadgeView("errored")).toEqual({ label: "errored", tone: "bad" });
    expect(verificationBadgeView("skipped")).toEqual({ label: "skipped", tone: "neutral" });
    expect(verificationBadgeView(undefined)).toEqual({ label: "skipped", tone: "neutral" });
  });

  it("wires InspectorRunIntelligence (Entropy + C5 badge + Promote to Eval) into ChatLedgerInspector", () => {
    const intelSrc = readUi("lib/components/chat/InspectorRunIntelligence.svelte");
    expect(intelSrc).toContain('data-testid="inspector-c5-verification-badge"');
    expect(intelSrc).toContain('data-testid="inspector-entropy-trajectory"');
    expect(intelSrc).toContain('data-testid="inspector-promote-eval"');
    expect(intelSrc).toContain("SaveEvalCaseDrawer");

    const ledgerSrc = readUi("lib/components/chat/ChatLedgerInspector.svelte");
    expect(ledgerSrc).toContain("InspectorRunIntelligence");
  });
});
