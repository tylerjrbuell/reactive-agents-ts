/**
 * One Log (G8) Step 4 exit gate: retire dual-store and rollback toggles.
 *
 * Decision rule (stated before measuring): Step 4 passes iff
 *  1. Every chat mutation (multi-turn, rewind, fork by turnId/entryId, compaction, summary edit,
 *     approval pause/resume, markRead, clear, worker seed/upgrade) performs 0 writes to `cortex_chat_turns`;
 *  2. `toolsUsed`, full `StoredTurnTrace`, `rawContent`, and compaction boundary metadata round-trip
 *     100% losslessly through `session_entries` with monotonic `seq`-derived `ChatTurnRow.id`s;
 *  3. Legacy backfill from read-only `cortex_chat_turns` still works with a `.bak-*` backup;
 *  4. Static checks confirm `one-log-parity.ts` is deleted and zero `INSERT/UPDATE/DELETE` against
 *     `cortex_chat_turns`, zero `resyncFromTurns`/`ensureSeededFromTurns`/`deleteSessionEntries` callers,
 *     and zero `CORTEX_ONE_LOG_READS` remain in `apps/cortex/server/**`.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CompactBoundarySessionEntry, TurnSessionEntry } from "@reactive-agents/core";
import { openDatabase } from "../server/db/schema.js";
import {
  appendChatTurn,
  clearChatTurns,
  COMPACTED_USER_MARKER,
  compactChatTurns,
  createChatSession,
  editCompactionSummary,
  getChatSessionTotals,
  getChatTurns,
  latestWindowedContext,
  listChatSessions,
  rewindChatTurns,
  type StoredContext,
} from "../server/db/chat-queries.js";
import { backfillOneLog } from "../server/db/one-log-backfill.js";
import { markRead } from "../server/db/one-log-reads.js";
import { CortexDurableChatStore, recordPausedGateGoal } from "../server/services/chat-durable-session.js";
import { forkChatSession } from "../server/services/chat-session-lifecycle.js";
import { upsertWorkerAssistantSeed } from "../server/services/bot-worker-transcript-seed.js";
import type { StoredCompaction, StoredTurnTrace } from "../server/services/chat-turn-trace.js";
import { rmDbFiles, rmTmpDirs, tmpDbPath } from "../server/tests/helpers/tmp-db.js";

type Db = ReturnType<typeof openDatabase>;
const opened: Array<{ db: Db; path: string }> = [];

function freshDb(label = "one-log-4"): { db: Db; path: string } {
  const path = tmpDbPath(label);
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

const legacyCount = (db: Db): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM cortex_chat_turns").get() as { n: number }).n;

const newSession = (db: Db, name = "chat"): string =>
  createChatSession(db, { name, agentConfig: { provider: "test", model: "m" } });

const CTX: StoredContext = {
  tokensUsed: 1200,
  windowTokens: 8192,
  utilizationPct: 14.65,
  level: "low",
  windowEstimated: true,
};

function collectServerSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "tests" || entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectServerSourceFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("One Log Step 4: zero writes to cortex_chat_turns across all flows", () => {
  it("performs 0 writes to cortex_chat_turns across multi-turn, rewind, fork, compaction, summary edit, pause/resume, markRead, clear, and worker turns", async () => {
    const { db } = freshDb("one-log-4-flows");
    const store = new CortexDurableChatStore(db);
    const sid = newSession(db, "primary");

    // 1. Multi-turn chat (durable record + appendChatTurn)
    for (let n = 1; n <= 3; n++) {
      store.recordCompletedTurn(sid, {
        userContent: `q${n}`,
        assistantContent: `a${n}`,
        runId: `run_${n}`,
        inputTokens: 100 * n,
        outputTokens: 20 * n,
        toolCalls: [{ toolCallId: `tc_${n}`, toolName: "file-read", arguments: { path: `f${n}.ts` }, result: `ok_${n}` }],
      });
      appendChatTurn(db, { sessionId: sid, role: "user", content: `q${n}`, tokensUsed: 0 });
      appendChatTurn(db, {
        sessionId: sid,
        role: "assistant",
        content: `a${n}`,
        tokensUsed: 120 * n,
        inputTokens: 100 * n,
        outputTokens: 20 * n,
        provider: "test",
        model: "m1",
        costUsd: 0.01 * n,
        costKnown: n !== 2,
        runId: `run_${n}`,
        context: CTX,
        toolsUsed: ["file-read"],
      });
    }
    expect(legacyCount(db)).toBe(0);
    expect(getChatTurns(db, sid)).toHaveLength(6);

    // 2. Rewind
    const thirdUser = getChatTurns(db, sid)[4]!;
    expect(rewindChatTurns(db, sid, thirdUser.id)?.removed).toBe(2);
    expect(getChatTurns(db, sid)).toHaveLength(4);
    expect(legacyCount(db)).toBe(0);

    // 3. Fork by turnId and by entryId
    const firstAssistant = getChatTurns(db, sid)[1]!;
    const forkByTurn = await forkChatSession(db, sid, { atTurnId: firstAssistant.id }, store);
    expect(getChatTurns(db, forkByTurn)).toHaveLength(2);
    const firstAssistantEntry = store.getEntries(sid).find((e): e is TurnSessionEntry => e.kind === "turn" && e.role === "assistant")!;
    const forkByEntry = await forkChatSession(db, sid, { fromEntryId: firstAssistantEntry.entryId }, store);
    expect(getChatTurns(db, forkByEntry)).toHaveLength(2);
    expect(legacyCount(db)).toBe(0);

    // 4. Compaction (keepLast = 1) + summary edit
    const beforeCompactTotals = getChatSessionTotals(db, sid);
    const compactCtx: StoredContext = { tokensUsed: 250, windowTokens: 8192, utilizationPct: 3.05, level: "low", estimated: true };
    const compactStats: StoredCompaction = { tokensBefore: 900, tokensAfter: 250, count: 2, reason: "manual" };
    const collapsed = compactChatTurns(db, sid, 1, "## Goal\ncompacted", compactCtx, compactStats);
    expect(collapsed).toBe(0); // 2 rows collapsed into 2 virtual rows
    const afterCompactTurns = getChatTurns(db, sid);
    expect(afterCompactTurns.map((t) => t.content)).toEqual([COMPACTED_USER_MARKER, "## Goal\ncompacted", "q2", "a2"]);
    // Compaction marker carries compaction trace; summary carries context; kept tail's pre-compaction context is cleared
    expect(afterCompactTurns[0]!.trace?.compaction).toEqual(compactStats);
    expect(afterCompactTurns[1]!.context).toEqual(compactCtx);
    expect(afterCompactTurns[3]!.context).toBeUndefined();
    expect(latestWindowedContext(db, sid)).toEqual(compactCtx);
    const afterCompactTotals = getChatSessionTotals(db, sid);
    expect(afterCompactTotals.tokens).toBe(beforeCompactTotals.tokens);
    expect(afterCompactTotals.costUsd).toBeCloseTo(beforeCompactTotals.costUsd, 9);
    expect(afterCompactTotals.costKnown).toBe(beforeCompactTotals.costKnown);

    // Edit summary preserves boundary meta (spend/context/compaction)
    expect(editCompactionSummary(db, sid, afterCompactTurns[1]!.id, "## Goal\nedited")).toBe(true);
    const afterEdit = getChatTurns(db, sid);
    expect(afterEdit[1]!.content).toBe("## Goal\nedited");
    expect(afterEdit[1]!.context).toEqual(compactCtx);
    expect(getChatSessionTotals(db, sid).tokens).toBe(beforeCompactTotals.tokens);
    expect(legacyCount(db)).toBe(0);

    // 5. Approval pause / resume
    recordPausedGateGoal(store, sid, "deploy", { runId: "run_pause", pendingApproval: { gateId: "g1", toolName: "shell-execute" } });
    expect(store.getSnapshot(sid).suspendedGoal?.gateId).toBe("g1");
    store.recordCompletedTurn(sid, { userContent: "approved", assistantContent: "deployed", runId: "run_resume" });
    appendChatTurn(db, { sessionId: sid, role: "user", content: "approved", tokensUsed: 0 });
    appendChatTurn(db, { sessionId: sid, role: "assistant", content: "deployed", tokensUsed: 30, costUsd: 0.003 });
    expect(store.getSnapshot(sid).suspendedGoal).toBeUndefined();
    expect(legacyCount(db)).toBe(0);

    // 6. markRead clears unread (direct DB + HTTP POST /api/chat/sessions/:sessionId/read)
    expect(listChatSessions(db).find((s) => s.sessionId === sid)?.unreadCount).toBeGreaterThan(0);
    const { ChatSessionService } = await import("../server/services/chat-session-service.js");
    const { chatRouter } = await import("../server/api/chat.js");
    const svc = new ChatSessionService(db);
    const router = chatRouter(svc);
    const readRes = await router.handle(new Request(`http://localhost/api/chat/sessions/${sid}/read`, { method: "POST" }));
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toEqual({ ok: true });
    expect(listChatSessions(db).find((s) => s.sessionId === sid)?.unreadCount).toBe(0);
    const missingRes = await router.handle(new Request("http://localhost/api/chat/sessions/does-not-exist/read", { method: "POST" }));
    expect(missingRes.status).toBe(404);
    markRead(db, sid);
    expect(legacyCount(db)).toBe(0);

    // 7. Worker turns + upsertWorkerAssistantSeed upgrade (append-only, 0 cortex_chat_turns writes)
    const worker = newSession(db, "worker");
    appendChatTurn(db, { sessionId: worker, role: "user", content: "investigate", tokensUsed: 0 });
    expect(upsertWorkerAssistantSeed(db, worker, { content: "Subagent completed.", tokensUsed: 5, toolsUsed: ["grep"] })).toBe(true);
    expect(
      upsertWorkerAssistantSeed(db, worker, {
        content: "Root cause found.",
        tokensUsed: 42,
        toolsUsed: ["grep", "file-read"],
        toolCalls: [{ name: "file-read", input: "{\"path\":\"a.ts\"}", result: "ok", status: "done" }],
      }),
    ).toBe(false);
    const workerTurns = getChatTurns(db, worker);
    expect(workerTurns).toHaveLength(2);
    expect(workerTurns[1]!.content).toBe("Root cause found.");
    expect(workerTurns[1]!.tokensUsed).toBe(42);
    expect(workerTurns[1]!.toolsUsed).toEqual(["grep", "file-read"]);
    expect(workerTurns[1]!.trace?.toolCalls).toHaveLength(1);
    expect(legacyCount(db)).toBe(0);

    // 8. Clear
    expect(clearChatTurns(db, forkByTurn)).toBe(2);
    expect(getChatTurns(db, forkByTurn)).toEqual([]);
    expect(legacyCount(db)).toBe(0);
  });
});

describe("One Log Step 4: lossless round-trip & monotonic seq-derived turn ids", () => {
  it("round-trips toolsUsed, full StoredTurnTrace, rawContent, and monotonic ids across DB reload", () => {
    const { db, path } = freshDb("one-log-4-roundtrip");
    const sid = newSession(db, "lossless");
    const fullTrace: StoredTurnTrace = {
      reasoningSteps: [{ kind: "thought", content: "Checking config" } as never],
      toolCalls: [{ name: "file-read", input: "{\"path\":\"x.ts\"}", result: "export const x = 1;", status: "done" } as never],
      strategy: "reactive",
      durationMs: 1234,
      iterations: 3,
      maxIterations: 10,
      continuedFrom: "run_prev",
      groundedIds: ["id_11223344"],
      outcome: { success: false, ending: "partial", error: "budget reached" },
      deliverables: [{ spec: "x.ts", produced: true }],
      steering: [{ id: "st_1", iteration: 2, text: "keep it short" }],
    };

    appendChatTurn(db, { sessionId: sid, role: "user", content: "Read x.ts", tokensUsed: 0 });
    appendChatTurn(db, {
      sessionId: sid,
      role: "assistant",
      content: "Here is the summary.",
      tokensUsed: 150,
      inputTokens: 110,
      outputTokens: 40,
      provider: "anthropic",
      model: "claude-sonnet",
      costUsd: 0.015,
      costKnown: true,
      runId: "run_rt_1",
      toolsUsed: ["file-read", "grep"],
      context: CTX,
      trace: fullTrace,
    });

    // Verify TurnSessionEntry directly carries toolsUsed
    const store = new CortexDurableChatStore(db);
    const assistantEntry = store.getEntries(sid).find((e): e is TurnSessionEntry => e.kind === "turn" && e.role === "assistant")!;
    expect(assistantEntry.toolsUsed).toEqual(["file-read", "grep"]);

    // Close and re-open DB to verify full persistence across restart
    const beforeReload = getChatTurns(db, sid);
    expect(beforeReload[0]!.id).toBeGreaterThan(0);
    expect(beforeReload[1]!.id).toBeGreaterThan(beforeReload[0]!.id);
    db.close();

    const reloaded = openDatabase(path);
    try {
      const turns = getChatTurns(reloaded, sid);
      expect(turns).toHaveLength(2);
      expect(turns.map((t) => t.id)).toEqual(beforeReload.map((t) => t.id));
      const a = turns[1]!;
      expect(a.content).toBe("Here is the summary.");
      expect(a.toolsUsed).toEqual(["file-read", "grep"]);
      expect(a.provider).toBe("anthropic");
      expect(a.model).toBe("claude-sonnet");
      expect(a.tokensUsed).toBe(150);
      expect(a.tokensIn).toBe(110);
      expect(a.tokensOut).toBe(40);
      expect(a.costUsd).toBeCloseTo(0.015, 9);
      expect(a.costKnown).toBe(true);
      expect(a.runId).toBe("run_rt_1");
      expect(a.continuedFrom).toBe("run_prev");
      expect(a.context).toEqual(CTX);
      expect(a.trace?.strategy).toBe("reactive");
      expect(a.trace?.iterations).toBe(3);
      expect(a.trace?.maxIterations).toBe(10);
      expect(a.trace?.durationMs).toBe(1234);
      expect(a.trace?.reasoningSteps).toHaveLength(1);
      expect(a.trace?.toolCalls).toHaveLength(1);
      expect(a.trace?.groundedIds).toEqual(["id_11223344"]);
      expect(a.trace?.outcome).toEqual({ success: false, ending: "partial", error: "budget reached" });
      expect(a.trace?.deliverables).toHaveLength(1);
      expect(a.trace?.steering).toHaveLength(1);

      // Compact and verify CompactBoundarySessionEntry.meta + monotonic ids
      compactChatTurns(reloaded, sid, 0, "## Goal\nDone", CTX);
      const compacted = getChatTurns(reloaded, sid);
      expect(compacted).toHaveLength(2);
      expect(compacted[0]!.id).toBeGreaterThan(beforeReload[1]!.id);
      expect(compacted[1]!.id).toBe(compacted[0]!.id + 1);
      const boundary = new CortexDurableChatStore(reloaded).getEntries(sid).find((e): e is CompactBoundarySessionEntry => e.kind === "compact_boundary")!;
      expect(boundary.meta?.tokensUsed).toBe(150);
      expect(boundary.meta?.costUsd).toBeCloseTo(0.015, 9);
      expect(legacyCount(reloaded)).toBe(0);
    } finally {
      reloaded.close();
    }
  });
});

describe("One Log Step 4: legacy backfill & static cutover invariants", () => {
  it("backfills legacy read-only cortex_chat_turns with a .bak-* backup", () => {
    const { db, path } = freshDb("one-log-4-backfill");
    const sid = newSession(db, "legacy");
    const insert = db.prepare(
      `INSERT INTO cortex_chat_turns (session_id, role, content, tokens_used, tokens_in, tokens_out, tools_json, provider, model, cost_usd, cost_known, run_id, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(sid, "user", "legacy q", 0, null, null, null, null, null, 0, 1, null, 100);
    insert.run(sid, "assistant", "legacy a", 75, 50, 25, JSON.stringify(["web-search"]), "test", "m", 0.02, 1, "run_leg", 101);

    // Before backfill: zero fallback reads against cortex_chat_turns
    expect(getChatTurns(db, sid)).toEqual([]);

    const res = backfillOneLog(db, { dbPath: path });
    expect(res.status).toBe("backfilled");
    expect(res.sessions).toBe(1);
    const backups = readdirSync(dirname(path)).filter((f) => /\.bak-/.test(f));
    expect(backups).toHaveLength(1);
    expect(existsSync(join(dirname(path), backups[0]!))).toBe(true);

    const turns = getChatTurns(db, sid);
    expect(turns).toHaveLength(2);
    expect(turns[1]!.content).toBe("legacy a");
    expect(turns[1]!.toolsUsed).toEqual(["web-search"]);
    expect(turns[1]!.costUsd).toBeCloseTo(0.02, 9);
    expect(backfillOneLog(db, { dbPath: path }).status).toBe("already-backfilled");
  });

  it("retires one-log-parity.ts, CORTEX_ONE_LOG_READS, sync bridges, and all cortex_chat_turns writes in apps/cortex/server/**", () => {
    const serverDir = join(import.meta.dir, "../server");
    expect(existsSync(join(serverDir, "db/one-log-parity.ts"))).toBe(false);

    const files = collectServerSourceFiles(serverDir);
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      expect(src, `${file} writes to cortex_chat_turns`).not.toMatch(/(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+cortex_chat_turns/i);
      expect(src, `${file} references CORTEX_ONE_LOG_READS`).not.toContain("CORTEX_ONE_LOG_READS");
      expect(src, `${file} references resyncFromTurns`).not.toContain("resyncFromTurns");
      expect(src, `${file} references ensureSeededFromTurns`).not.toContain("ensureSeededFromTurns");
      expect(src, `${file} references deleteSessionEntries`).not.toContain("deleteSessionEntries");
    }
  });
});
