import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  SessionEntryId,
  generateSessionEntryId,
  SessionEntryKindSchema,
  SessionSnapshotSchema,
  CompactBoundarySessionEntrySchema,
  SessionEntrySchema,
  SessionCacheTelemetrySchema,
  emptySessionSnapshot,
  computeSessionCacheTelemetry,
  extractSessionEntryChain,
  hasEmbeddedHistoryBlob,
  type SessionEntry,
  type TurnSessionEntry,
  type ToolCallSessionEntry,
  type ToolResultSessionEntry,
  type CompactBoundarySessionEntry,
  type SessionSnapshotEntry,
  type SessionSnapshot,
} from "../../index.js";

const makeTurn = (
  overrides: Partial<TurnSessionEntry> & {
    readonly entryId: string;
    readonly parentEntryId: string | null;
  },
): TurnSessionEntry => ({
  kind: "turn",
  sessionId: "sess_1",
  timestamp: 1_700_000_000_000,
  role: "user",
  content: "hello",
  ...overrides,
});

describe("SessionEntryId & SessionEntryKindSchema", () => {
  test("generateSessionEntryId produces unique se_-prefixed sortable ids", () => {
    const a = generateSessionEntryId();
    const b = generateSessionEntryId();
    expect(a.startsWith("se_")).toBe(true);
    expect(b.startsWith("se_")).toBe(true);
    expect(a).not.toBe(b);
    expect(Schema.decodeUnknownSync(SessionEntryId)(a)).toBe(a);
  });

  test("SessionEntryKindSchema accepts all 5 canonical kinds and rejects unknown", () => {
    const kinds = [
      "turn",
      "tool_call",
      "tool_result",
      "compact_boundary",
      "session_snapshot",
    ] as const;
    for (const kind of kinds) {
      expect(Schema.decodeUnknownSync(SessionEntryKindSchema)(kind)).toBe(kind);
    }
    expect(() =>
      Schema.decodeUnknownSync(SessionEntryKindSchema)("legacy_message"),
    ).toThrow();
  });
});

