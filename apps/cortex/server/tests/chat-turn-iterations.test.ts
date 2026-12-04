/**
 * A chat turn's iteration count (model calls the run spent, `StreamCompleted.metadata.iterations`, or
 * `StreamCancelled.iterationsCompleted` for a stopped turn) is stored with the turn and read back after a
 * reload; an older row without it simply has none.
 */
import { describe, expect, test } from "bun:test";
import { TurnTraceRecorder } from "../services/chat-turn-trace.js";
import { appendChatTurn, createChatSession, getChatTurns } from "../db/chat-queries.js";
import { openDatabase } from "../db/schema.js";

describe("chat turn iterations", () => {
  test("a completed turn's iteration count survives the turns table", () => {
    const db = openDatabase(":memory:");
    const sessionId = createChatSession(db, { agentConfig: {} });
    const r = new TurnTraceRecorder();
    r.record({ _tag: "StreamCompleted", output: "ok", metadata: { duration: 1, cost: 0, tokensUsed: 1, stepsCount: 3, iterations: 7 } } as never);
    appendChatTurn(db, { sessionId, role: "assistant", content: "ok", tokensUsed: 1, trace: r.finish()! });
    expect(getChatTurns(db, sessionId)[0]?.trace?.iterations).toBe(7);
  });

  test("the iteration budget the run reported is stored with the count", () => {
    const db = openDatabase(":memory:");
    const sessionId = createChatSession(db, { agentConfig: {} });
    const r = new TurnTraceRecorder();
    r.record({ _tag: "IterationProgress", iteration: 1, maxIterations: 10, status: "running" } as never);
    r.record({ _tag: "IterationProgress", iteration: 2, maxIterations: 10, status: "running" } as never);
    r.record({ _tag: "StreamCompleted", output: "ok", metadata: { duration: 1, cost: 0, tokensUsed: 1, stepsCount: 3, iterations: 7 } } as never);
    appendChatTurn(db, { sessionId, role: "assistant", content: "ok", tokensUsed: 1, trace: r.finish()! });
    expect(getChatTurns(db, sessionId)[0]?.trace).toMatchObject({ iterations: 7, maxIterations: 10 });
  });

  test("a stopped turn keeps the iterations it completed", () => {
    const db = openDatabase(":memory:");
    const sessionId = createChatSession(db, { agentConfig: {} });
    const r = new TurnTraceRecorder();
    r.record({ _tag: "StreamCancelled", reason: "user", iterationsCompleted: 4 } as never);
    appendChatTurn(db, { sessionId, role: "assistant", content: "part", tokensUsed: 0, incomplete: true, trace: r.finish() ?? { reasoningSteps: [], toolCalls: [] } });
    expect(getChatTurns(db, sessionId)[0]?.trace?.iterations).toBe(4);
  });

  test("an older row carries no count", () => {
    const db = openDatabase(":memory:");
    const sessionId = createChatSession(db, { agentConfig: {} });
    appendChatTurn(db, { sessionId, role: "assistant", content: "old", tokensUsed: 1, trace: { reasoningSteps: [], toolCalls: [{ id: "c", name: "t", status: "done", iteration: 1 }] } });
    expect(getChatTurns(db, sessionId)[0]?.trace?.iterations).toBeUndefined();
  });
});
