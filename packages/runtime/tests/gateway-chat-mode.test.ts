import { describe, test, expect } from "bun:test";
import { GatewayChatManager } from "../src/gateway-context-formatting.js";
import type { ChatMessage } from "../src/chat.js";
import { sessionHistoryFromEvent } from "../src/agent/gateway-current-turn.js";

describe("GatewayChatManager multi-turn history", () => {
  test("second turn carries the first turn as structured session history on the event, not in the instruction", async () => {
    const instructions: string[] = [];
    const events: unknown[] = [];

    const deps = {
      agentId: "test",
      sessionTtlDays: 30,
      executeEvent: async (e: unknown, _s: string, instruction: string) => {
        events.push(e);
        instructions.push(instruction);
        return "Done.";
      },
      logEpisode: async () => {},
      saveSession: async () => {},
      findById: async () => null,
      getRecentEpisodes: async () => [],
      cleanup: async () => 0,
    };

    const mgr = new GatewayChatManager(deps);

    await mgr.handleMessage("+155", "what are my PRs?", "signal", "signal", {});
    await mgr.handleMessage("+155", "and the commits?", "signal", "signal", {});

    expect(instructions).toHaveLength(2);
    expect(instructions[1]).not.toContain("what are my PRs?");
    expect(instructions[1]).not.toContain("Conversation history");
    expect(instructions[1]).toContain("and the commits?");
    expect(sessionHistoryFromEvent(events[0])).toBeUndefined();
    expect(sessionHistoryFromEvent(events[1])?.map((m) => [m.role, m.content, m.sessionTurn])).toEqual([
      ["user", "what are my PRs?", true],
      ["assistant", "Done.", true],
    ]);
  });

  test("separate senders have independent histories", async () => {
    const deps = {
      agentId: "test",
      sessionTtlDays: 30,
      executeEvent: async () => "ok",
      logEpisode: async () => {},
      saveSession: async () => {},
      findById: async () => null,
      getRecentEpisodes: async () => [],
      cleanup: async () => 0,
    };

    const mgr = new GatewayChatManager(deps);
    await mgr.handleMessage("+111", "message from sender A", "signal", "signal", {});
    await mgr.handleMessage("+222", "message from sender B", "signal", "signal", {});

    const histA = await mgr.getOrLoadHistory("+111");
    const histB = await mgr.getOrLoadHistory("+222");

    expect(histA.some((m: ChatMessage) => m.content === "message from sender A")).toBe(true);
    expect(histA.some((m: ChatMessage) => m.content === "message from sender B")).toBe(false);
    expect(histB.some((m: ChatMessage) => m.content === "message from sender B")).toBe(true);
    expect(histB.some((m: ChatMessage) => m.content === "message from sender A")).toBe(false);
  });

  test("history loaded from store rides the first event as structured session history", async () => {
    const storedHistory: ChatMessage[] = [
      { role: "user", content: "old message from store", timestamp: 1000 },
      { role: "assistant", content: "old reply from store", timestamp: 1001 },
    ];
    const events: unknown[] = [];

    const deps = {
      agentId: "test",
      sessionTtlDays: 30,
      executeEvent: async (e: unknown) => {
        events.push(e);
        return "Done.";
      },
      logEpisode: async () => {},
      saveSession: async () => {},
      findById: async (_id: string) => ({ messages: storedHistory }),
      getRecentEpisodes: async () => [],
      cleanup: async () => 0,
    };

    const mgr = new GatewayChatManager(deps);
    await mgr.handleMessage("+155", "new question", "signal", "signal", {});

    expect(sessionHistoryFromEvent(events[0])?.map((m) => m.content)).toEqual([
      "old message from store",
      "old reply from store",
    ]);
  });
});

describe("GatewayOptions type acceptance", () => {
    test("builder accepts accessControl.mode task to preserve original behavior", async () => {
    const { ReactiveAgents } = await import("../src/builder.js");
    const builder = ReactiveAgents.create()
      .withName("test-task-mode")
      .withProvider("test")
      .withGateway({
        accessControl: {
          accessPolicy: "allowlist",
          allowedSenders: ["+15551234567"],
          mode: "task",
        },
      });
    expect(builder).toBeDefined();
  });
});