describe("SessionEntrySchema encode/decode for all 5 kinds", () => {
  const userTurn: TurnSessionEntry = {
    entryId: "se_01",
    parentEntryId: null,
    sessionId: "sess_1",
    runId: "run_1",
    timestamp: 1000,
    kind: "turn",
    role: "user",
    content: [
      { type: "text", text: "Inspect this screenshot" },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: "iVBORw0KGgo=",
        },
      },
    ],
  };

  const toolCall: ToolCallSessionEntry = {
    entryId: "se_02",
    parentEntryId: "se_01",
    sessionId: "sess_1",
    runId: "run_1",
    timestamp: 1010,
    kind: "tool_call",
    toolCallId: "tc_1",
    toolName: "file-read",
    arguments: { path: "packages/core/src/types/session.ts", limit: 100 },
    thought: "Need to inspect existing session types",
  };

  const toolResult: ToolResultSessionEntry = {
    entryId: "se_03",
    parentEntryId: "se_02",
    sessionId: "sess_1",
    runId: "run_1",
    timestamp: 1020,
    kind: "tool_result",
    toolCallId: "tc_1",
    toolName: "file-read",
    content: "export const SessionEntrySchema = ...",
    isError: false,
    storedKey: "scratch:tc_1",
    spilloverPath: "/tmp/spill/tc_1.txt",
    rawChars: 4096,
    groundedIds: ["GH-611", "item-349"],
  };

  const assistantTurn: TurnSessionEntry = {
    entryId: "se_04",
    parentEntryId: "se_03",
    sessionId: "sess_1",
    runId: "run_1",
    timestamp: 1030,
    kind: "turn",
    role: "assistant",
    content: "Done inspecting.",
    groundedIds: [],
    failed: false,
    inputTokens: 1200,
    outputTokens: 150,
    cacheReadTokens: 900,
    cacheCreationTokens: 300,
  };

  const compactBoundary: CompactBoundarySessionEntry = {
    entryId: "se_05",
    parentEntryId: "se_04",
    sessionId: "sess_1",
    timestamp: 1040,
    kind: "compact_boundary",
    summary: "User asked to inspect session types; file-read succeeded.",
    compactedUpToEntryId: "se_04",
    compactedCount: 4,
    pinnedState: {
      goal: "Implement durable ChatSession schemas",
      touchedPaths: ["packages/core/src/types/session.ts"],
      pinnedIds: ["GH-611", "item-349"],
      unresolvedApprovals: ["gate_7"],
      unresolvedErrors: [],
    },
    tokensBefore: 18_000,
    tokensAfter: 420,
  };

  const fullSnapshot: SessionSnapshot = {
    sessionId: "sess_1",
    activatedSkills: [
      {
        name: "effect-ts-patterns",
        contentHash: "sha256:abc123",
        activatedAt: 1005,
      },
    ],
    hydratedMcpServers: [
      {
        serverId: "mcp_github",
        serverName: "GitHub MCP",
        hydratedAt: 1006,
        lastUsedTurn: 2,
        toolCount: 14,
      },
    ],
    activeGrants: [
      {
        grantId: "grant_1",
        scope: "session",
        target: "path:/repo/packages/core/**",
        remainingCalls: 10,
        expiresAt: 2_000_000_000_000,
      },
    ],
    activeChildren: [
      {
        runId: "child_run_1",
        role: "verifier",
        status: "running",
        startedAt: 1015,
      },
    ],
    suspendedGoal: {
      goal: "Await approval for write",
      runId: "run_1",
      reason: "pending_decision_gate",
      gateId: "gate_7",
      pendingSummary: "Needs write approval on packages/core",
      suspendedAt: 1045,
    },
    updatedAt: 1050,
  };

  const snapshotEntry: SessionSnapshotEntry = {
    entryId: "se_06",
    parentEntryId: "se_05",
    sessionId: "sess_1",
    timestamp: 1050,
    kind: "session_snapshot",
    snapshot: fullSnapshot,
  };

  const allEntries: readonly SessionEntry[] = [
    userTurn,
    toolCall,
    toolResult,
    assistantTurn,
    compactBoundary,
    snapshotEntry,
  ];

  test("round-trips every SessionEntry variant through JSON encode/decode", () => {
    for (const entry of allEntries) {
      const encoded = Schema.encodeSync(SessionEntrySchema)(entry);
      const wire = JSON.parse(JSON.stringify(encoded));
      const decoded = Schema.decodeUnknownSync(SessionEntrySchema)(wire);
      expect(decoded).toEqual(entry);
    }
  });

  test("kind discriminator supports exhaustive switch", () => {
    const labels = allEntries.map((entry): string => {
      switch (entry.kind) {
        case "turn":
          return `turn:${entry.role}`;
        case "tool_call":
          return `call:${entry.toolName}`;
        case "tool_result":
          return `result:${entry.toolName}`;
        case "compact_boundary":
          return `compact:${entry.compactedCount}`;
        case "session_snapshot":
          return `snapshot:${entry.snapshot.activatedSkills.length}`;
        case "read_marker":
          return `read:${entry.lastReadSeq}`;
        case "branch_head":
          return "head";
        default: {
          const _exhaustive: never = entry;
          return _exhaustive;
        }
      }
    });
    expect(labels).toEqual([
      "turn:user",
      "call:file-read",
      "result:file-read",
      "turn:assistant",
      "compact:4",
      "snapshot:1",
    ]);
  });

  test("rejects invalid fields (blank ids, negative compactedCount, non-finite timestamp, unknown kind)", () => {
    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({
        ...userTurn,
        entryId: "   ",
      }),
    ).toThrow();

    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({
        ...compactBoundary,
        compactedCount: -1,
      }),
    ).toThrow();

    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({
        ...userTurn,
        timestamp: Number.POSITIVE_INFINITY,
      }),
    ).toThrow();

    expect(() =>
      Schema.decodeUnknownSync(SessionEntrySchema)({
        ...userTurn,
        kind: "unknown_kind",
      }),
    ).toThrow();

    expect(() =>
      Schema.decodeUnknownSync(SessionSnapshotSchema)({
        ...fullSnapshot,
        suspendedGoal: {
          ...fullSnapshot.suspendedGoal,
          reason: "not_a_real_reason",
        },
      }),
    ).toThrow();
  });
});

