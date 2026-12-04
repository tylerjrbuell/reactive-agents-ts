import { describe, expect, it } from "bun:test";
import { hydrateTurn, type ChatTurn } from "./chat-store.js";

describe("a reloaded turn's iteration count", () => {
  it("shows the count the live footer showed", () => {
    const turn = hydrateTurn({ id: 2, role: "assistant", content: "x", tokensUsed: 0, ts: 5, trace: { reasoningSteps: [], toolCalls: [], iterations: 7 } } as ChatTurn & { trace: never });
    expect(turn.iterations).toBe(7);
  });

  it("an older row carries none", () => {
    const turn = hydrateTurn({ id: 3, role: "assistant", content: "x", tokensUsed: 0, ts: 5, trace: { reasoningSteps: [], toolCalls: [] } } as ChatTurn & { trace: never });
    expect(turn.iterations).toBeUndefined();
  });
});
