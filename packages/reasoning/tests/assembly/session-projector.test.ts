// Run: bun run repo test packages/reasoning/tests/assembly/session-projector.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptySessionSnapshot,
  hasEmbeddedHistoryBlob,
  type CompactBoundarySessionEntry,
  type SessionEntry,
  type SessionSnapshotEntry,
  type ToolCallSessionEntry,
  type ToolResultSessionEntry,
  type TurnSessionEntry,
} from "@reactive-agents/core";
import {
  SessionProjector,
  buildCompactBoundaryEntry,
  evaluateSessionCompaction,
  projectSession,
} from "../../src/assembly/session-projector.js";
import { fromKernelState } from "../../src/assembly/from-kernel-state.js";
import { project } from "../../src/assembly/project.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { makeKernelState } from "../../src/testing/kernel-fixtures.js";

const SESSION_ID = "sess_wave2_test";
const STATIC_SYSTEM = "You are a deterministic coding agent. Follow tool contracts strictly.";

const mkTurn = (
  entryId: string,
  parentEntryId: string | null,
  role: "user" | "assistant",
  content: TurnSessionEntry["content"],
  timestamp: number,
  extra: Partial<Pick<TurnSessionEntry, "groundedIds" | "runId">> = {},
): TurnSessionEntry => ({
  entryId,
  parentEntryId,
  sessionId: SESSION_ID,
  kind: "turn",
  role,
  content,
  timestamp,
  ...extra,
});

const mkToolCall = (
  entryId: string,
  parentEntryId: string | null,
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  timestamp: number,
  thought?: string,
): ToolCallSessionEntry => ({
  entryId,
  parentEntryId,
  sessionId: SESSION_ID,
  kind: "tool_call",
  toolCallId,
  toolName,
  arguments: args,
  timestamp,
  ...(thought !== undefined ? { thought } : {}),
});

const mkToolResult = (
  entryId: string,
  parentEntryId: string | null,
  toolCallId: string,
  toolName: string,
  content: ToolResultSessionEntry["content"],
  timestamp: number,
  extra: Partial<Pick<ToolResultSessionEntry, "isError" | "storedKey" | "spilloverPath" | "rawChars" | "runId">> = {},
): ToolResultSessionEntry => ({
  entryId,
  parentEntryId,
  sessionId: SESSION_ID,
  kind: "tool_result",
  toolCallId,
  toolName,
  content,
  timestamp,
  ...extra,
});