describe("compact_boundary embedded history blob protection", () => {
  const validCompactBoundary = {
    entryId: "se_compact_1",
    parentEntryId: "se_04",
    sessionId: "sess_1",
    timestamp: 2000,
    kind: "compact_boundary" as const,
    summary: "Compacted 12 earlier turns.",
    compactedUpToEntryId: "se_04",
    compactedCount: 12,
  };

  test("hasEmbeddedHistoryBlob returns false for clean compact_boundary and non-objects", () => {
    expect(hasEmbeddedHistoryBlob(validCompactBoundary)).toBe(false);
    expect(hasEmbeddedHistoryBlob(null)).toBe(false);
    expect(hasEmbeddedHistoryBlob(undefined)).toBe(false);
    expect(hasEmbeddedHistoryBlob("string")).toBe(false);
    expect(hasEmbeddedHistoryBlob([1, 2, 3])).toBe(false);
  });

  test("rejects every forbidden history blob key via both helper and schemas", () => {
    const forbiddenPayloads: readonly Record<string, unknown>[] = [
      { ...validCompactBoundary, replacement_history: [{ role: "user", content: "hi" }] },
      { ...validCompactBoundary, replacementHistory: [] },
      { ...validCompactBoundary, rawHistory: "serialized prior messages" },
      { ...validCompactBoundary, priorEntries: [makeTurn({ entryId: "se_1", parentEntryId: null })] },
      { ...validCompactBoundary, entries: [] },
      { ...validCompactBoundary, messages: [{ role: "assistant", content: "ok" }] },
      { ...validCompactBoundary, history: [] },
      {
        ...validCompactBoundary,
        archivedTurns: [makeTurn({ entryId: "se_1", parentEntryId: null })],
      },
      {
        ...validCompactBoundary,
        pinnedState: {
          goal: "keep going",
          rawHistory: "sneaky nested blob",
        },
      },
    ];

    for (const bad of forbiddenPayloads) {
      expect(hasEmbeddedHistoryBlob(bad)).toBe(true);
      expect(() =>
        Schema.decodeUnknownSync(CompactBoundarySessionEntrySchema)(bad),
      ).toThrow(/compact_boundary entries must not embed full prior history blobs/);
      expect(() =>
        Schema.decodeUnknownSync(SessionEntrySchema)(bad),
      ).toThrow(/compact_boundary entries must not embed full prior history blobs/);
    }
  });

  test("accepts compact_boundary with compactedCount = 0 and valid pinnedState", () => {
    const decoded = Schema.decodeUnknownSync(CompactBoundarySessionEntrySchema)({
      ...validCompactBoundary,
      compactedCount: 0,
      pinnedState: {
        goal: "Ship Wave 2",
        touchedPaths: ["packages/core/src/types/session.ts"],
        pinnedIds: ["item-349"],
      },
    });
    expect(decoded.compactedCount).toBe(0);
    expect(decoded.pinnedState?.pinnedIds).toEqual(["item-349"]);
  });
});

describe("SessionSnapshot defaults", () => {
  test("emptySessionSnapshot initializes empty sticky arrays and deterministic updatedAt", () => {
    const snap = emptySessionSnapshot("sess_42", 1_700_000_123_456);
    expect(snap).toEqual({
      sessionId: "sess_42",
      activatedSkills: [],
      hydratedMcpServers: [],
      activeGrants: [],
      activeChildren: [],
      updatedAt: 1_700_000_123_456,
    });
    expect(snap.suspendedGoal).toBeUndefined();
    expect(Schema.decodeUnknownSync(SessionSnapshotSchema)(snap)).toEqual(snap);
  });

  test("emptySessionSnapshot defaults updatedAt to a finite current epoch ms", () => {
    const before = Date.now();
    const snap = emptySessionSnapshot("sess_now");
    const after = Date.now();
    expect(Number.isFinite(snap.updatedAt)).toBe(true);
    expect(snap.updatedAt).toBeGreaterThanOrEqual(before);
    expect(snap.updatedAt).toBeLessThanOrEqual(after);
  });
});

