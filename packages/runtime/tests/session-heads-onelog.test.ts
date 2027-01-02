// Run: bun run repo test packages/runtime/tests/session-heads-onelog.test.ts
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import type { DatabaseLike } from "@reactive-agents/runtime-shim";
import { generateSessionEntryId, type SessionEntry } from "@reactive-agents/core";
import { openRunStoreDb } from "../src/services/run-store-schema.js";
import {
  initSessionEntrySchema,
  makeSessionEntryStore,
  rebuildSessionHeads,
  type SessionEntryStore,
} from "../src/services/session-entry-store.js";

const run = <A>(e: Effect.Effect<A, never>): A => Effect.runSync(e);

const readHeads = (db: DatabaseLike): unknown[] =>
  db.query(`SELECT * FROM session_heads ORDER BY session_id`).all();

let clock = 1_000;
const turn = (
  sessionId: string,
  parent: string | null,
  role: "user" | "assistant",
  extra: Partial<Extract<SessionEntry, { kind: "turn" }>> = {},
): SessionEntry => ({
  entryId: generateSessionEntryId(),
  parentEntryId: parent,
  sessionId,
  timestamp: (clock += 10),
  kind: "turn",
  role,
  content: `${role} ${clock}`,
  ...extra,
});

const seed = (store: SessionEntryStore): void => {
  // session A: u1 a1 u2 a2 (priced) then read marker, then u3 a3 (unpriced), then rewind to a1, then new u4 a4
  const u1 = turn("A", null, "user");
  const a1 = turn("A", u1.entryId, "assistant", {
    inputTokens: 10, outputTokens: 5, costUsd: 0.01, costKnown: true,
  });
  const u2 = turn("A", a1.entryId, "user");
  const a2 = turn("A", u2.entryId, "assistant", {
    inputTokens: 20, outputTokens: 7, costUsd: 0.02, costKnown: true,
  });
  for (const e of [u1, a1, u2, a2]) run(store.appendSessionEntry(e));
  run(store.appendSessionEntry({
    entryId: generateSessionEntryId(), parentEntryId: null, sessionId: "A",
    timestamp: (clock += 10), kind: "read_marker", lastReadSeq: 3,
  }));
  const u3 = turn("A", a2.entryId, "user");
  const a3 = turn("A", u3.entryId, "assistant", { inputTokens: 3, outputTokens: 1 });
  for (const e of [u3, a3]) run(store.appendSessionEntry(e));
  run(store.appendSessionEntry({
    entryId: generateSessionEntryId(), parentEntryId: a1.entryId, sessionId: "A",
    timestamp: (clock += 10), kind: "branch_head",
  }));
  const u4 = turn("A", a1.entryId, "user");
  const a4 = turn("A", u4.entryId, "assistant", {
    inputTokens: 4, outputTokens: 2, costUsd: 0.5, costKnown: false,
  });
  for (const e of [u4, a4]) run(store.appendSessionEntry(e));
  // session B: a plain chat plus a reset
  const b1 = turn("B", null, "user");
  const b2 = turn("B", b1.entryId, "assistant", { costUsd: 0.1, costKnown: true });
  for (const e of [b1, b2]) run(store.appendSessionEntry(e));
  // session C: reset to empty
  const c1 = turn("C", null, "user");
  run(store.appendSessionEntry(c1));
  run(store.deleteSessionEntries("C"));
};

describe("One Log Step 1: append-only session_entries", () => {
  it("UPDATE, DELETE and INSERT OR REPLACE abort at the database level", () => {
    const db = openRunStoreDb(":memory:");
    const store = makeSessionEntryStore(db);
    const e = turn("S", null, "user");
    run(store.appendSessionEntry(e));

    expect(() => db.exec(`UPDATE session_entries SET kind = 'turn'`)).toThrow(/append-only/);
    expect(() => db.exec(`DELETE FROM session_entries`)).toThrow(/append-only/);
    expect(() =>
      db.exec(
        `INSERT OR REPLACE INTO session_entries
           (entry_id, session_id, parent_entry_id, run_id, kind, timestamp, seq, payload_json)
         VALUES ('${e.entryId}', 'S', NULL, NULL, 'turn', 1, 99, '{}')`,
      ),
    ).toThrow(/append-only/);
    expect(run(store.listSessionEntries("S"))).toHaveLength(1);
  });

  it("DDL is idempotent across re-open of the bootstrap", () => {
    const db = openRunStoreDb(":memory:");
    expect(() => {
      initSessionEntrySchema(db);
      initSessionEntrySchema(db);
    }).not.toThrow();
  });
});

