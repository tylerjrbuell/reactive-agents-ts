import { afterEach, describe, expect, test } from "bun:test";
import { openDatabase } from "../db/schema.js";
import { appendChatTurn, createChatSession, getChatTurns, rewindChatTurns } from "../db/chat-queries.js";

describe("One Log branch_head rewind marker projection", () => {
  let db: ReturnType<typeof openDatabase> | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  test("omits rewoundHere on linear chat transcripts", () => {
    db = openDatabase(":memory:");
    const sid = createChatSession(db, { name: "Linear", agentConfig: { provider: "test" } });
    appendChatTurn(db, { sessionId: sid, role: "user", content: "Hello", tokensUsed: 2, ts: 1_000 });
    appendChatTurn(db, { sessionId: sid, role: "assistant", content: "Hi there", tokensUsed: 4, ts: 1_100 });

    const turns = getChatTurns(db, sid);
    expect(turns).toHaveLength(2);
    expect(turns.every((t) => t.rewoundHere === undefined)).toBe(true);
  });

  test("marks the surviving turn targeted by a branch_head rewind both immediately and after new turns continue", () => {
    db = openDatabase(":memory:");
    const sid = createChatSession(db, { name: "Rewound", agentConfig: { provider: "test" } });
    appendChatTurn(db, { sessionId: sid, role: "user", content: "Turn 1", tokensUsed: 2, ts: 1_000 });
    appendChatTurn(db, { sessionId: sid, role: "assistant", content: "Reply 1", tokensUsed: 4, ts: 1_100 });
    appendChatTurn(db, { sessionId: sid, role: "user", content: "Turn 2 (dropped)", tokensUsed: 2, ts: 2_000 });
    appendChatTurn(db, { sessionId: sid, role: "assistant", content: "Reply 2 (dropped)", tokensUsed: 4, ts: 2_100 });

    const before = getChatTurns(db, sid);
    expect(before).toHaveLength(4);
    const rewound = rewindChatTurns(db, sid, before[2]!.id);
    expect(rewound?.removed).toBe(2);

    const afterRewind = getChatTurns(db, sid);
    expect(afterRewind).toHaveLength(2);
    expect(afterRewind[0]!.rewoundHere).toBeUndefined();
    expect(afterRewind[1]!.content).toBe("Reply 1");
    expect(afterRewind[1]!.rewoundHere).toBe(true);

    // Continuing the conversation keeps the rewind marker on the exact surviving branch point.
    appendChatTurn(db, { sessionId: sid, role: "user", content: "Turn 2 (new branch)", tokensUsed: 3, ts: 3_000 });
    appendChatTurn(db, { sessionId: sid, role: "assistant", content: "Reply 2 (new branch)", tokensUsed: 5, ts: 3_100 });

    const continued = getChatTurns(db, sid);
    expect(continued).toHaveLength(4);
    expect(continued[0]!.rewoundHere).toBeUndefined();
    expect(continued[1]!.rewoundHere).toBe(true);
    expect(continued[2]!.rewoundHere).toBeUndefined();
    expect(continued[3]!.rewoundHere).toBeUndefined();
  });
});
