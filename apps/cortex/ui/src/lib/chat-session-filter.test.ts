import { describe, expect, it } from "bun:test";
import { filterGeneralChatSessions, isBotManagedChatSession } from "./chat-session-filter.js";

describe("chat-session-filter", () => {
  it("identifies Bot Home Chat and dynamic Bot Worker sessions as bot-managed", () => {
    expect(isBotManagedChatSession({ agentConfig: { isBotHomeChat: true, botId: "bot-1" } })).toBe(true);
    expect(isBotManagedChatSession({ agentConfig: { botId: "bot-legacy" } })).toBe(true);
    expect(isBotManagedChatSession({ agentConfig: { isBotWorkerChat: true, workerId: "wrk_1", parentBotId: "bot-1" } })).toBe(true);
    expect(isBotManagedChatSession({ agentConfig: { workerId: "wrk_2" } })).toBe(true);
    expect(isBotManagedChatSession({ agentConfig: { parentBotId: "bot-1" } })).toBe(true);
  });

  it("treats plain /chat sessions and saved-agent bound chats as general chat sessions", () => {
    expect(isBotManagedChatSession({ agentConfig: { provider: "anthropic", toolPosture: "auto" } })).toBe(false);
    expect(isBotManagedChatSession({ agentConfig: { boundAgent: { id: "lab-agent", name: "Lab Agent" } } })).toBe(false);
    expect(isBotManagedChatSession({ agentConfig: {} })).toBe(false);
    expect(isBotManagedChatSession({})).toBe(false);
  });

  it("filters out Bot Home Chats and Bot Workers while preserving general chat order", () => {
    const sessions = [
      { sessionId: "s-general-1", agentConfig: { provider: "test" } },
      { sessionId: "s-bot-home", agentConfig: { provider: "test", isBotHomeChat: true, botId: "research-bot" } },
      { sessionId: "s-worker", agentConfig: { provider: "test", isBotWorkerChat: true, parentBotId: "research-bot", workerId: "wrk_a" } },
      { sessionId: "s-general-2", agentConfig: { provider: "anthropic", toolPosture: "explicit" } },
    ];
    expect(filterGeneralChatSessions(sessions).map((s) => s.sessionId)).toEqual([
      "s-general-1",
      "s-general-2",
    ]);
  });
});