const mkSnapshot = (
  entryId: string,
  parentEntryId: string | null,
  timestamp: number,
): SessionSnapshotEntry => ({
  entryId,
  parentEntryId,
  sessionId: SESSION_ID,
  kind: "session_snapshot",
  snapshot: emptySessionSnapshot(SESSION_ID, timestamp),
  timestamp,
});

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionProjector & projectSession: prefix stability and cache breakpoints", () => {
  it("keeps staticSystemPrompt byte-identical and tools in exact order/reference while routing volatile context to the trailing turn", () => {
    const tools = [
      { name: "z_tool", description: "last alphabetically" },
      { name: "a_tool", description: "first alphabetically" },
    ];

    const turn1 = projectSession({
      entries: [],
      staticSystemPrompt: STATIC_SYSTEM,
      tools,
      currentTurn: {
        content: "Inspect the repo status.",
        volatileContext: {
          timestamp: "2026-12-27T18:00:00Z",
          workspaceDelta: "2 files modified",
          newlyActivatedSkills: ["effect-ts-patterns"],
          pausedGoalReminder: "Finish Wave 2",
          environmentUpdate: "branch=wave2",
          extraLines: ["note: dry-run"],
        },
      },
    });

    expect(turn1.systemPrompt).toBe(STATIC_SYSTEM);
    expect(turn1.tools).toBe(tools);
    expect(turn1.stableMessageCount).toBe(0);
    expect(turn1.kernelMessages).toHaveLength(1);
    expect(turn1.messages).toHaveLength(1);
    expect(turn1.kernelMessages[0]!.role).toBe("user");
    expect(turn1.kernelMessages[0]!.sessionTurn).toBeUndefined();
    expect(turn1.volatileTailText).toContain("Timestamp: 2026-12-27T18:00:00Z");
    expect(turn1.volatileTailText).toContain("Workspace delta: 2 files modified");
    expect(turn1.volatileTailText).toContain("Newly activated skills: effect-ts-patterns");
    expect(turn1.volatileTailText).toContain("Paused goal reminder: Finish Wave 2");
    expect(turn1.volatileTailText).toContain("Environment update: branch=wave2");
    expect(turn1.volatileTailText).toContain("note: dry-run");
    expect(String(turn1.kernelMessages[0]!.content)).toContain("Inspect the repo status.");
    expect(String(turn1.kernelMessages[0]!.content)).toContain("[Turn context]");
  });

  it("preserves byte-identical append-only prefix across turns 2..4 on frontier tier", () => {
    const bigPayload = (label: string) =>
      Array.from({ length: 80 }, (_, i) => `${label} line ${i}: ${"x".repeat(30)}`).join("\n");

    const t1: SessionEntry[] = [
      mkTurn("e1", null, "user", "Check report 1", 10),
      mkToolCall("e2", "e1", "c1", "file-read", { path: "r1.txt" }, 11, "Reading r1"),
      mkToolResult("e3", "e2", "c1", "file-read", bigPayload("R1"), 12),
      mkTurn("e4", "e3", "assistant", "Report 1 complete.", 13, { groundedIds: ["peer_8ce637ab97314e61"] }),
    ];
    const t2: SessionEntry[] = [
      ...t1,
      mkTurn("e5", "e4", "user", "Check report 2", 20),
      mkToolCall("e6", "e5", "c2", "file-read", { path: "r2.txt" }, 21),
      mkToolResult("e7", "e6", "c2", "file-read", bigPayload("R2"), 22),
      mkTurn("e8", "e7", "assistant", "Report 2 complete.", 23),
    ];
    const t3: SessionEntry[] = [
      ...t2,
      mkTurn("e9", "e8", "user", "Check report 3", 30),
      mkToolCall("e10", "e9", "c3", "file-read", { path: "r3.txt" }, 31),
      mkToolResult("e11", "e10", "c3", "file-read", bigPayload("R3"), 32),
      mkTurn("e12", "e11", "assistant", "Report 3 complete.", 33),
    ];

    const p2 = projectSession({
      entries: t1,
      staticSystemPrompt: STATIC_SYSTEM,
      currentTurn: { content: "Check report 2", volatileContext: { timestamp: 20 } },
      policy: { tier: "frontier", keepRecentToolResults: 2, spilloverMinChars: 400 },
    });
    const p3 = projectSession({
      entries: t2,
      staticSystemPrompt: STATIC_SYSTEM,
      currentTurn: { content: "Check report 3", volatileContext: { timestamp: 30 } },
      policy: { tier: "frontier", keepRecentToolResults: 2, spilloverMinChars: 400 },
    });
    const p4 = projectSession({
      entries: t3,
      staticSystemPrompt: STATIC_SYSTEM,
      currentTurn: { content: "Summarize all", volatileContext: { timestamp: 40 } },
      policy: { tier: "frontier", keepRecentToolResults: 2, spilloverMinChars: 400 },
    });

    expect(p2.stableMessageCount).toBe(4);
    expect(p3.stableMessageCount).toBe(8);
    expect(p4.stableMessageCount).toBe(12);

    // Frontier preserveCachedPrefix keeps prior turns byte-identical!
    expect(p3.messages.slice(0, p2.stableMessageCount)).toEqual(p2.messages.slice(0, p2.stableMessageCount));
    expect(p4.messages.slice(0, p3.stableMessageCount)).toEqual(p3.messages.slice(0, p3.stableMessageCount));
    expect(p4.systemPrompt).toBe(p2.systemPrompt);
    expect(p4.spillovers).toHaveLength(0);
  });

  it("groups consecutive tool_call entries into one assistant turn, ignores session_snapshot, and carries groundedIds", () => {
    const entries: SessionEntry[] = [
      mkTurn("e1", null, "user", "Fetch both files", 1),
      mkSnapshot("e2", "e1", 2),
      mkToolCall("e3", "e2", "c1", "file-read", { path: "a.txt" }, 3, "Reading a"),
      mkToolCall("e4", "e3", "c2", "file-read", { path: "b.txt" }, 4, "Reading b"),
      mkToolResult("e5", "e4", "c1", "file-read", "alpha", 5),
      mkToolResult("e6", "e5", "c2", "file-read", "beta", 6),
      mkTurn("e7", "e6", "assistant", "Done reading.", 7, { groundedIds: ["peer_8ce637ab97314e61"] }),
      mkSnapshot("e8", "e7", 8),
    ];

    const res = projectSession({
      entries,
      staticSystemPrompt: STATIC_SYSTEM,
      currentTurn: { content: "Next step?" },
    });

    expect(res.stableMessageCount).toBe(5);
    expect(res.kernelMessages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool_result",
      "tool_result",
      "assistant",
      "user",
    ]);

    const toolCallMsg = res.kernelMessages[1]!;
    expect(toolCallMsg.role).toBe("assistant");
    if (toolCallMsg.role === "assistant") {
      expect(toolCallMsg.toolCalls).toEqual([
        { id: "c1", name: "file-read", arguments: { path: "a.txt" } },
        { id: "c2", name: "file-read", arguments: { path: "b.txt" } },
      ]);
      expect(toolCallMsg.content).toBe("Reading a\nReading b");
      expect(toolCallMsg.sessionTurn).toBe(true);
    }

    const finalAssistant = res.kernelMessages[4]!;
    expect(finalAssistant.role).toBe("assistant");
    if (finalAssistant.role === "assistant") {
      expect(finalAssistant.groundedIds).toEqual(["peer_8ce637ab97314e61"]);
      expect(finalAssistant.sessionTurn).toBe(true);
    }

    expect(res.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "assistant",
      "user",
    ]);
  });

  it("supports fork replay via headEntryId", () => {
    const entries: SessionEntry[] = [
      mkTurn("e1", null, "user", "Root question", 1),
      mkTurn("e2a", "e1", "assistant", "Branch A answer", 2),
      mkTurn("e2b", "e1", "assistant", "Branch B answer", 3),
      mkTurn("e3a", "e2a", "user", "Branch A follow-up", 4),
    ];

    const branchA = projectSession({
      entries,
      headEntryId: "e3a",
      staticSystemPrompt: STATIC_SYSTEM,
    });
    const branchB = projectSession({
      entries,
      headEntryId: "e2b",
      staticSystemPrompt: STATIC_SYSTEM,
    });

    expect(branchA.kernelMessages.map((m) => m.content)).toEqual([
      "Root question",
      "Branch A answer",
      "Branch A follow-up",
    ]);
    expect(branchB.kernelMessages.map((m) => m.content)).toEqual([
      "Root question",
      "Branch B answer",
    ]);
  });
});

