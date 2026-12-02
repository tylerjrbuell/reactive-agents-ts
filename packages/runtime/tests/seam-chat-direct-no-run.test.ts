// Run: bun test packages/runtime/tests/seam-chat-direct-no-run.test.ts --timeout 20000
//
// Seam pin (chat/engine.ts `#turn` direct path -> `#publishTurns`): a direct-llm
// chat turn starts no run, so its published `ChatTurn` pair must not name one.
//
// Defect (2026-12-01, reported by Cortex): the direct path published its
// `ChatTurn` events under the placeholder taskId "chat". Every consumer that
// files events by `taskId` then created a run named "chat" that nothing ever
// ended; Cortex had to drop `routedVia === "direct-llm"` turns and close the
// phantom row at boot.
//
// Contract: the direct-llm `ChatTurn` carries `taskId: ""` (the core type
// still requires the field; empty means "no run"), and `routedVia:
// "direct-llm"`. The tool path keeps the run's real taskId.
//
// RED-ON-CUT: restoring `"chat"` as the direct path's taskId in
// chat/engine.ts fails D1.
import { describe, expect, it } from "bun:test";
import type { ChatTurnEvent } from "@reactive-agents/core";
import { ChatEngine } from "../src/chat/engine.js";

describe("seam: a direct-llm chat turn names no run", () => {
  it("D1: both published ChatTurn events carry an empty taskId", async () => {
    const published: ChatTurnEvent[] = [];
    const engine = new ChatEngine(
      {
        complete: async () => ({ message: "hi there", tokens: 3 }),
        publishTurn: async (turn) => {
          published.push(turn);
        },
      },
      { sessionId: "sess_direct_no_run" },
    );
    await engine.turn("hello", { useTools: false });
    expect(published.map((t) => t.role)).toEqual(["user", "assistant"]);
    for (const turn of published) {
      expect(turn.routedVia).toBe("direct-llm");
      expect(turn.taskId).toBe("");
      expect(turn.sessionId).toBe("sess_direct_no_run");
    }
  });
});
