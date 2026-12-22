// Run: bun run repo test apps/cortex/ui/src/lib/stores/chat-session-meta.test.ts
import { describe, expect, it } from "bun:test";
import { patchChatSessionMeta, upsertChatSessionMeta } from "./chat-session-meta.js";
import type { ChatSession } from "./chat-types.js";

const baseSession = (overrides: Partial<ChatSession> = {}): ChatSession => ({
  sessionId: "s1",
  name: "Chat 1",
  agentConfig: { provider: "anthropic", toolPosture: "auto" },
  mode: "execute",
  createdAt: 100,
  lastUsedAt: 200,
  ...overrides,
});

describe("chat-session-meta helpers", () => {
  it("upserts fetched session metadata when missing from sessions list", () => {
    const next = upsertChatSessionMeta([], {
      ...baseSession({ sessionId: "bot-home-1", mode: "plan", agentConfig: { provider: "openai", toolPosture: "read-only" } }),
    });
    expect(next).toHaveLength(1);
    expect(next[0]!.sessionId).toBe("bot-home-1");
    expect(next[0]!.mode).toBe("plan");
    expect(next[0]!.agentConfig.toolPosture).toBe("read-only");
  }, 15000);

  it("updates existing session metadata in place without duplicating entries", () => {
    const existing = [baseSession({ sessionId: "s1" }), baseSession({ sessionId: "s2", name: "Chat 2" })];
    const next = upsertChatSessionMeta(existing, {
      ...baseSession({ sessionId: "s1", mode: "plan", agentConfig: { provider: "anthropic", toolPosture: "explicit" } }),
    });
    expect(next).toHaveLength(2);
    expect(next[0]!.mode).toBe("plan");
    expect(next[0]!.agentConfig.toolPosture).toBe("explicit");
    expect(next[1]!.sessionId).toBe("s2");
  }, 15000);

  it("optimistically patches agentConfig on the target session", () => {
    const existing = [baseSession({ sessionId: "s1" })];
    const next = patchChatSessionMeta(existing, "s1", { toolPosture: "read-only", enableTools: true });
    expect(next[0]!.agentConfig.toolPosture).toBe("read-only");
    expect(next[0]!.agentConfig.enableTools).toBe(true);
    expect(next[0]!.agentConfig.provider).toBe("anthropic");
  }, 15000);
});