describe("SessionProjector: compact_boundary and buildCompactBoundaryEntry", () => {
  it("buildCompactBoundaryEntry produces a clean entry free of embedded history blobs", () => {
    const contaminatedPinned = Object.assign(
      {
        goal: "Ship Wave 2",
        touchedPaths: ["packages/reasoning/src/assembly/session-projector.ts"],
        pinnedIds: ["peer_8ce637ab97314e61"],
        unresolvedApprovals: ["gate_01"],
        unresolvedErrors: ["timeout on step 2"],
      },
      { replacement_history: [{ role: "user", content: "leak" }] },
    );

    const boundary = buildCompactBoundaryEntry({
      sessionId: SESSION_ID,
      parentEntryId: "e4",
      compactedUpToEntryId: "e4",
      compactedCount: 4,
      summary: "Completed initial schema scan.",
      pinnedState: contaminatedPinned,
      tokensBefore: 12000,
      tokensAfter: 450,
      timestamp: 100,
    });

    expect(boundary.kind).toBe("compact_boundary");
    expect(hasEmbeddedHistoryBlob(boundary)).toBe(false);
    expect(boundary.pinnedState).toEqual({
      goal: "Ship Wave 2",
      touchedPaths: ["packages/reasoning/src/assembly/session-projector.ts"],
      pinnedIds: ["peer_8ce637ab97314e61"],
      unresolvedApprovals: ["gate_01"],
      unresolvedErrors: ["timeout on step 2"],
    });
  });

  it("slices strictly from the latest compact_boundary forward and renders structured pinnedState", () => {
    const boundary1: CompactBoundarySessionEntry = buildCompactBoundaryEntry({
      entryId: "b1",
      sessionId: SESSION_ID,
      parentEntryId: "e2",
      compactedUpToEntryId: "e2",
      compactedCount: 2,
      summary: "Old summary should be superseded",
      timestamp: 20,
    });
    const boundary2: CompactBoundarySessionEntry = buildCompactBoundaryEntry({
      entryId: "b2",
      sessionId: SESSION_ID,
      parentEntryId: "e3",
      compactedUpToEntryId: "e3",
      compactedCount: 4,
      summary: "Latest summary of prior work.",
      pinnedState: {
        goal: "Verify durable session",
        touchedPaths: ["src/a.ts", "src/b.ts"],
        pinnedIds: ["peer_8ce637ab97314e61"],
        unresolvedApprovals: ["appr_7"],
        unresolvedErrors: ["ECONNREFUSED"],
      },
      timestamp: 40,
    });

    const entries: SessionEntry[] = [
      mkTurn("e1", null, "user", "Ancient turn 1", 10),
      mkTurn("e2", "e1", "assistant", "Ancient reply 1", 15),
      boundary1,
      mkTurn("e3", "b1", "user", "Middle turn before latest boundary", 30),
      boundary2,
      mkTurn("e4", "b2", "user", "Post-boundary question", 50),
      mkTurn("e5", "e4", "assistant", "Post-boundary answer", 60),
    ];

    const res = projectSession({
      entries,
      staticSystemPrompt: STATIC_SYSTEM,
      currentTurn: { content: "Live question" },
    });

    expect(res.activeBoundaryEntryId).toBe("b2");
    expect(res.stableMessageCount).toBe(3);
    expect(res.kernelMessages).toHaveLength(4);
    const boundaryText = String(res.kernelMessages[0]!.content);
    expect(boundaryText).toContain("Latest summary of prior work.");
    expect(boundaryText).toContain("Goal: Verify durable session");
    expect(boundaryText).toContain("Touched paths: src/a.ts, src/b.ts");
    expect(boundaryText).toContain("Pinned IDs: peer_8ce637ab97314e61");
    expect(boundaryText).toContain("Unresolved approvals: appr_7");
    expect(boundaryText).toContain("Unresolved errors: ECONNREFUSED");
    expect(boundaryText).not.toContain("Ancient turn 1");
    expect(boundaryText).not.toContain("Old summary should be superseded");
    expect(res.kernelMessages[1]!.content).toBe("Post-boundary question");
    expect(res.kernelMessages[2]!.content).toBe("Post-boundary answer");
    expect(res.kernelMessages[3]!.content).toBe("Live question");
  });
});

