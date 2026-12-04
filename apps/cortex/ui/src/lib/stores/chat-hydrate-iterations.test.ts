import { describe, expect, it } from "bun:test";
import { hydrateTurn, type ChatTurn } from "./chat-store.js";

describe("a reloaded turn's iteration count", () => {
  it("shows the count the live footer showed", () => {
    const turn = hydrateTurn({ id: 2, role: "assistant", content: "x", tokensUsed: 0, ts: 5, trace: { reasoningSteps: [], toolCalls: [], iterations: 7 } } as ChatTurn & { trace: never });
    expect(turn.iterations).toBe(7);
  });

  it("keeps the iteration budget with the count, so 'N of M' survives a reload", () => {
    const turn = hydrateTurn({ id: 4, role: "assistant", content: "x", tokensUsed: 0, ts: 5, trace: { reasoningSteps: [], toolCalls: [], iterations: 7, maxIterations: 10 } } as ChatTurn & { trace: never });
    expect(turn).toMatchObject({ iterations: 7, maxIterations: 10 });
  });

  it("an older row carries none", () => {
    const turn = hydrateTurn({ id: 3, role: "assistant", content: "x", tokensUsed: 0, ts: 5, trace: { reasoningSteps: [], toolCalls: [] } } as ChatTurn & { trace: never });
    expect(turn.iterations).toBeUndefined();
  });
});
