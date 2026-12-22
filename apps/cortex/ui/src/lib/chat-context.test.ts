import { describe, expect, it } from "bun:test";
import { carryContext, latestContext, preferPeakContext } from "./chat-context.js";
import type { ChatContext, ChatTurn } from "./stores/chat-store.js";

const ctx = (pct: number): ChatContext => ({ tokensUsed: pct * 10, windowTokens: 1000, utilizationPct: pct, level: "low" });
const turn = (id: number, role: "user" | "assistant", context?: ChatContext): ChatTurn =>
  ({ id, role, content: "x", tokensUsed: 0, ts: 0, ...(context ? { context } : {}) }) as ChatTurn;

describe("latestContext", () => {
  it("is the newest reading, skipping turns without one (idle and mid-run keep the previous)", () => {
    const turns = [turn(1, "user"), turn(2, "assistant", ctx(20)), turn(3, "user"), turn(4, "assistant")];
    expect(latestContext(turns)?.utilizationPct).toBe(20);
  });
  it("a newer reading replaces the previous", () => {
    expect(latestContext([turn(2, "assistant", ctx(20)), turn(4, "assistant", ctx(35))])?.utilizationPct).toBe(35);
  });
  it("is undefined when no turn has a reading", () => {
    expect(latestContext([turn(1, "user")])).toBeUndefined();
  });
});

describe("carryContext", () => {
  it("re-attaches the local reading when server rows carry none", () => {
    const local = [turn(1, "user"), turn(2, "assistant", ctx(40))];
    const server = [turn(11, "user"), turn(12, "assistant")];
    expect(latestContext(carryContext(local, server))?.utilizationPct).toBe(40);
  });
  it("prefers the server's persisted reading", () => {
    const local = [turn(2, "assistant", ctx(40))];
    const server = [turn(12, "assistant", ctx(55))];
    expect(latestContext(carryContext(local, server))?.utilizationPct).toBe(55);
  });
  it("hydrating from persisted turns alone yields the last reading", () => {
    expect(latestContext(carryContext([], [turn(1, "assistant", ctx(12)), turn(2, "assistant")]))?.utilizationPct).toBe(12);
  });
  it("never resurrects a pre-compaction reading after a compaction", () => {
    const beforeCompact = [turn(1, "user"), turn(2, "assistant", ctx(80))];
    const afterCompact = [turn(11, "user"), turn(12, "assistant")];
    expect(latestContext(carryContext(beforeCompact, afterCompact, { afterCompaction: true }))).toBeUndefined();
  });
  it("still carries a reading across an ordinary refresh", () => {
    const beforeRefresh = [turn(1, "user"), turn(2, "assistant", ctx(80))];
    const afterRefresh = [turn(1, "user"), turn(2, "assistant")];
    expect(latestContext(carryContext(beforeRefresh, afterRefresh))?.utilizationPct).toBe(80);
  });
  it("uses the compaction's own estimate when the server sent one", () => {
    const afterCompact = [turn(11, "user"), turn(12, "assistant", { tokensUsed: 900, estimated: true } as ChatContext)];
    expect(latestContext(carryContext([turn(2, "assistant", ctx(80))], afterCompact, { afterCompaction: true }))?.tokensUsed).toBe(900);
  });
  it("preserves settled in-turn compaction metadata across an ordinary refresh when the server row omits it", () => {
    const comp = { phase: "done" as const, tokensBefore: 50_000, tokensAfter: 8_000, iteration: 3 };
    const local = [turn(1, "user"), { ...turn(2, "assistant", ctx(30)), compaction: comp }];
    const server = [turn(11, "user"), turn(12, "assistant", ctx(30))];
    expect(carryContext(local, server)[1]?.compaction).toEqual(comp);
  });
  it("prefers server-persisted compaction metadata and never carries it across manual compaction", () => {
    const localComp = { phase: "done" as const, tokensBefore: 50_000, tokensAfter: 8_000 };
    const serverComp = { phase: "done" as const, tokensBefore: 51_000, tokensAfter: 7_500 };
    const local = [turn(1, "user"), { ...turn(2, "assistant"), compaction: localComp }];
    const server = [turn(11, "user"), { ...turn(12, "assistant"), compaction: serverComp }];
    expect(carryContext(local, server)[1]?.compaction).toEqual(serverComp);
    expect(carryContext(local, [turn(11, "user"), turn(12, "assistant")], { afterCompaction: true })[1]?.compaction).toBeUndefined();
  });
});

describe("preferPeakContext", () => {
  it("keeps the peak turn reading when a tiny final wrap-up call reports 437 tokens", () => {
    const peak: ChatContext = { tokensUsed: 63_900, windowTokens: 1_000_000, utilizationPct: 6, level: "low" };
    const wrapUp: ChatContext = { tokensUsed: 437, windowTokens: 1_000_000, utilizationPct: 0, level: "low" };
    expect(preferPeakContext(peak, wrapUp)).toEqual(peak);
  });

  it("resets to the post-compaction reading when compacted is true", () => {
    const peak: ChatContext = { tokensUsed: 63_900, windowTokens: 1_000_000, utilizationPct: 6, level: "low" };
    const compacted: ChatContext = { tokensUsed: 8_000, windowTokens: 1_000_000, utilizationPct: 1, level: "low" };
    expect(preferPeakContext(peak, compacted, true)).toEqual(compacted);
  });
});
