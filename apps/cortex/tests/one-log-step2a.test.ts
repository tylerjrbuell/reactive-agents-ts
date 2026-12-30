/**
 * One Log (G8) Step 2a/Step 4 regression suite: verifies all five chat flows (multi-turn, rewind,
 * fork, approval pause/resume, continued child worker turns), `rebuildSessionHeads` parity,
 * one-time legacy backfill from read-only `cortex_chat_turns`, and append-only discipline on
 * `session_entries`.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { extractSessionEntryChain, type SessionEntry, type TurnSessionEntry } from "@reactive-agents/core";
import { Effect } from "effect";
import { openDatabase } from "../server/db/schema.js";
import {
  appendChatTurn,
  COMPACTED_USER_MARKER,
  compactChatTurns,
  copyChatTurns,
  createChatSession,
  editCompactionSummary,
  getChatTurns,
  rewindChatTurns,
  type StoredContext,
} from "../server/db/chat-queries.js";
import { backfillOneLog } from "../server/db/one-log-backfill.js";
import { rebuildSessionHeads } from "@reactive-agents/runtime";
import {
  CortexDurableChatStore,
  asDatabaseLike,
  recordPausedGateGoal,
} from "../server/services/chat-durable-session.js";
import { forkChatSession } from "../server/services/chat-session-lifecycle.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath } from "../server/tests/helpers/tmp-db.js";

type Db = ReturnType<typeof openDatabase>;

const opened: Array<{ db: Db; path: string }> = [];
function freshDb(): { db: Db; path: string } {
  const path = tmpDbPath("one-log-2a");
  const db = openDatabase(path);
  const cell = { db, path };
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

const CONTEXT: StoredContext = { tokensUsed: 900, windowTokens: 8192, utilizationPct: 10.99, level: "low", windowEstimated: true };

/** One executor-ordered exchange: durable record (staged) then the legacy user + assistant rows. */
function exchange(
  store: CortexDurableChatStore,
  db: Db,
  sessionId: string,
  n: number,
  opts: { costKnown?: boolean; withTools?: boolean; continuedFrom?: string; durable?: boolean } = {},
): void {
  const withTools = opts.withTools ?? true;
  if (opts.durable !== false) {
    store.recordCompletedTurn(sessionId, {
      userContent: `question ${n}`,
      assistantContent: `answer ${n}`,
      runId: `run_${sessionId}_${n}`,
      inputTokens: 100 + n,
      outputTokens: 20 + n,
      ...(withTools
        ? { toolCalls: [{ toolCallId: `tc_${n}`, toolName: "lookup", arguments: { q: n }, result: `found id_abcdef12${n}` }] }
        : {}),
    });
  }
  appendChatTurn(db, { sessionId, role: "user", content: `question ${n}`, tokensUsed: 0 });
  appendChatTurn(db, {
    sessionId,
    role: "assistant",
    content: `answer ${n}`,
    tokensUsed: 120 + 2 * n,
    inputTokens: 100 + n,
    outputTokens: 20 + n,
    provider: "test",
    model: `model-${n % 2}`,
    costUsd: 0.0125 * n,
    costKnown: opts.costKnown ?? true,
    runId: `run_${sessionId}_${n}`,
    context: CONTEXT,
    toolsUsed: withTools ? ["lookup"] : [],
    trace: {
      reasoningSteps: [],
      toolCalls: [],
      strategy: "reactive",
      iterations: 2,
      durationMs: 40 + n,
      ...(opts.continuedFrom ? { continuedFrom: opts.continuedFrom } : {}),
    },
  });
}

const rawEntryCount = (db: Db, sessionId?: string): number => {
  const row = (
    sessionId === undefined
      ? db.prepare("SELECT COUNT(*) AS n FROM session_entries").get()
      : db.prepare("SELECT COUNT(*) AS n FROM session_entries WHERE session_id = ?").get(sessionId)
  ) as { n: number };
  return row.n;
};

const logOf = (store: CortexDurableChatStore, sessionId: string): readonly SessionEntry[] => Effect.runSync(store.store.listSessionEntries(sessionId));
const headRows = (db: Db): unknown[] => db.prepare("SELECT * FROM session_heads ORDER BY session_id").all();
const newSession = (db: Db, name = "chat"): string => createChatSession(db, { name, agentConfig: { provider: "test", model: "m" } });

const legacyRowCount = (db: Db): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM cortex_chat_turns").get() as { n: number }).n;