describe("SessionProjector: spillover previews and dual-tier compaction", () => {
  it("spills older large tool_results on local tier to disk + head/tail preview while keeping assistant tool_calls and recent results verbatim", () => {
    const baseDir = mkdtempSync(join(tmpdir(), "rax-session-spill-"));
    tempDirs.push(baseDir);

    const oldLarge = `OLD_HEAD_MARKER\n${"middle-payload-line\n".repeat(120)}OLD_TAIL_MARKER`;
    const recentLarge = `RECENT_HEAD_MARKER\n${"recent-payload-line\n".repeat(120)}RECENT_TAIL_MARKER`;

    const entries: SessionEntry[] = [
      mkTurn("e1", null, "user", "Read first", 1),
      mkToolCall("e2", "e1", "c1", "file-read", { path: "old.log" }, 2),
      mkToolResult("e3", "e2", "c1", "file-read", oldLarge, 3, { runId: "run_spill_1" }),
      mkTurn("e4", "e3", "assistant", "Read old.log", 4),
      mkTurn("e5", "e4", "user", "Read second", 5),
      mkToolCall("e6", "e5", "c2", "file-read", { path: "new.log" }, 6),
      mkToolResult("e7", "e6", "c2", "file-read", recentLarge, 7, { runId: "run_spill_2" }),
      mkTurn("e8", "e7", "assistant", "Read new.log", 8),
    ];

    const res = projectSession({
      entries,
      staticSystemPrompt: STATIC_SYSTEM,
      policy: {
        tier: "local",
        keepRecentToolResults: 1,
        spilloverMinChars: 500,
        spilloverPreviewChars: 120,
        spilloverTarget: { baseDir },
      },
    });

    expect(res.spillovers).toHaveLength(1);
    expect(res.spillovers[0]!.callId).toBe("c1");
    expect(res.spillovers[0]!.toolName).toBe("file-read");
    expect(res.spillovers[0]!.rawChars).toBe(oldLarge.length);
    expect(res.spillovers[0]!.path).toBe(".rax/runs/run_spill_1/obs/0.txt");

    // Disk file holds full verbatim payload
    const diskContent = readFileSync(join(baseDir, res.spillovers[0]!.path!), "utf8");
    expect(diskContent).toBe(oldLarge);

    // Assistant tool_call names & args remain intact
    const call1 = res.kernelMessages[1]!;
    expect(call1.role).toBe("assistant");
    if (call1.role === "assistant") {
      expect(call1.toolCalls).toEqual([{ id: "c1", name: "file-read", arguments: { path: "old.log" } }]);
    }

    // Older tool_result became preview + restore pointer; recent stayed verbatim
    const spilledMsg = res.kernelMessages[2]!;
    expect(spilledMsg.role).toBe("tool_result");
    expect(String(spilledMsg.content)).toContain("OLD_HEAD_MARKER");
    expect(String(spilledMsg.content)).toContain("OLD_TAIL_MARKER");
    expect(String(spilledMsg.content)).toContain("restore: .rax/runs/run_spill_1/obs/0.txt");
    expect(String(spilledMsg.content).length).toBeLessThan(oldLarge.length);

    const recentMsg = res.kernelMessages[6]!;
    expect(recentMsg.role).toBe("tool_result");
    expect(recentMsg.content).toBe(recentLarge);
  });

  it("reuses pre-recorded spilloverPath deterministically even when preserveCachedPrefix is true", () => {
    const large = `HEAD_A\n${"line\n".repeat(300)}TAIL_Z`;
    const entries: SessionEntry[] = [
      mkTurn("e1", null, "user", "Scan", 1),
      mkToolCall("e2", "e1", "c1", "grep", { q: "x" }, 2),
      mkToolResult("e3", "e2", "c1", "grep", large, 3, {
        spilloverPath: ".rax/runs/r1/obs/0.txt",
      }),
      mkTurn("e4", "e3", "assistant", "Found", 4),
    ];

    const res = projectSession({
      entries,
      staticSystemPrompt: STATIC_SYSTEM,
      policy: {
        tier: "frontier",
        preserveCachedPrefix: true,
        keepRecentToolResults: 0,
        spilloverMinChars: 200,
        spilloverPreviewChars: 60,
      },
    });

    expect(res.spillovers).toEqual([
      { callId: "c1", toolName: "grep", rawChars: large.length, path: ".rax/runs/r1/obs/0.txt" },
    ]);
    expect(String(res.kernelMessages[2]!.content)).toContain("restore: .rax/runs/r1/obs/0.txt");
  });

  it("evaluates dual-tier compaction thresholds: ~70% local vs 78% mid vs 85% frontier", () => {
    const localBelow = evaluateSessionCompaction({ estimatedTokens: 22_000, numCtx: 32_768, tier: "local" });
    expect(localBelow.recommended).toBe(false);
    expect(localBelow.threshold).toBe(0.7);
    expect(localBelow.strategy).toBe("compact-early");

    const localAbove = evaluateSessionCompaction({ estimatedTokens: 23_000, numCtx: 32_768, tier: "local" });
    expect(localAbove.recommended).toBe(true);
    expect(localAbove.reason).toContain("compact-early");

    const midAbove = evaluateSessionCompaction({ estimatedTokens: 52_000, numCtx: 65_536, tier: "mid" });
    expect(midAbove.recommended).toBe(true);
    expect(midAbove.threshold).toBe(0.78);
    expect(midAbove.strategy).toBe("balanced");

    const frontierMidUtil = evaluateSessionCompaction({ estimatedTokens: 150_000, numCtx: 200_000, tier: "frontier" });
    expect(frontierMidUtil.recommended).toBe(false);
    expect(frontierMidUtil.threshold).toBe(0.85);
    expect(frontierMidUtil.strategy).toBe("prefix-cache-and-spillover-first");

    const frontierHigh = evaluateSessionCompaction({ estimatedTokens: 175_000, numCtx: 200_000, tier: "frontier" });
    expect(frontierHigh.recommended).toBe(true);
    expect(frontierHigh.reason).toContain("prefix-cache-and-spillover-first");

    const projector = new SessionProjector({ tier: "frontier", numCtx: 200_000 });
    expect(projector.evaluateCompaction({ estimatedTokens: 180_000 }).recommended).toBe(true);
  });
});

