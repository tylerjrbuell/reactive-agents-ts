import { describe, expect, it } from "bun:test";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";
import { openDatabase } from "../db/schema.js";
import { appendChatTurn, COMPACTED_USER_MARKER, getChatTurns, type StoredContext } from "../db/chat-queries.js";
import { ChatSessionService } from "../services/chat-session-service.js";
import { COMPACTION_SECTIONS, UNSTRUCTURED_SUMMARY_HEADING } from "../services/compaction-summary.js";
import { TurnTraceRecorder } from "../services/chat-turn-trace.js";

const STRUCTURED = COMPACTION_SECTIONS.map((s) => `## ${s}\nNone.`).join("\n\n");

function setup(summary: string) {
  const path = tmpDbPath("compact-ctx");
  const db = openDatabase(path);
  const svc = new ChatSessionService(db, { summarize: async () => summary });
  return { db, svc, cleanup: () => (db.close(), rmDbFiles(path)) };
}

/** Three exchanges; the assistant reply of each carries a reading when `window` is given. */
async function seeded(svc: ChatSessionService, db: ReturnType<typeof openDatabase>, window?: number) {
  const sessionId = await svc.createSession({ agentConfig: { provider: "test", model: "m" }, name: "Src" });
  for (let i = 1; i <= 3; i++) {
    appendChatTurn(db, { sessionId, role: "user", content: `question ${i} ` + "p".repeat(300), tokensUsed: 0 });
    const context: StoredContext | undefined =
      window === undefined ? undefined : { tokensUsed: 4000 + i, windowTokens: window, utilizationPct: 50, level: "medium" };
    appendChatTurn(db, { sessionId, role: "assistant", content: `answer ${i} ` + "a".repeat(300), tokensUsed: 3, ...(context ? { context } : {}) });
  }
  return sessionId;
}

describe("default compaction anchors after the last message", () => {
  it("collapses a 1-exchange chat: marker + summary are the only rows, estimate stored", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const id = await svc.createSession({ agentConfig: { provider: "test", model: "m" }, name: "One" });
      appendChatTurn(db, { sessionId: id, role: "user", content: "q " + "p".repeat(300), tokensUsed: 0 });
      appendChatTurn(db, { sessionId: id, role: "assistant", content: "a " + "a".repeat(300), tokensUsed: 3, context: { tokensUsed: 5000, windowTokens: 8000, utilizationPct: 62, level: "high" } });
      const out = await svc.compact(id);
      expect(out.compacted).toBe(2);
      const turns = getChatTurns(db, id);
      expect(turns.map((t) => t.content)).toEqual([COMPACTED_USER_MARKER, STRUCTURED]);
      expect(turns[1]?.context).toEqual(out.context);
      expect(out.context?.estimated).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("collapses a 3-exchange chat entirely: the last rows are the marker and the summary", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const id = await seeded(svc, db, 8000);
      await svc.compact(id);
      expect(getChatTurns(db, id).map((t) => t.content)).toEqual([COMPACTED_USER_MARKER, STRUCTURED]);
    } finally {
      cleanup();
    }
  });

  it("still honours an explicit keepLast", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const id = await seeded(svc, db, 8000);
      await svc.compact(id, { keepLast: 1 });
      expect(getChatTurns(db, id).map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
    } finally {
      cleanup();
    }
  });

  it("is a no-op on an empty session and on an already-compacted one", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const empty = await svc.createSession({ agentConfig: { provider: "test", model: "m" }, name: "Empty" });
      expect((await svc.compact(empty)).compacted).toBe(0);
      const id = await seeded(svc, db, 8000);
      await svc.compact(id);
      const again = await svc.compact(id);
      expect(again).toEqual({ collapsed: 0, compacted: 0, summary: "" });
      expect(getChatTurns(db, id).length).toBe(2);
    } finally {
      cleanup();
    }
  });
});

describe("compaction carries a fresh context estimate", () => {
  it("returns the estimate and persists it on the summary row, with stale readings cleared from kept rows", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const id = await seeded(svc, db, 8000);
      const out = await svc.compact(id, { keepLast: 1 });
      expect(out.context?.estimated).toBe(true);
      expect(out.context?.tokensUsed).toBeGreaterThan(0);
      expect(out.context?.windowTokens).toBe(8000);
      expect(out.context?.utilizationPct).toBe(Math.round(((out.context?.tokensUsed ?? 0) / 8000) * 100));

      const turns = getChatTurns(db, id);
      // marker, summary, kept question, kept answer
      expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(turns[1]?.context).toEqual(out.context);
      expect(turns[2]?.context).toBeUndefined();
      expect(turns[3]?.context).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it("estimates without a window when the session has no prior reading (tokens only)", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const id = await seeded(svc, db, undefined);
      const out = await svc.compact(id, { keepLast: 1 });
      expect(out.context?.estimated).toBe(true);
      expect(out.context?.tokensUsed).toBeGreaterThan(0);
      expect(out.context?.windowTokens).toBeUndefined();
      expect(out.context?.utilizationPct).toBeUndefined();
      expect(getChatTurns(db, id)[1]?.context?.tokensUsed).toBe(out.context?.tokensUsed);
    } finally {
      cleanup();
    }
  });
});