describe("One Log Step 2a/4: single-log flows (5 flows)", () => {
  it("flow 1 multi-turn: lossless provider/model/cost/context/toolsUsed/traceMeta with 0 legacy writes", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2, { costKnown: false });
    exchange(store, db, sid, 3, { withTools: false });

    expect(legacyRowCount(db)).toBe(0);

    const turns = extractSessionEntryChain(store.getEntries(sid)).filter((e): e is TurnSessionEntry => e.kind === "turn");
    expect(turns).toHaveLength(6);
    const a2 = turns[3]!;
    expect(a2.provider).toBe("test");
    expect(a2.model).toBe("model-0");
    expect(a2.costUsd).toBeCloseTo(0.025, 10);
    expect(a2.costKnown).toBe(false);
    expect(a2.toolsUsed).toEqual(["lookup"]);
    expect(a2.context).toMatchObject({ tokensUsed: 900, windowTokens: 8192, level: "low", windowEstimated: true });
    expect(a2.traceMeta).toMatchObject({ strategy: "reactive", iterations: 2, durationMs: 42 });
    // Tool entries survive between the user and assistant turn of each tool exchange.
    expect(store.getEntries(sid).filter((e) => e.kind === "tool_call")).toHaveLength(2);

    const heads = db.prepare("SELECT * FROM session_heads WHERE session_id = ?").get(sid) as { turn_count: number; cost_known: number };
    expect(heads.turn_count).toBe(6);
    expect(heads.cost_known).toBe(0);
  });

  it("flow 2 rewind: appends a branch_head; nothing is deleted from the log", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    exchange(store, db, sid, 3);
    const before = rawEntryCount(db, sid);
    const secondUser = getChatTurns(db, sid)[2]!;

    expect(rewindChatTurns(db, sid, secondUser.id)?.removed).toBe(4);
    expect(legacyRowCount(db)).toBe(0);

    const log = logOf(store, sid);
    expect(log.length).toBeGreaterThan(before);
    expect(log.some((e) => e.kind === "branch_head")).toBe(true);
    // The rewind is a pointer move: the first exchange keeps its tool entries (no reseed).
    expect(store.getEntries(sid).filter((e) => e.kind === "tool_call")).toHaveLength(1);
    expect(getChatTurns(db, sid).map((t) => t.content)).toEqual(["question 1", "answer 1"]);

    // The session continues after the rewind.
    exchange(store, db, sid, 4);
    expect(getChatTurns(db, sid)).toHaveLength(4);
  });

  it("flow 3 fork: a turn-id fork and an entry-id fork both work without legacy writes", async () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    exchange(store, db, sid, 3);
    const firstAssistant = getChatTurns(db, sid)[1]!;

    const forkByTurn = await forkChatSession(db, sid, { atTurnId: firstAssistant.id }, store);
    expect(getChatTurns(db, forkByTurn)).toHaveLength(2);
    const forkWhole = await forkChatSession(db, sid, {}, store);
    expect(getChatTurns(db, forkWhole)).toHaveLength(6);
    expect(legacyRowCount(db)).toBe(0);

    // The fork continues independently without disturbing the source.
    exchange(store, db, forkByTurn, 9);
    expect(getChatTurns(db, forkByTurn)).toHaveLength(4);
    expect(getChatTurns(db, sid)).toHaveLength(6);
  });

  it("flow 4 approval pause/resume: the suspended goal rides the snapshot and clears on resume", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    recordPausedGateGoal(store, sid, "ship the release", { runId: "run_paused", pendingApproval: { gateId: "gate_1", toolName: "shell-execute" } });
    expect(store.getSnapshot(sid).suspendedGoal?.reason).toBe("pending_decision_gate");

    // Resume: the reply lands and the gate clears.
    exchange(store, db, sid, 2);
    expect(store.getSnapshot(sid).suspendedGoal).toBeUndefined();
    expect(getChatTurns(db, sid)).toHaveLength(4);
    expect(legacyRowCount(db)).toBe(0);
  });

  it("flow 5 continued child worker turns: direct appendChatTurn writers carry continuedFrom + runId", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const worker = newSession(db, "worker");
    appendChatTurn(db, { sessionId: worker, role: "user", content: "Continue", tokensUsed: 0 });
    appendChatTurn(db, {
      sessionId: worker,
      role: "assistant",
      content: "carried on",
      tokensUsed: 5,
      runId: "run_child_2",
      provider: "test",
      model: "worker-model",
      costUsd: 0.5,
      costKnown: true,
      trace: { reasoningSteps: [], toolCalls: [], continuedFrom: "run_child_1" },
    });
    exchange(store, db, worker, 2, { durable: false });
    // A failed turn written by the failure path: empty reply, failed outcome.
    appendChatTurn(db, { sessionId: worker, role: "user", content: "again", tokensUsed: 0 });
    appendChatTurn(db, { sessionId: worker, role: "assistant", content: "", tokensUsed: 0, trace: { reasoningSteps: [], toolCalls: [], outcome: { success: false, ending: "failed", error: "boom" } } });

    expect(legacyRowCount(db)).toBe(0);
    const assistant = logOf(store, worker).filter((e): e is TurnSessionEntry => e.kind === "turn" && e.role === "assistant");
    expect(assistant[0]!.traceMeta).toMatchObject({ continuedFrom: "run_child_1" });
    expect(assistant[0]!.runId).toBe("run_child_2");
    expect(assistant[2]!.failed).toBe(true);
    expect(assistant[2]!.error).toBe("boom");
  });

  it("summary edit appends a compact_boundary replacement; read markers land as read_marker; no row is ever updated or deleted", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db);
    exchange(store, db, sid, 1);
    exchange(store, db, sid, 2);
    compactChatTurns(db, sid, 0, "## Goal\nold summary");
    expect(getChatTurns(db, sid).map((r) => r.content)).toEqual([COMPACTED_USER_MARKER, "## Goal\nold summary"]);
    const summaryTurn = getChatTurns(db, sid)[1]!;

    const boundariesBefore = logOf(store, sid).filter((e) => e.kind === "compact_boundary").length;
    expect(editCompactionSummary(db, sid, summaryTurn.id, "## Goal\nedited by the user")).toBe(true);
    const boundaries = logOf(store, sid).filter((e) => e.kind === "compact_boundary");
    expect(boundaries).toHaveLength(boundariesBefore + 1);
    const latest = boundaries[boundaries.length - 1]!;
    expect(latest).toMatchObject({ summary: "## Goal\nedited by the user" });
    expect(store.projectForTurn(sid, { input: "next" }).projection.activeBoundaryEntryId).toBe(latest.entryId);

    const marker = store.markRead(sid);
    expect(marker.kind).toBe("read_marker");
    const head = db.prepare("SELECT last_read_seq, unread_count FROM session_heads WHERE session_id = ?").get(sid) as { last_read_seq: number; unread_count: number };
    expect(head.last_read_seq).toBe(marker.lastReadSeq);
    expect(head.unread_count).toBe(0);

    expect(() => db.exec(`DELETE FROM session_entries WHERE session_id = '${sid}'`)).toThrow(/append-only/);
  });

  it("rebuildSessionHeads reproduces the live session_heads after every flow", () => {
    const { db } = freshDb();
    const store = new CortexDurableChatStore(db);
    const a = newSession(db, "a");
    exchange(store, db, a, 1);
    exchange(store, db, a, 2, { costKnown: false });
    const rewindTo = getChatTurns(db, a)[2]!;
    rewindChatTurns(db, a, rewindTo.id);
    exchange(store, db, a, 5);
    recordPausedGateGoal(store, a, "goal", { runId: "r", pendingApproval: { gateId: "g" } });
    store.markRead(a);
    const fork = newSession(db, "fork");
    copyChatTurns(db, a, fork);
    const worker = newSession(db, "worker");
    exchange(store, db, worker, 7, { durable: false });

    expect(legacyRowCount(db)).toBe(0);
    const live = headRows(db);
    expect(live.length).toBeGreaterThanOrEqual(3);
    expect(rebuildSessionHeads(asDatabaseLike(db))).toBe(live.length);
    expect(headRows(db)).toEqual(live);
  });
});

