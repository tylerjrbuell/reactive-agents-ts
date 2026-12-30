/**
 * One Log (G8) Step 3 read cutover: with `CORTEX_ONE_LOG_READS` unset or "1" Cortex chat history, totals
 * and the sidebar come from `session_entries` + `session_heads`; with "0" they come from the legacy
 * tables. Dual-write is active in both modes, so every flow below is replayed (no model, deterministic)
 * and the two read paths must agree.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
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
  type ChatTurnRow,
  type StoredContext,
} from "../server/db/chat-queries.js";
import { compareLegacyToLog } from "../server/db/one-log-parity.js";
import { ensurePreOneLogBackup, isOneLogReadsEnabled, markRead } from "../server/db/one-log-reads.js";
import { CortexDurableChatStore } from "../server/services/chat-durable-session.js";
import { forkChatSession } from "../server/services/chat-session-lifecycle.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath } from "../server/tests/helpers/tmp-db.js";

type Db = ReturnType<typeof openDatabase>;
const FLAG = "CORTEX_ONE_LOG_READS";
const original = process.env[FLAG];
const opened: Array<{ db: Db; path: string }> = [];

function freshDb(): { db: Db; path: string } {
  const path = tmpDbPath("one-log-3");
  const cell = { db: openDatabase(path), path };
  opened.push(cell);
  return cell;
}
function setFlag(value: string | undefined): void {
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
}
afterEach(() => setFlag(original));
afterAll(() => {
  for (const { db, path } of opened) {
    db.close();
    rmDbFiles(path);
  }
  rmTmpDirs();
});

/** Run `read` once per flag value. */
function underFlags<T>(read: () => T): { on: T; off: T } {
  setFlag("1");
  const on = read();
  setFlag("0");
  const off = read();
  return { on, off };
}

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

/** The row without `ts` (the log keeps the durable record's timestamp, the legacy row its insert time). */
const stripTs = (rows: readonly ChatTurnRow[]): unknown[] => rows.map(({ ts: _ts, ...rest }) => rest);

function expectAgreement(db: Db, sessionId: string): { turns: ChatTurnRow[] } {
  const turns = underFlags(() => getChatTurns(db, sessionId));
  expect(stripTs(turns.on)).toEqual(stripTs(turns.off));
  const totals = underFlags(() => getChatSessionTotals(db, sessionId));
  expect(totals.on.tokens).toBe(totals.off.tokens);
  expect(totals.on.tokensIn).toBe(totals.off.tokensIn);
  expect(totals.on.tokensOut).toBe(totals.off.tokensOut);
  expect(totals.on.splitComplete).toBe(totals.off.splitComplete);
  expect(totals.on.costKnown).toBe(totals.off.costKnown);
  expect(totals.on.costUsd).toBeCloseTo(totals.off.costUsd, 9);
  return { turns: turns.on };
}

describe("One Log Step 3: flag", () => {
  it("is on unless CORTEX_ONE_LOG_READS is \"0\"", () => {
    setFlag(undefined);
    expect(isOneLogReadsEnabled()).toBe(true);
    setFlag("1");
    expect(isOneLogReadsEnabled()).toBe(true);
    setFlag("0");
    expect(isOneLogReadsEnabled()).toBe(false);
  });
});