describe("compaction summary structure", () => {
  it("keeps a structured summary as returned", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const id = await seeded(svc, db, 8000);
      const out = await svc.compact(id, { keepLast: 1 });
      expect(out.summary).toBe(STRUCTURED);
      expect(getChatTurns(db, id)[1]?.content).toBe(STRUCTURED);
    } finally {
      cleanup();
    }
  });

  it("wraps an unstructured summary under the fallback heading instead of failing", async () => {
    const { db, svc, cleanup } = setup("They discussed the importer.");
    try {
      const id = await seeded(svc, db, 8000);
      const out = await svc.compact(id, { keepLast: 1 });
      expect(out.summary).toBe(`${UNSTRUCTURED_SUMMARY_HEADING}\n\nThey discussed the importer.`);
      expect(getChatTurns(db, id)[1]?.content).toBe(out.summary);
    } finally {
      cleanup();
    }
  });

  it("still refuses an empty summary and leaves history unchanged", async () => {
    const { db, svc, cleanup } = setup("   ");
    try {
      const id = await seeded(svc, db, 8000);
      const before = getChatTurns(db, id).length;
      await expect(svc.compact(id, { keepLast: 1 })).rejects.toThrow("History is unchanged");
      expect(getChatTurns(db, id).length).toBe(before);
    } finally {
      cleanup();
    }
  });
});

describe("compaction token savings persistence", () => {
  it("persists before/after token counts and count on the COMPACTED_USER_MARKER row for manual /compact", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const id = await seeded(svc, db, 8000);
      const out = await svc.compact(id, { keepLast: 1 });
      expect(out.compaction).toBeDefined();
      expect(out.compaction?.tokensBefore).toBe(4003);
      expect(out.compaction?.tokensAfter).toBe(out.context?.tokensUsed);
      expect(out.compaction?.count).toBe(4);

      const turns = getChatTurns(db, id);
      expect(turns[0]?.content).toBe(COMPACTED_USER_MARKER);
      expect(turns[0]?.trace?.compaction).toEqual(out.compaction);
    } finally {
      cleanup();
    }
  });

  it("estimates tokensBefore from transcript text when no prior context reading exists", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const id = await seeded(svc, db, undefined);
      const out = await svc.compact(id, { keepLast: 1 });
      expect(out.compaction?.tokensBefore).toBeGreaterThan(out.compaction?.tokensAfter ?? 0);
      expect(out.compaction?.tokensAfter).toBe(out.context?.tokensUsed);
      expect(getChatTurns(db, id)[0]?.trace?.compaction).toEqual(out.compaction);
    } finally {
      cleanup();
    }
  });

  it("TurnTraceRecorder persists in-turn compaction token savings and reloads via getChatTurns", async () => {
    const { db, svc, cleanup } = setup(STRUCTURED);
    try {
      const sessionId = await svc.createSession({ agentConfig: { provider: "test", model: "m" }, name: "InTurn" });
      const rec = new TurnTraceRecorder();
      rec.record({ _tag: "ContextPressure", tokensUsed: 210_700, tokensAvailable: 45_300, utilizationPct: 82, level: "high" });
      rec.record({
        _tag: "LedgerEntry",
        seq: 12,
        entry: { kind: "compaction-marker", iteration: 4, droppedRefs: ["r1", "r2", "r3"], reason: "recency-window overflow" },
      });
      rec.record({ _tag: "ContextPressure", tokensUsed: 16_800, tokensAvailable: 239_200, utilizationPct: 7, level: "low" });
      rec.record({ _tag: "TextDelta", text: "Continuing cleanly." });
      rec.record({ _tag: "StreamCompleted", output: "Continuing cleanly.", metadata: { duration: 100, cost: 0, tokensUsed: 16_900, stepsCount: 4, iterations: 4 } });

      const trace = rec.finish();
      expect(trace?.compaction).toEqual({
        tokensBefore: 210_700,
        tokensAfter: 16_800,
        count: 3,
        iteration: 4,
        reason: "recency-window overflow",
      });

      appendChatTurn(db, { sessionId, role: "assistant", content: "Continuing cleanly.", tokensUsed: 16_900, ...(trace ? { trace } : {}) });
      const reloaded = getChatTurns(db, sessionId);
      expect(reloaded[0]?.trace?.compaction).toEqual({
        tokensBefore: 210_700,
        tokensAfter: 16_800,
        count: 3,
        iteration: 4,
        reason: "recency-window overflow",
      });
    } finally {
      cleanup();
    }
  });

  it("TurnTraceRecorder falls back to TokenUsage.tokensIn when no post-compaction ContextPressure arrives", () => {
    const rec = new TurnTraceRecorder();
    rec.record({ _tag: "TokenUsage", callId: "c1", tokensIn: 120_000, tokensOut: 400, tokensTotal: 120_400, estimated: false, model: "m", provider: "p", durationMs: 50 });
    rec.record({
      _tag: "LedgerEntry",
      seq: 20,
      entry: { kind: "compaction-marker", iteration: 2, droppedRefs: ["r1"] },
    });
    rec.record({ _tag: "TokenUsage", callId: "c2", tokensIn: 14_500, tokensOut: 200, tokensTotal: 14_700, estimated: false, model: "m", provider: "p", durationMs: 50 });
    const trace = rec.finish();
    expect(trace?.compaction).toEqual({
      tokensBefore: 120_000,
      tokensAfter: 14_500,
      count: 1,
      iteration: 2,
    });
  });
});