describe("One Log Step 1: session_heads projection", () => {
  it("live rows equal rebuildSessionHeads across turns, read markers, rewinds and resets", () => {
    const db = openRunStoreDb(":memory:");
    const store = makeSessionEntryStore(db);
    seed(store);

    const live = readHeads(db);
    expect(live).toHaveLength(3);
    const count = rebuildSessionHeads(db);
    expect(count).toBe(3);
    expect(readHeads(db)).toEqual(live);

    const byId = new Map(
      (live as Array<{ session_id: string } & Record<string, number | string | null>>).map(
        (r) => [r.session_id, r],
      ),
    );
    const chainA = run(store.getSessionChain("A"));
    const a = byId.get("A")!;
    expect(a.head_entry_id).toBe(chainA[chainA.length - 1]!.entryId);
    expect(a.turn_count).toBe(chainA.length); // u1 a1 u4 a4
    expect(a.turn_count).toBe(4);
    expect(a.last_read_seq).toBe(3);
    expect(a.unread_count).toBe(1); // only a4 is an unread assistant turn in the active chain (a1: seq 2 <= 3)
    expect(a.tokens_in).toBe(10 + 4);
    expect(a.tokens_out).toBe(5 + 2);
    expect(a.cost_known).toBe(0);
    const c = byId.get("C")!;
    expect(c.head_entry_id).toBeNull();
    expect(c.turn_count).toBe(0);
    const b = byId.get("B")!;
    expect(b.cost_known).toBe(1);
    expect(b.unread_count).toBe(1);
  });

  it("deleteSessionEntries is a logical reset: raw log kept, chain empty, count = active chain", () => {
    const db = openRunStoreDb(":memory:");
    const store = makeSessionEntryStore(db);
    const u = turn("D", null, "user");
    const a = turn("D", u.entryId, "assistant");
    run(store.appendSessionEntry(u));
    run(store.appendSessionEntry(a));
    expect(run(store.deleteSessionEntries("D"))).toBe(2);
    expect(run(store.getSessionChain("D"))).toHaveLength(0);
    expect(run(store.listSessionEntries("D"))).toHaveLength(3);
    const nu = turn("D", null, "user");
    run(store.appendSessionEntry(nu));
    expect(run(store.getSessionChain("D")).map((e) => e.entryId)).toEqual([nu.entryId]);
    expect(run(store.deleteSessionEntries("missing"))).toBe(0);
  });

  it("backfills session_heads when opening a DB that predates the projection", () => {
    const db = openRunStoreDb(":memory:");
    const store = makeSessionEntryStore(db);
    seed(store);
    const live = readHeads(db);
    db.exec(`DROP TABLE session_heads`);
    // re-run bootstrap DDL on the same handle (idempotent triggers, table recreated + backfilled)
    initSessionEntrySchema(db);
    expect(readHeads(db)).toEqual(live);
  });

  it("sidebar reads at 200K entries / 1,000 sessions: p95 <= 20 ms, test < 15 s", () => {
    const started = performance.now();
    const db = openRunStoreDb(":memory:");
    const sessions = 1_000;
    const perSession = 200;
    const ins = db.prepare(
      `INSERT INTO session_entries
         (entry_id, session_id, parent_entry_id, run_id, kind, timestamp, seq, payload_json)
       VALUES (?, ?, ?, NULL, 'turn', ?, ?, ?)`,
    );
    db.transaction((): void => {
      for (let s = 0; s < sessions; s++) {
        const sid = `sess_${s}`;
        let parent: string | null = null;
        for (let i = 1; i <= perSession; i++) {
          const id = `se_${s}_${i}`;
          const payload = JSON.stringify({
            entryId: id, parentEntryId: parent, sessionId: sid,
            timestamp: s * 1000 + i, kind: "turn",
            role: i % 2 === 0 ? "assistant" : "user", content: "x",
          });
          ins.run(id, sid, parent, s * 1000 + i, i, payload);
          parent = id;
        }
      }
    })();
    const rebuilt = rebuildSessionHeads(db);
    expect(rebuilt).toBe(sessions);

    const list = db.prepare(
      `SELECT session_id, head_entry_id, turn_count, unread_count, cost_usd, updated_at
         FROM session_heads ORDER BY updated_at DESC LIMIT 50`,
    );
    const one = db.prepare(`SELECT * FROM session_heads WHERE session_id = ?`);
    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const t0 = performance.now();
      const page = list.all() as Array<{ session_id: string }>;
      for (const r of page) one.get(r.session_id);
      samples.push(performance.now() - t0);
    }
    samples.sort((x, y) => x - y);
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    expect(p95).toBeLessThanOrEqual(20);
    expect(performance.now() - started).toBeLessThan(15_000);
  });
});