describe("One Log Step 2a/4: legacy one-log-backfill", () => {
  function seedLegacyOnly(db: Db): string[] {
    // Direct SQL into read-only cortex_chat_turns simulating a pre-Step-4 database.
    const sessions = [newSession(db, "old-1"), newSession(db, "old-2")];
    const insert = db.prepare(
      `INSERT INTO cortex_chat_turns (session_id, role, content, tokens_used, tokens_in, tokens_out, provider, model, cost_usd, cost_known, run_id, context_json, incomplete, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    );
    for (const sid of sessions) {
      for (let n = 1; n <= 3; n++) {
        insert.run(sid, "user", `q${n}`, 0, null, null, null, null, 0, 1, null, null, n * 10);
        insert.run(sid, "assistant", `a${n}`, 50 + n, 40 + n, 10, "test", "m", 0.01 * n, n !== 2 ? 1 : 0, `run_${n}`, JSON.stringify(CONTEXT), n * 10 + 1);
      }
    }
    return sessions;
  }

  it("backs up the db once, imports every legacy row, and reruns as a no-op under 1ms with no second backup", () => {
    const { db, path } = freshDb();
    const sessions = seedLegacyOnly(db);

    const first = backfillOneLog(db, { dbPath: path });
    expect(first.status).toBe("backfilled");
    expect(first.sessions).toBe(2);
    const backups = (): string[] => readdirSync(dirname(path)).filter((f) => /\.bak-/.test(f));
    expect(backups()).toHaveLength(1);
    expect(backups()[0]).toMatch(new RegExp(`^test\\.db\\.bak-\\d`));
    expect(existsSync(join(dirname(path), backups()[0]!))).toBe(true);
    for (const sid of sessions) {
      const turns = getChatTurns(db, sid);
      expect(turns).toHaveLength(6);
      expect(turns[1]!.provider).toBe("test");
      expect(turns[3]!.costKnown).toBe(false);
    }

    const rows = rawEntryCount(db);
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 25; i++) {
      const t0 = performance.now();
      const again = backfillOneLog(db, { dbPath: path });
      best = Math.min(best, performance.now() - t0);
      expect(again.status).toBe("already-backfilled");
    }
    expect(best).toBeLessThan(1);
    expect(rawEntryCount(db)).toBe(rows);
    expect(backups()).toHaveLength(1);
  });

  it("without the completion marker a rerun still appends nothing (reconcile finds every session in sync)", () => {
    const { db, path } = freshDb();
    seedLegacyOnly(db);
    backfillOneLog(db, { dbPath: path });
    const rows = rawEntryCount(db);
    db.exec("DELETE FROM one_log_migrations");
    const again = backfillOneLog(db, { dbPath: path });
    expect(again.status).toBe("backfilled");
    expect(rawEntryCount(db)).toBe(rows);
  });

  it("is skipped (no backup) when the legacy table is empty, and the marker makes reruns no-ops", () => {
    const { db, path } = freshDb();
    expect(backfillOneLog(db, { dbPath: path }).status).toBe("skipped-empty");
    expect(readdirSync(dirname(path)).filter((f) => /\.bak-/.test(f))).toHaveLength(0);
    expect(backfillOneLog(db, { dbPath: path }).status).toBe("already-backfilled");
  });

  it("enriches sessions that already hold metadata-less durable entries without deleting rows", () => {
    const { db, path } = freshDb();
    const sid = newSession(db);
    // Pre-Step-2a durable record: entries exist (with tool entries) but carry no provider/cost.
    const bare = new CortexDurableChatStore(db);
    bare.recordCompletedTurn(sid, {
      userContent: "q1", assistantContent: "a1", runId: "run_1",
      toolCalls: [{ toolCallId: "tc", toolName: "lookup", arguments: {}, result: "id_aabbccdd11" }],
    });
    bare.flushStaged(sid);
    appendChatTurnLegacyOnly(db, sid);

    const before = rawEntryCount(db, sid);
    expect(backfillOneLog(db, { dbPath: path }).status).toBe("backfilled");
    expect(rawEntryCount(db, sid)).toBeGreaterThan(before);
    expect(bare.getEntries(sid).filter((e) => e.kind === "tool_call")).toHaveLength(1);
    const turns = getChatTurns(db, sid);
    expect(turns).toHaveLength(2);
    expect(turns[1]!.provider).toBe("test");
    expect(turns[1]!.costUsd).toBeCloseTo(0.2, 6);
  });
});

/** Inserts the legacy rows straight into SQL, bypassing One Log (a database written by an older build). */
function appendChatTurnLegacyOnly(db: Db, sessionId: string): void {
  const insert = db.prepare(
    `INSERT INTO cortex_chat_turns (session_id, role, content, tokens_used, tokens_in, tokens_out, provider, model, cost_usd, cost_known, run_id, context_json, incomplete, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  );
  insert.run(sessionId, "user", "q1", 0, null, null, null, null, 0, 1, null, null, 1);
  insert.run(sessionId, "assistant", "a1", 30, 20, 10, "test", "m", 0.2, 1, "run_1", JSON.stringify(CONTEXT), 2);
}

describe("One Log Step 2a/4: append-only discipline", () => {
  it("the One Log sources never UPDATE or DELETE session_entries", () => {
    for (const rel of ["../server/db/one-log-backfill.ts", "../server/db/one-log-reads.ts", "../server/services/chat-durable-session.ts"]) {
      const src = readFileSync(join(import.meta.dir, rel), "utf8");
      expect(src).not.toMatch(/UPDATE\s+session_entries/i);
      expect(src).not.toMatch(/DELETE\s+FROM\s+session_entries/i);
      expect(src).not.toMatch(/INSERT\s+OR\s+REPLACE\s+INTO\s+session_entries/i);
    }
  });
});
