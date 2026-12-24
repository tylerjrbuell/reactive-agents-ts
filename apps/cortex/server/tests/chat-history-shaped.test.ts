import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";
import { openDatabase } from "../db/schema.js";
import { getChatTurns, type ChatTurnRow } from "../db/chat-queries.js";
import { ChatSessionService, turnsToChatMessages } from "../services/chat-session-service.js";

const DB = tmpDbPath("chat-shaped");
const SHAPED = '{"name":"web-search","parameters":{"query":"x"}}';
let db: ReturnType<typeof openDatabase>;
let svc: ChatSessionService;

beforeAll(() => {
  db = openDatabase(DB);
  svc = new ChatSessionService(db);
});
afterAll(() => {
  db.close();
  rmDbFiles(DB);
});

const row = (id: number, role: "user" | "assistant", content: string): ChatTurnRow =>
  ({ id, sessionId: "s", role, content, tokensUsed: 0, ts: id }) as ChatTurnRow;

describe("turnsToChatMessages", () => {
  it("drops shaped assistant row with its user row; keeps alternation", () => {
    const msgs = turnsToChatMessages([
      row(1, "user", "hi"),
      row(2, "assistant", "hello"),
      row(3, "user", "search"),
      row(4, "assistant", SHAPED),
      row(5, "user", "again"),
      row(6, "assistant", "ok"),
    ]);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(msgs.some((m) => m.content === SHAPED || m.content === "search")).toBe(false);
  });

  it("leaves legit JSON answers and prose untouched", () => {
    const msgs = turnsToChatMessages([
      row(1, "user", "q"),
      row(2, "assistant", '{"result":180}'),
      row(3, "user", "q2"),
      row(4, "assistant", 'Use {"a":1} in config.'),
    ]);
    expect(msgs).toHaveLength(4);
  });
});

describe("persistTurn", () => {
  it("stores a shaped reply too (the user saw it); only model history hides it", async () => {
    // End to end through the real engine: chat-shaped-reply-persist.test.ts.
    const id = await svc.createSession({ name: "S", agentConfig: { provider: "test", model: "test-model" } });
    const persist = (svc as unknown as { persistTurn: (s: string, u: string, r: string, t: number, tu?: string[]) => void }).persistTurn.bind(svc);
    persist(id, "go", "fine", 1);
    persist(id, "search", SHAPED, 1);
    expect(getChatTurns(db, id).map((t) => t.content)).toEqual(["go", "fine", "search", SHAPED]);
    expect(turnsToChatMessages(getChatTurns(db, id)).map((m) => m.content)).toEqual(["go", "fine"]);
  });
});
