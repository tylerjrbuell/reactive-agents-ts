import { describe, expect, it } from "bun:test";
import { stickyStateChips } from "./chat-sticky-state.js";
import type { SessionCacheTelemetryWire, SessionSnapshotWire } from "./stores/chat-types.js";

const emptySnap = (overrides: Partial<SessionSnapshotWire> = {}): SessionSnapshotWire => ({
  sessionId: "sess_1",
  activatedSkills: [],
  hydratedMcpServers: [],
  activeGrants: [],
  activeChildren: [],
  updatedAt: 1_000,
  ...overrides,
});

const emptyTelemetry = (
  overrides: Partial<SessionCacheTelemetryWire> = {},
): SessionCacheTelemetryWire => ({
  totalCacheReadTokens: 0,
  totalCacheCreationTokens: 0,
  totalInputTokens: 0,
  turnsWithCacheHit: 0,
  totalTurns: 0,
  hitRate: 0,
  ...overrides,
});

describe("stickyStateChips", () => {
  it("returns an empty array for fresh/empty sessions so chats stay uncluttered", () => {
    expect(stickyStateChips(undefined, undefined)).toEqual([]);
    expect(stickyStateChips(null, null)).toEqual([]);
    expect(stickyStateChips(emptySnap(), emptyTelemetry())).toEqual([]);
    expect(
      stickyStateChips(emptySnap(), emptyTelemetry({ totalTurns: 2, totalInputTokens: 1200 })),
    ).toEqual([]);
  });

  it("renders a warning chip for a suspended/paused goal and truncates long goals cleanly", () => {
    const chips = stickyStateChips(
      emptySnap({
        suspendedGoal: {
          goal: "Finish migrating all billing invoices and verify every reconciliation ledger",
          reason: "pending_decision_gate",
          pendingSummary: "Awaiting approval for shell-execute",
          suspendedAt: 2_000,
        },
      }),
      emptyTelemetry(),
    );
    expect(chips).toHaveLength(1);
    expect(chips[0]!.kind).toBe("paused-goal");
    expect(chips[0]!.tone).toBe("warning");
    expect(chips[0]!.label.startsWith("Paused: ")).toBe(true);
    expect(chips[0]!.label.endsWith("…")).toBe(true);
    expect(chips[0]!.title).toContain("awaiting decision");
    expect(chips[0]!.title).toContain("Awaiting approval for shell-execute");
  });

  it("formats single vs multiple activated skills, hydrated MCP servers, active grants, and live children", () => {
    const single = stickyStateChips(
      emptySnap({
        activatedSkills: [{ name: "sql-audit" }],
        hydratedMcpServers: [{ serverId: "srv_1", serverName: "github", toolCount: 5 }],
        activeGrants: [{ grantId: "g_1", target: "github/list-issues", remainingCalls: 2 }],
        activeChildren: [
          { runId: "c_1", role: "researcher", status: "running" },
          { runId: "c_2", role: "done-worker", status: "completed" },
        ],
      }),
      emptyTelemetry(),
      { nowMs: 5_000 },
    );
    expect(single.map((c) => [c.kind, c.label, c.value])).toEqual([
      ["skills", "Skill: sql-audit", undefined],
      ["mcp", "MCP: github", undefined],
      ["grants", "Grant: github/list-issues", undefined],
      ["children", "Sub-agent: researcher", undefined],
    ]);

    const multi = stickyStateChips(
      emptySnap({
        activatedSkills: [{ name: "a" }, { name: "b" }],
        hydratedMcpServers: [{ serverId: "s1" }, { serverId: "s2", serverName: "linear" }],
        activeGrants: [
          { grantId: "g1", scope: "session" },
          { grantId: "g2", scope: "workspace", expiresAt: 10_000 },
          { grantId: "g_expired", scope: "session", expiresAt: 1_000 },
          { grantId: "g_spent", scope: "session", remainingCalls: 0 },
        ],
        activeChildren: [
          { runId: "c1", status: "running" },
          { runId: "c2", status: "paused" },
        ],
      }),
      emptyTelemetry(),
      { nowMs: 5_000 },
    );
    expect(multi.map((c) => [c.kind, c.label, c.value])).toEqual([
      ["skills", "Skills", "2"],
      ["mcp", "MCP hydrated", "2"],
      ["grants", "Grants", "2"],
      ["children", "Sub-agents", "2"],
    ]);
  });

  it("formats cache hit rate only when cache tokens were read or created", () => {
    const hitChips = stickyStateChips(
      emptySnap(),
      emptyTelemetry({
        totalCacheReadTokens: 4_200,
        totalCacheCreationTokens: 1_500,
        totalInputTokens: 6_000,
        turnsWithCacheHit: 3,
        totalTurns: 4,
        hitRate: 0.75,
      }),
    );
    expect(hitChips).toHaveLength(1);
    expect(hitChips[0]!.kind).toBe("cache");
    expect(hitChips[0]!.label).toBe("Cache");
    expect(hitChips[0]!.value).toBe("75%");
    expect(hitChips[0]!.tone).toBe("ok");
    expect(hitChips[0]!.title).toContain("3/4 turns");
    expect(hitChips[0]!.title).toContain("4.2k read");

    const coldWriteChips = stickyStateChips(
      emptySnap(),
      emptyTelemetry({
        totalCacheReadTokens: 0,
        totalCacheCreationTokens: 2_000,
        totalInputTokens: 2_000,
        turnsWithCacheHit: 0,
        totalTurns: 1,
        hitRate: 0,
      }),
    );
    expect(coldWriteChips).toHaveLength(1);
    expect(coldWriteChips[0]!.value).toBe("0%");
    expect(coldWriteChips[0]!.tone).toBe("neutral");
  });

  it("clears stale Paused chip once pending approvals are empty or run is terminal/completed (P2-2)", () => {
    const approvalPausedSnap = emptySnap({
      suspendedGoal: {
        goal: "Run migration script",
        reason: "pending_decision_gate",
        pendingSummary: "Awaiting approval for shell-execute",
        suspendedAt: 3_000,
      },
    });

    // While an approval is still pending, Paused chip stays visible.
    const whilePending = stickyStateChips(approvalPausedSnap, emptyTelemetry(), {
      hasPendingApprovals: true,
    });
    expect(whilePending.map((c) => c.kind)).toEqual(["paused-goal"]);

    // Once pendingApprovals transitions to empty, stale approval-paused chip clears.
    const afterResolved = stickyStateChips(approvalPausedSnap, emptyTelemetry(), {
      hasPendingApprovals: false,
    });
    expect(afterResolved).toEqual([]);

    // Also clears for reason === "paused" when no pending approvals remain.
    const genericPausedSnap = emptySnap({
      suspendedGoal: {
        goal: "Deploy release",
        reason: "paused",
        suspendedAt: 3_100,
      },
    });
    expect(
      stickyStateChips(genericPausedSnap, emptyTelemetry(), { hasPendingApprovals: false }),
    ).toEqual([]);

    // Non-approval pauses (e.g. max_iterations) remain visible when idle, unless run completed.
    const iterLimitSnap = emptySnap({
      suspendedGoal: {
        goal: "Audit all files",
        reason: "max_iterations",
        suspendedAt: 3_200,
      },
    });
    expect(
      stickyStateChips(iterLimitSnap, emptyTelemetry(), {
        hasPendingApprovals: false,
        runStatus: "idle",
      }).map((c) => c.kind),
    ).toEqual(["paused-goal"]);
    expect(
      stickyStateChips(iterLimitSnap, emptyTelemetry(), {
        hasPendingApprovals: false,
        runStatus: "completed",
      }),
    ).toEqual([]);
  });

  it("scopes MCP badges strictly to the current sessionId and excludes 0-tool/duplicate entries", () => {
    const otherSessionSnap = emptySnap({
      sessionId: "sess_other",
      hydratedMcpServers: [{ serverId: "srv_docs", serverName: "reactive-agents-docs", toolCount: 4 }],
    });
    expect(
      stickyStateChips(otherSessionSnap, emptyTelemetry(), { sessionId: "sess_current" }),
    ).toEqual([]);

    const currentSnap = emptySnap({
      sessionId: "sess_current",
      hydratedMcpServers: [
        { serverId: "srv_empty", serverName: "empty-mcp", toolCount: 0 },
        { serverId: "srv_gh", serverName: "github", toolCount: 6 },
        { serverId: "srv_gh", serverName: "github", toolCount: 6 },
      ],
    });
    const chips = stickyStateChips(currentSnap, emptyTelemetry(), { sessionId: "sess_current" });
    expect(chips.map((c) => [c.kind, c.label, c.value])).toEqual([["mcp", "MCP: github", undefined]]);
  });
});
