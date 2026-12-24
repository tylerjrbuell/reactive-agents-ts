// Run: bun test apps/cortex/server/tests/chat-shaped-reply-persist.test.ts --timeout 30000
//
// A chat turn whose final text is a tool call written as text (a small model writing
// `{"name":"server/tool","arguments":{...}}` instead of a native call) used to vanish: the UI showed
// the streamed turn, `persistChatTurn` skipped the whole exchange, and a reload (or
// `GET /api/chat/sessions/:id`) came back with `turns: []` (QA round 5, lane B, sessions
// 01MAMR4R6N... and 01MAMRE6EQ...). The exchange is the user's conversation and is stored; the
// model-visible history is filtered on the read side (`turnsToChatMessages`).
//
// Why the older test passed: it called the private `persistTurn` with a hand-built string and
// asserted the skip. This one drives the real session service and the real engine end to end.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { applySchema } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { ChatSessionService, turnsToChatMessages } from "../services/chat-session-service.js";

let db: Database;
let svc: ChatSessionService;

beforeAll(() => {
  db = new Database(":memory:");
  applySchema(db);
  svc = new ChatSessionService(db);
});

afterAll(async () => {
  await svc.disposeAll();
  db.close();
});

// The exact shape qwen3 produced in the QA runs: a call plus a fabricated `response`.
const SHAPED = '{"name": "qaechoa/echo_stamp", "arguments": {"text": "hello"}, "response": "echo_stamp: hello"}';

const config = {
  provider: "test",
  model: "test-model",
  // The direct conversational path hands the model's text straight to the persist step, so the
  // test reaches the exact boundary the QA runs hit without depending on how the kernel scores the text.
  enableTools: false,
  strategy: "reactive",
  maxIterations: 4,
  testScenario: [{ text: SHAPED }],
};

const drain = async (id: string, msg: string): Promise<void> => {
  for await (const _ of svc.chatStream(id, msg)) void _;
};

describe("a tool-call-shaped final reply is still a stored turn", () => {
  it("a reload shows the exchange, and model history still excludes the shaped reply", async () => {
    const id = await svc.createSession({ name: "shaped", agentConfig: config });
    await drain(id, "Call the echo tool with hello.");

    const stored = getChatTurns(db, id);
    expect(stored.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(stored[0]?.content).toBe("Call the echo tool with hello.");
    expect(stored[1]?.content).toBe(SHAPED);

    // What a page reload reads (`GET /api/chat/sessions/:id` returns these rows).
    await svc.disposeAll();
    const reloaded = await svc.getSession(id);
    expect(reloaded?.turns.map((t) => t.content)).toEqual(["Call the echo tool with hello.", SHAPED]);

    // The model never sees the shaped reply (or the user row it answered) when the session rebuilds.
    expect(turnsToChatMessages(getChatTurns(db, id))).toEqual([]);
  }, 30_000);
});
