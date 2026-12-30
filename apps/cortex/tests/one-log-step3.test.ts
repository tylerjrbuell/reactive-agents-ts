/**
 * One Log (G8) Step 3/4 read cutover: Cortex chat history, totals and the sidebar read
 * unconditionally from `session_entries` + `session_heads` with zero fallback to
 * `cortex_chat_turns`.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { openDatabase } from "../server/db/schema.js";
import {
  appendChatTurn,
  compactChatTurns,
  createChatSession,
  getChatSessionTotals,
  getChatTurns,
  listChatSessions,
  rewindChatTurns,
  type StoredContext,
} from "../server/db/chat-queries.js";
import { ensurePreOneLogBackup, markRead } from "../server/db/one-log-reads.js";
import { CortexDurableChatStore } from "../server/services/chat-durable-session.js";
import { forkChatSession } from "../server/services/chat-session-lifecycle.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath } from "../server/tests/helpers/tmp-db.js";

type Db = ReturnType<typeof openDatabase>;
const opened: Array<{ db: Db; path: string }> = [];

function freshDb(): { db: Db; path: string } {
  const path = tmpDbPath("one-log-3");
  const cell = { db: openDatabase(path), path };
  opened.push(cell);
  return cell;
}
afterAll(() => {
  for (const { db, path } of opened) {
    db.close();
    rmDbFiles(path);
  }
  rmTmpDirs();
});

const CONTEXT: StoredContext = { tokensUsed: 900, windowTokens: 8192, utilizationPct: 10.99, level: "low" };
const newSession = (db: Db, name = "chat"): string => createChatSession(db, { name, agentConfig: { provider: "test", model: "m" } });

function exchange(store: CortexDurableChatStore, db: Db, sessionId: string, n: number, durable = true): void {
  if (durable) {
    store.recordCompletedTurn(sessionId, {
      userContent: `question ${n}`, assistantContent: `answer ${n}`, runId: `run_${sessionId}_${n}`,
      inputTokens: 100 + n, outputTokens: 20 + n,
      toolCalls: [{ toolCallId: `tc_${n}`, toolName: "lookup", arguments: { q: n }, result: `found id_abcdef12${n}` }],
    });
  }
  appendChatTurn(db, { sessionId, role: "user", content: `question ${n}`, tokensUsed: 0 });
  appendChatTurn(db, {
    sessionId, role: "assistant", content: `answer ${n}`, tokensUsed: 120 + 2 * n, inputTokens: 100 + n, outputTokens: 20 + n,
    provider: "test", model: `model-${n % 2}`, costUsd: 0.0125 * n, costKnown: n !== 2, runId: `run_${sessionId}_${n}`,
    context: CONTEXT, toolsUsed: ["lookup"],
    trace: { reasoningSteps: [{ kind: "thought", content: `t${n}` } as never], toolCalls: [], strategy: "reactive", iterations: 2, durationMs: 40 + n },
  });
}

describe("One Log Step 3/4: unconditional log reads", () => {
  it("multi-turn chat: projects ids, content, trace, tools, cost, context directly from session_entries", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    exchange(store, db, sid, 3);
    const turns = getChatTurns(db, sid);
    expect(turns).toHaveLength(6);
    expect(turns[1]!.toolsUsed).toEqual(["lookup"]);
    expect(turns[1]!.trace?.strategy).toBe("reactive");
    expect(turns[1]!.trace?.reasoningSteps).toHaveLength(1);
    expect(turns[3]!.costKnown).toBe(false);
    const totals = getChatSessionTotals(db, sid);
    expect(totals.tokens).toBe(122 + 124 + 126);
    expect(totals.costKnown).toBe(false);
    expect(totals.costUsd).toBeCloseTo(0.0125 * 6, 9);
  });

  it("rewind: drops the removed exchange and keeps monotonic turn ids", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    exchange(store, db, sid, 3);
    const beforeIds = getChatTurns(db, sid).slice(0, 2).map((t) => t.id);
    const secondUser = getChatTurns(db, sid)[2]!;
    expect(rewindChatTurns(db, sid, secondUser.id)?.removed).toBe(4);
    const afterRewind = getChatTurns(db, sid);
    expect(afterRewind.map((t) => t.content)).toEqual(["question 1", "answer 1"]);
    expect(afterRewind.map((t) => t.id)).toEqual(beforeIds);
    exchange(store, db, sid, 4);
    const continued = getChatTurns(db, sid);
    expect(continued).toHaveLength(4);
    expect(continued[2]!.id).toBeGreaterThan(continued[1]!.id);
    expect(continued[3]!.id).toBeGreaterThan(continued[2]!.id);
  });

  it("fork: source and forks read independently from session_entries", async () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    const firstAssistant = getChatTurns(db, sid)[1]!;
    const partial = await forkChatSession(db, sid, { atTurnId: firstAssistant.id }, store);
    const whole = await forkChatSession(db, sid, {}, store);
    expect(getChatTurns(db, partial)).toHaveLength(2);
    expect(getChatTurns(db, whole)).toHaveLength(4);
    expect(getChatTurns(db, sid)).toHaveLength(4);
    exchange(store, db, partial, 9);
    expect(getChatTurns(db, partial)).toHaveLength(4);
    expect(getChatTurns(db, sid)).toHaveLength(4);
  });

  it("compaction: marker + summary + kept tail project cleanly, and totals keep the collapsed spend", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    exchange(store, db, sid, 3);
    const beforeTotals = getChatSessionTotals(db, sid);
    compactChatTurns(db, sid, 1, "## Goal\nsummary");
    const turns = getChatTurns(db, sid);
    expect(turns.map((t) => t.content)).toEqual(["[Earlier conversation compacted]", "## Goal\nsummary", "question 3", "answer 3"]);
    const afterTotals = getChatSessionTotals(db, sid);
    expect(afterTotals.tokens).toBe(beforeTotals.tokens);
    expect(afterTotals.costUsd).toBeCloseTo(beforeTotals.costUsd, 9);
    expect(afterTotals.costKnown).toBe(beforeTotals.costKnown);
  });

  it("worker transcripts (direct appendChatTurn writers) project continuedFrom and runId", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const worker = newSession(db, "worker");
    appendChatTurn(db, { sessionId: worker, role: "user", content: "Continue", tokensUsed: 0 });
    appendChatTurn(db, {
      sessionId: worker, role: "assistant", content: "carried on", tokensUsed: 5, runId: "run_child_2", provider: "test", model: "w",
      costUsd: 0.5, costKnown: true, trace: { reasoningSteps: [], toolCalls: [], continuedFrom: "run_child_1" },
    });
    exchange(store, db, worker, 2, false);
    const turns = getChatTurns(db, worker);
    expect(turns[1]!.continuedFrom).toBe("run_child_1");
    expect(turns[1]!.runId).toBe("run_child_2");
    expect(turns).toHaveLength(4);
  });

  it("never falls back to un-backfilled rows in cortex_chat_turns", () => {
    const { db } = freshDb();
    const sid = newSession(db);
    db.prepare(`INSERT INTO cortex_chat_turns (session_id, role, content, tokens_used, cost_usd, cost_known, incomplete, ts) VALUES (?, 'user', 'old', 0, 0, 1, 0, 1)`).run(sid);
    expect(getChatTurns(db, sid)).toEqual([]);
  });
});

describe("One Log Step 3/4: sidebar, totals and unread", () => {
  it("list enriches unreadCount and markRead appends a read_marker that clears unread", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const a = newSession(db, "a");
    const b = newSession(db, "b");
    exchange(store, db, a, 1);
    exchange(store, db, a, 2);
    exchange(store, db, b, 3);

    const list = listChatSessions(db);
    const unread = (sid: string): number | undefined => list.find((r) => r.sessionId === sid)?.unreadCount;
    expect(unread(a)).toBe(2);
    expect(unread(b)).toBe(1);

    const before = (db.prepare("SELECT COUNT(*) AS n FROM session_entries WHERE kind = 'read_marker'").get() as { n: number }).n;
    const marker = markRead(db, a);
    expect(marker.kind).toBe("read_marker");
    expect((db.prepare("SELECT COUNT(*) AS n FROM session_entries WHERE kind = 'read_marker'").get() as { n: number }).n).toBe(before + 1);
    expect((db.prepare("SELECT unread_count FROM session_heads WHERE session_id = ?").get(a) as { unread_count: number }).unread_count).toBe(0);
    const after = listChatSessions(db);
    expect(after.find((r) => r.sessionId === a)?.unreadCount).toBe(0);
    expect(after.find((r) => r.sessionId === b)?.unreadCount).toBe(1);
    exchange(store, db, a, 4);
    expect(getChatTurns(db, a)).toHaveLength(6);
  });
});

describe("One Log Step 3/4: pre-cutover backup", () => {
  const backups = (path: string): string[] => readdirSync(dirname(path)).filter((f) => /\.pre-onelog-.*\.bak$/.test(f));

  it("is created once on a non-empty db, skipped on rerun, and skipped on an empty db or :memory:", () => {
    const empty = freshDb();
    expect(ensurePreOneLogBackup(empty.db, empty.path).status).toBe("skipped-empty");
    expect(backups(empty.path)).toHaveLength(0);
    expect(ensurePreOneLogBackup(empty.db, ":memory:").status).toBe("skipped-memory");

    const { db, path } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    const first = ensurePreOneLogBackup(db, path, () => Date.UTC(2026, 11, 30));
    expect(first.status).toBe("created");
    expect(first.path !== undefined && existsSync(first.path)).toBe(true);
    expect(backups(path)).toHaveLength(1);
    expect(ensurePreOneLogBackup(db, path).status).toBe("skipped-exists");
    db.exec("DELETE FROM one_log_migrations");
    expect(ensurePreOneLogBackup(db, path).status).toBe("skipped-exists");
    expect(backups(path)).toHaveLength(1);
  });
});
