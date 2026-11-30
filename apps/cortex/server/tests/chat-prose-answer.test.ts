// Run: bun run repo test apps/cortex/server/tests/chat-prose-answer.test.ts
//
// A chat turn with no outputSchema configured answers in prose, with and without tools, and
// whether the session config carries an empty outputSchema (what a Lab import with no schema yields).
import { describe, expect, it } from "bun:test";
import { rmDbFiles, tmpDbPath } from "./helpers/tmp-db.js";
import { openDatabase } from "../db/schema.js";
import { ChatSessionService } from "../services/chat-session-service.js";

const PROSE = "Bitcoin is trading near 90,000 dollars today.";

function setup() {
  const path = tmpDbPath("chat-prose-answer");
  const db = openDatabase(path);
  return { svc: new ChatSessionService(db), cleanup: () => (db.close(), rmDbFiles(path)) };
}

const looksStructured = (s: string): boolean => /^\s*[{[]/.test(s);

describe("chat final answer is prose without an outputSchema", () => {
  for (const [label, extra] of [
    ["no schema key", {}],
    ["empty-string outputSchema", { outputSchema: "" }],
    ["empty-object outputSchema", { outputSchema: {} }],
  ] as const) {
    it(`tools on, ${label}`, async () => {
      const { svc, cleanup } = setup();
      try {
        const id = await svc.createSession({
          agentConfig: {
            provider: "test", model: "test-model", tools: ["file-read"], ...extra,
            testScenario: [{ toolCall: { name: "file-read", args: { path: "/nope.txt" } } }, { text: PROSE }],
          },
        });
        const reply = await svc.chat(id, "what is bitcoin worth?");
        expect(looksStructured(reply.reply)).toBe(false);
        expect(reply.reply).toContain("Bitcoin");
      } finally { cleanup(); }
    }, 60_000);
  }
  it("tools off", async () => {
    const { svc, cleanup } = setup();
    try {
      const id = await svc.createSession({ agentConfig: { provider: "test", model: "test-model", enableTools: false, testScenario: [{ text: PROSE }] } });
      const reply = await svc.chat(id, "hi");
      expect(reply.reply).toBe(PROSE);
    } finally { cleanup(); }
  }, 60_000);
});