describe("extractSessionEntryChain", () => {
  test("returns empty array for empty entries or unknown headEntryId", () => {
    expect(extractSessionEntryChain([])).toEqual([]);
    const e1 = makeTurn({ entryId: "e1", parentEntryId: null, timestamp: 100 });
    expect(extractSessionEntryChain([e1], "missing")).toEqual([]);
  });

  test("walks linear chain in chronological order regardless of input order", () => {
    const e1 = makeTurn({ entryId: "e1", parentEntryId: null, timestamp: 100 });
    const e2 = makeTurn({
      entryId: "e2",
      parentEntryId: "e1",
      role: "assistant",
      content: "hi",
      timestamp: 200,
    });
    const e3 = makeTurn({ entryId: "e3", parentEntryId: "e2", timestamp: 300 });

    const chain = extractSessionEntryChain([e3, e1, e2]);
    expect(chain.map((e) => e.entryId)).toEqual(["e1", "e2", "e3"]);
  });

  test("handles forked DAG lineage and explicit headEntryId selection", () => {
    const e1 = makeTurn({ entryId: "e1", parentEntryId: null, timestamp: 100 });
    const e2 = makeTurn({ entryId: "e2", parentEntryId: "e1", timestamp: 200 });
    const branchA = makeTurn({
      entryId: "e3a",
      parentEntryId: "e2",
      content: "branch A",
      timestamp: 300,
    });
    const branchB = makeTurn({
      entryId: "e3b",
      parentEntryId: "e2",
      content: "branch B",
      timestamp: 400,
    });
    const entries = [e1, e2, branchA, branchB];

    // Default picks latest leaf (branchB, timestamp 400)
    expect(extractSessionEntryChain(entries).map((e) => e.entryId)).toEqual([
      "e1",
      "e2",
      "e3b",
    ]);

    // Explicit fork head selects branchA lineage
    expect(
      extractSessionEntryChain(entries, "e3a").map((e) => e.entryId),
    ).toEqual(["e1", "e2", "e3a"]);

    // Explicit interior node returns prefix up to that node
    expect(
      extractSessionEntryChain(entries, "e2").map((e) => e.entryId),
    ).toEqual(["e1", "e2"]);
  });

  test("breaks timestamp ties among leaves in favor of later entry", () => {
    const e1 = makeTurn({ entryId: "e1", parentEntryId: null, timestamp: 100 });
    const a = makeTurn({ entryId: "a", parentEntryId: "e1", timestamp: 200 });
    const b = makeTurn({ entryId: "b", parentEntryId: "e1", timestamp: 200 });
    expect(extractSessionEntryChain([e1, a, b]).map((e) => e.entryId)).toEqual([
      "e1",
      "b",
    ]);
  });

  test("terminates safely on missing parent references and parent cycles", () => {
    const orphan = makeTurn({
      entryId: "e2",
      parentEntryId: "missing_root",
      timestamp: 200,
    });
    expect(extractSessionEntryChain([orphan]).map((e) => e.entryId)).toEqual([
      "e2",
    ]);

    const c1 = makeTurn({ entryId: "c1", parentEntryId: "c2", timestamp: 100 });
    const c2 = makeTurn({ entryId: "c2", parentEntryId: "c1", timestamp: 200 });
    expect(extractSessionEntryChain([c1, c2]).map((e) => e.entryId)).toEqual([
      "c1",
      "c2",
    ]);

    const selfLoop = makeTurn({
      entryId: "self",
      parentEntryId: "self",
      timestamp: 100,
    });
    expect(
      extractSessionEntryChain([selfLoop]).map((e) => e.entryId),
    ).toEqual(["self"]);
  });
});

describe("computeSessionCacheTelemetry", () => {
  test("returns zeroed telemetry with hitRate 0 on empty or user-only entries", () => {
    const empty = computeSessionCacheTelemetry([]);
    expect(empty).toEqual({
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      totalInputTokens: 0,
      turnsWithCacheHit: 0,
      totalTurns: 0,
      hitRate: 0,
    });
    expect(Schema.decodeUnknownSync(SessionCacheTelemetrySchema)(empty)).toEqual(
      empty,
    );

    const userOnly = computeSessionCacheTelemetry([
      makeTurn({ entryId: "u1", parentEntryId: null, role: "user" }),
    ]);
    expect(userOnly.totalTurns).toBe(0);
    expect(userOnly.hitRate).toBe(0);
  });

  test("aggregates token totals and cache hit rate across assistant turns only", () => {
    const entries: readonly SessionEntry[] = [
      makeTurn({ entryId: "e1", parentEntryId: null, role: "user" }),
      makeTurn({
        entryId: "e2",
        parentEntryId: "e1",
        role: "assistant",
        inputTokens: 1000,
        cacheCreationTokens: 800,
        cacheReadTokens: 0,
      }),
      {
        entryId: "e3",
        parentEntryId: "e2",
        sessionId: "sess_1",
        timestamp: 1020,
        kind: "tool_call",
        toolCallId: "tc_1",
        toolName: "read",
        arguments: {},
      },
      makeTurn({
        entryId: "e4",
        parentEntryId: "e3",
        role: "assistant",
        inputTokens: 1200,
        cacheReadTokens: 800,
        cacheCreationTokens: 100,
      }),
      makeTurn({
        entryId: "e5",
        parentEntryId: "e4",
        role: "assistant",
        inputTokens: 1500,
        cacheReadTokens: 900,
      }),
      makeTurn({
        entryId: "e6",
        parentEntryId: "e5",
        role: "assistant",
        // Missing token metrics (e.g., failed or uninstrumented turn)
        failed: true,
        error: "timeout",
      }),
    ];

    const telemetry = computeSessionCacheTelemetry(entries);
    expect(telemetry).toEqual({
      totalCacheReadTokens: 1700,
      totalCacheCreationTokens: 900,
      totalInputTokens: 3700,
      turnsWithCacheHit: 2,
      totalTurns: 4,
      hitRate: 0.5,
    });
    expect(
      Schema.decodeUnknownSync(SessionCacheTelemetrySchema)(telemetry),
    ).toEqual(telemetry);
  });
});