describe("Structured multi-turn assembly: fromKernelState -> project()", () => {
  it("preserves chronological order across carried session turns and the live turn goal", () => {
    const entries: SessionEntry[] = [
      mkTurn("e1", null, "user", "Turn 1: check config", 1),
      mkToolCall("e2", "e1", "c1", "file-read", { path: "cfg.json" }, 2),
      mkToolResult("e3", "e2", "c1", "file-read", '{"port":3000}', 3),
      mkTurn("e4", "e3", "assistant", "The port is 3000.", 4),
    ];

    const projected = projectSession({
      entries,
      staticSystemPrompt: STATIC_SYSTEM,
      currentTurn: { content: "Turn 2: now check health" },
    });

    const state = makeKernelState({
      messages: [
        ...projected.kernelMessages,
        {
          role: "assistant",
          content: "Checking health now",
          toolCalls: [{ id: "c2", name: "http-get", arguments: { url: "http://localhost:3000/health" } }],
        },
        {
          role: "tool_result",
          toolCallId: "c2",
          toolName: "http-get",
          content: '{"status":"ok"}',
        },
      ],
    });

    const asm = fromKernelState(
      state,
      CONTEXT_PROFILES.frontier,
      { system: STATIC_SYSTEM },
      { schemas: [] },
      "Turn 2: now check health",
    );
    const out = project(asm);

    // G7: the turn goal rides in the trailing request-only message, not the system prompt.
    expect(out.request.systemPrompt).not.toContain("Goal:");
    expect(out.request.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool_result",
      "assistant",
      "user",
      "assistant",
      "tool_result",
      "user",
    ]);
    expect(out.request.messages.at(-1)!.content).toContain("Goal: Turn 2: now check health");
    expect(out.request.messages[0]!.content).toBe("Turn 1: check config");
    expect(out.request.messages[3]!.content).toBe("The port is 3000.");
    expect(out.request.messages[4]!.content).toBe("Turn 2: now check health");
    expect(out.request.messages[6]!.toolCallId).toBe("c2");
  });

  it("keeps single-turn runs (without sessionTurn) byte-identical", () => {
    const state = makeKernelState({
      messages: [
        { role: "user", content: "Single turn goal" },
        {
          role: "assistant",
          content: "Calling tool",
          toolCalls: [{ id: "c1", name: "file-read", arguments: { path: "a.txt" } }],
        },
        { role: "tool_result", toolCallId: "c1", toolName: "file-read", content: "hello" },
      ],
    });

    const out = project(
      fromKernelState(
        state,
        CONTEXT_PROFILES.mid,
        { system: STATIC_SYSTEM },
        { schemas: [] },
        "Single turn goal",
      ),
    );

    // The trailing "user" is the request-only tail (Goal line); the persisted thread is unchanged.
    expect(out.request.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool_result", "user"]);
    expect(out.request.messages[0]!.content).toBe("Single turn goal");
    expect(out.request.messages[1]!.content).toBe("");
    expect(out.request.messages[2]!.content).toBe("hello");
  });

  it("never re-spills recall tool_result entries even when older and above spilloverMinChars", () => {
    const recallPayload = `[recall "_tool_result_3": 16000 chars; showing chars 0-8000 of 16000]\n${"R".repeat(8000)}`;
    const entries: SessionEntry[] = [
      mkTurn("e1", null, "user", "Read _tool_result_3", 1),
      {
        entryId: "e2",
        parentEntryId: "e1",
        sessionId: SESSION_ID,
        timestamp: 2,
        kind: "tool_call",
        toolCallId: "tc-r1",
        toolName: "recall",
        arguments: { key: "_tool_result_3", full: true },
      },
      {
        entryId: "e3",
        parentEntryId: "e2",
        sessionId: SESSION_ID,
        timestamp: 3,
        kind: "tool_result",
        toolCallId: "tc-r1",
        toolName: "recall",
        content: recallPayload,
        rawChars: recallPayload.length,
      },
      {
        entryId: "e4",
        parentEntryId: "e3",
        sessionId: SESSION_ID,
        timestamp: 4,
        kind: "tool_call",
        toolCallId: "tc-2",
        toolName: "web-search",
        arguments: { q: "follow up" },
      },
      {
        entryId: "e5",
        parentEntryId: "e4",
        sessionId: SESSION_ID,
        timestamp: 5,
        kind: "tool_result",
        toolCallId: "tc-2",
        toolName: "web-search",
        content: "short follow-up",
      },
    ];
    const projected = projectSession({
      entries,
      staticSystemPrompt: STATIC_SYSTEM,
      tools: [],
      options: {
        keepRecentToolResults: 1,
        spilloverMinChars: 2000,
        preserveCachedPrefix: false,
      },
    });
    const recallMsg = projected.kernelMessages.find(
      (m) => m.role === "tool_result" && m.toolName === "recall",
    );
    expect(recallMsg).toBeDefined();
    expect(recallMsg!.content).toBe(recallPayload);
    expect(String(recallMsg!.content)).not.toContain("[tool_result spillover:");
    expect(projected.spillovers.some((s) => s.toolName === "recall")).toBe(false);
  });
});