describe("One Log Step 3: log reads agree with legacy reads", () => {
  it("multi-turn chat: same rows (ids, content, trace, tools, cost, context) under both flags", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    exchange(store, db, sid, 3);
    const { turns } = expectAgreement(db, sid);
    expect(turns).toHaveLength(6);
    expect(turns[1]!.toolsUsed).toEqual(["lookup"]);
    expect(turns[1]!.trace?.strategy).toBe("reactive");
    expect(turns[3]!.costKnown).toBe(false);
    expect(compareLegacyToLog(db).mismatches).toEqual([]);
  });

  it("rewind: both flags drop the removed exchange and keep legacy turn ids", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    exchange(store, db, sid, 3);
    const secondUser = getChatTurns(db, sid)[2]!;
    expect(rewindChatTurns(db, sid, secondUser.id)?.removed).toBe(4);
    store.resyncFromTurns(sid);
    const { turns } = expectAgreement(db, sid);
    expect(turns.map((t) => t.content)).toEqual(["question 1", "answer 1"]);
    exchange(store, db, sid, 4);
    expect(expectAgreement(db, sid).turns).toHaveLength(4);
    expect(compareLegacyToLog(db).mismatches).toEqual([]);
  });

  it("fork: source and forks read the same under both flags", async () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    const firstAssistant = getChatTurns(db, sid)[1]!;
    const partial = await forkChatSession(db, sid, { atTurnId: firstAssistant.id }, store);
    const whole = await forkChatSession(db, sid, {}, store);
    expect(expectAgreement(db, partial).turns).toHaveLength(2);
    expect(expectAgreement(db, whole).turns).toHaveLength(4);
    expect(expectAgreement(db, sid).turns).toHaveLength(4);
    exchange(store, db, partial, 9);
    expect(expectAgreement(db, partial).turns).toHaveLength(4);
  });

  it("compaction: marker + summary + kept tail agree, and totals keep the collapsed spend", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    exchange(store, db, sid, 3);
    compactChatTurns(db, sid, 1, "## Goal\nsummary");
    store.compact(sid, { summary: "## Goal\nsummary", keepLastTurns: 1 });
    const { turns } = expectAgreement(db, sid);
    expect(turns.map((t) => t.content)).toEqual(["[Earlier conversation compacted]", "## Goal\nsummary", "question 3", "answer 3"]);
  });

  it("worker transcripts (legacy-only writers) read the same under both flags", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const worker = newSession(db, "worker");
    appendChatTurn(db, { sessionId: worker, role: "user", content: "Continue", tokensUsed: 0 });
    appendChatTurn(db, {
      sessionId: worker, role: "assistant", content: "carried on", tokensUsed: 5, runId: "run_child_2", provider: "test", model: "w",
      costUsd: 0.5, costKnown: true, trace: { reasoningSteps: [], toolCalls: [], continuedFrom: "run_child_1" },
    });
    exchange(store, db, worker, 2, false);
    const { turns } = expectAgreement(db, worker);
    expect(turns[1]!.continuedFrom).toBe("run_child_1");
    expect(turns).toHaveLength(4);
  });

  it("a session the log has never seen reads from its legacy rows", () => {
    const { db } = freshDb();
    const sid = newSession(db);
    db.prepare(`INSERT INTO cortex_chat_turns (session_id, role, content, tokens_used, cost_usd, cost_known, incomplete, ts) VALUES (?, 'user', 'old', 0, 0, 1, 0, 1)`).run(sid);
    setFlag("1");
    expect(getChatTurns(db, sid).map((t) => t.content)).toEqual(["old"]);
  });
});

describe("One Log Step 3: sidebar, totals and unread", () => {
  it("list + totals agree and markRead appends a read_marker that clears unread", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const a = newSession(db, "a");
    const b = newSession(db, "b");
    exchange(store, db, a, 1);
    exchange(store, db, a, 2);
    exchange(store, db, b, 3);

    const lists = underFlags(() => listChatSessions(db));
    const ids = (rows: ReturnType<typeof listChatSessions>): string[] => rows.map((r) => r.sessionId);
    expect(ids(lists.on)).toEqual(ids(lists.off));
    expect(lists.off.every((r) => r.unreadCount === undefined)).toBe(true);
    const unread = (sid: string): number | undefined => lists.on.find((r) => r.sessionId === sid)?.unreadCount;
    expect(unread(a)).toBe(2);
    expect(unread(b)).toBe(1);

    const before = (db.prepare("SELECT COUNT(*) AS n FROM session_entries WHERE kind = 'read_marker'").get() as { n: number }).n;
    const marker = markRead(db, a);
    expect(marker.kind).toBe("read_marker");
    expect((db.prepare("SELECT COUNT(*) AS n FROM session_entries WHERE kind = 'read_marker'").get() as { n: number }).n).toBe(before + 1);
    expect((db.prepare("SELECT unread_count FROM session_heads WHERE session_id = ?").get(a) as { unread_count: number }).unread_count).toBe(0);
    setFlag("1");
    const after = listChatSessions(db);
    expect(after.find((r) => r.sessionId === a)?.unreadCount).toBe(0);
    expect(after.find((r) => r.sessionId === b)?.unreadCount).toBe(1);
    // Dual-write stays active with reads off: a new turn still lands in the log.
    setFlag("0");
    exchange(store, db, a, 4);
    setFlag("1");
    expect(getChatTurns(db, a)).toHaveLength(6);
  });
});

describe("One Log Step 3: pre-cutover backup", () => {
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
