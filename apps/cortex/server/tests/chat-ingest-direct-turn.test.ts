// Run: bun run repo test apps/cortex/server/tests/chat-ingest-direct-turn.test.ts
//
// A plain conversational (direct-llm) chat turn starts no run, but the framework still publishes its
// `ChatTurn` events with the placeholder taskId "chat". Ingest must not turn that into a run row:
// it would never end, and the top bar would show "1 agent running" forever.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import type { AgentEvent } from "@reactive-agents/core";
import { attachChatIngest, type ChatIngestSink } from "../services/chat-ingest.js";
import type { CortexIngestMessage } from "../types.js";

function harness() {
  const sent: { runId: string; tag: string }[] = [];
  const sink: ChatIngestSink = {
    handleEvent: (_agentId, runId, msg: CortexIngestMessage) => {
      sent.push({ runId, tag: (msg.event as { _tag: string })._tag });
      return Effect.void;
    },
  };
  let handler: (e: AgentEvent) => void = () => {};
  const agent = { subscribe: async (h: (e: AgentEvent) => void) => ((handler = h), () => {}) };
  const emit = (e: Record<string, unknown>) => handler(e as unknown as AgentEvent);
  return { sent, sink, agent, emit };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const turn = (role: string, routedVia: string, taskId: string) => ({ _tag: "ChatTurn", taskId, sessionId: "s", routedVia, role, content: "hi" });

describe("chat ingest of direct-llm turns", () => {
  it("files no run for the ChatTurn events of a direct-llm turn", async () => {
    const h = harness();
    await attachChatIngest(h.agent, h.sink, { sessionId: "s", stableAgentId: "chat-agent" });
    h.emit(turn("user", "direct-llm", "chat"));
    h.emit(turn("assistant", "direct-llm", "chat"));
    await flush();
    expect(h.sent).toEqual([]);
  });

  it("still files the ChatTurn events of a react-loop turn under its run", async () => {
    const h = harness();
    await attachChatIngest(h.agent, h.sink, { sessionId: "s", stableAgentId: "chat-agent" });
    h.emit({ _tag: "AgentStarted", taskId: "root-1", agentId: "chat-agent" });
    h.emit(turn("user", "react-loop", "root-1"));
    await flush();
    expect(h.sent.map((s) => [s.runId, s.tag])).toEqual([["root-1", "AgentStarted"], ["root-1", "ChatTurn"]]);
  });
});
