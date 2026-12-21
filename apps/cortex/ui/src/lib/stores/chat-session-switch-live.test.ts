import { afterEach, describe, expect, it } from "bun:test";
import { get } from "svelte/store";
import { chatStore } from "./chat-store.js";

type FetchFn = typeof fetch;
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function controllableSse(): {
  readonly response: Response;
  readonly push: (frame: string) => void;
  readonly close: () => void;
} {
  const enc = new TextEncoder();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
    cancel() {
      closed = true;
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }),
    push(frame: string) {
      if (!closed) ctrl.enqueue(enc.encode(frame));
    },
    close() {
      if (!closed) {
        closed = true;
        ctrl.close();
      }
    },
  };
}

describe("chatStore rapid switching across Bot Home Chats & live Subagent Workers", () => {
  it("prevents stale-response overwrite, rehydrates live subagent tokens/tools without duplicate user turns, and restores Bot A live progress on return", async () => {
    let resolveSlowBotB!: (res: Response) => void;
    const slowBotBPromise = new Promise<Response>((r) => {
      resolveSlowBotB = r;
    });

    const botAStream1 = controllableSse();
    const botAStream2 = controllableSse();
    const workerStream = controllableSse();
    let botAAttachCount = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith("/api/chat/sessions")) {
        return json([
          { sessionId: "bot-a-home", name: "Bot A Home", agentConfig: { isBotHomeChat: true, botId: "bot-a" }, createdAt: 1, lastUsedAt: 1 },
          { sessionId: "worker-1", name: "Worker 1", agentConfig: { isBotWorker: true, botId: "bot-a" }, createdAt: 1, lastUsedAt: 1 },
          { sessionId: "bot-b-home", name: "Bot B Home", agentConfig: { isBotHomeChat: true, botId: "bot-b" }, createdAt: 1, lastUsedAt: 1 },
        ]);
      }

      if (url.endsWith("/api/chat/sessions/bot-a-home")) {
        return json({
          sessionId: "bot-a-home",
          name: "Bot A Home",
          agentConfig: { isBotHomeChat: true, botId: "bot-a" },
          createdAt: 1,
          lastUsedAt: 1,
          turns: [{ id: 1, role: "user", content: "Old question", tokensUsed: 0, ts: 10 }, { id: 2, role: "assistant", content: "Old answer", tokensUsed: 5, ts: 20 }],
          activeTurn: {
            active: true,
            message: "Coordinate BTC and ETH research",
            startedAt: 100,
            liveSnapshot: {
              content: "Spawning research subagents...",
              tokensUsed: 42,
              toolCalls: [{ id: "tc-spawn", name: "spawn-agent", status: "done", iteration: 1 }],
              reasoningSteps: [{ iteration: 1, thought: "Delegating BTC research to a worker." }],
              eventCount: 3,
            },
          },
        });
      }

      if (url.endsWith("/api/chat/sessions/worker-1")) {
        return json({
          sessionId: "worker-1",
          name: "Worker 1",
          agentConfig: { isBotWorker: true, botId: "bot-a" },
          createdAt: 1,
          lastUsedAt: 1,
          turns: [{ id: 10, role: "user", content: "Analyze BTC 24h volume", tokensUsed: 0, ts: 110 }],
          activeTurn: {
            active: true,
            message: "Analyze BTC 24h volume",
            startedAt: 110,
            userTurnPersisted: true,
            liveSnapshot: {
              content: "Checking BTC volume...",
              tokensUsed: 120,
              toolCalls: [{ id: "tc-w1", name: "web-search", status: "running", iteration: 1, args: { query: "BTC" } }],
              reasoningSteps: [{ iteration: 1, thought: "Querying spot volume." }],
              eventCount: 4,
            },
          },
        });
      }

      if (url.endsWith("/api/chat/sessions/bot-b-home")) {
        // Respect AbortSignal when caller switches away before slow response resolves
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return slowBotBPromise;
      }

      if (url.includes("/bot-a-home/chat/stream/active")) {
        botAAttachCount += 1;
        return botAAttachCount === 1 ? botAStream1.response : botAStream2.response;
      }

      if (url.includes("/worker-1/chat/stream/active")) {
        return workerStream.response;
      }

      return json({ active: false });
    }) as unknown as FetchFn;

    await chatStore.loadSessions();

    // 1. Select Bot A Home Chat (actively streaming)
    await chatStore.selectSession("bot-a-home");
    let state = get(chatStore);
    expect(state.activeSessionId).toBe("bot-a-home");
    expect(state.sending).toBe(true);
    // Persisted 2 turns + resumed user + resumed streaming assistant = 4 turns
    expect(state.activeTurns).toHaveLength(4);
    expect(state.activeTurns[3]?.streaming).toBe(true);
    expect(state.activeTurns[3]?.content).toBe("Spawning research subagents...");
    expect(state.activeTurns[3]?.toolCalls?.[0]?.name).toBe("spawn-agent");

    // 2. Switch to running Subagent Worker 1
    await chatStore.selectSession("worker-1");
    state = get(chatStore);
    expect(state.activeSessionId).toBe("worker-1");
    expect(state.sending).toBe(true);
    // Persisted user turn (1) + streaming assistant turn (1) = 2 turns (NO duplicate user bubble!)
    expect(state.activeTurns).toHaveLength(2);
    expect(state.activeTurns[0]).toMatchObject({ role: "user", content: "Analyze BTC 24h volume" });
    expect(state.activeTurns[1]).toMatchObject({
      role: "assistant",
      streaming: true,
      content: "Checking BTC volume...",
    });
    expect(state.activeTurns[1]?.toolCalls?.[0]).toMatchObject({ name: "web-search", status: "running" });

    // Stream live events into Worker 1 while viewing it
    workerStream.push('id: 0\ndata: {"_tag":"ToolCallStarted","toolName":"web-search","callId":"tc-w1","args":{"query":"BTC"}}\n\n');
    workerStream.push('id: 1\ndata: {"_tag":"ToolCallCompleted","toolName":"web-search","callId":"tc-w1","success":true,"durationMs":50,"result":"$42.5B"}\n\n');
    workerStream.push('id: 2\ndata: {"_tag":"TextDelta","text":"BTC volume is $42.5B."}\n\n');
    await new Promise((r) => setTimeout(r, 30));

    state = get(chatStore);
    expect(state.activeSessionId).toBe("worker-1");
    const liveWorkerAssistant = state.activeTurns[1];
    expect(liveWorkerAssistant?.toolCalls?.some((c) => c.name === "web-search" && c.status === "done")).toBe(true);
    expect((liveWorkerAssistant?.liveText ?? liveWorkerAssistant?.content) || "").toContain("$42.5B");

    // 3. Rapidly switch to Bot B Home Chat (slow fetch), then IMMEDIATELY back to Bot A Home Chat before Bot B resolves!
    const botBSelect = chatStore.selectSession("bot-b-home");
    const botAReturn = chatStore.selectSession("bot-a-home");

    // Resolve stale Bot B response AFTER switching back to Bot A
    resolveSlowBotB(
      json({
        sessionId: "bot-b-home",
        name: "Bot B Home",
        agentConfig: { isBotHomeChat: true, botId: "bot-b" },
        createdAt: 1,
        lastUsedAt: 1,
        turns: [{ id: 99, role: "user", content: "STALE BOT B CONTENT", tokensUsed: 0, ts: 999 }],
      }),
    );

    await Promise.all([botBSelect, botAReturn]);

    // Bot A is active, Bot B's stale response did NOT overwrite it, AND Bot A's live turn re-attached!
    state = get(chatStore);
    expect(state.activeSessionId).toBe("bot-a-home");
    expect(state.sending).toBe(true);
    expect(state.activeTurns.some((t) => t.content.includes("STALE BOT B"))).toBe(false);
    expect(state.activeTurns).toHaveLength(4);
    expect(state.activeTurns[3]?.streaming).toBe(true);
    expect(botAAttachCount).toBe(2);

    // Finish Bot A's second live stream cleanly
    botAStream2.push('id: 0\ndata: {"_tag":"TextDelta","text":"All subagents reported back."}\n\n');
    botAStream2.push('id: 1\ndata: {"_tag":"StreamCompleted","output":"All subagents reported back.","metadata":{"tokensUsed":88}}\n\n');
    botAStream2.close();
    botAStream1.close();
    workerStream.close();

    for (let i = 0; i < 50 && get(chatStore).sending; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    state = get(chatStore);
    expect(state.activeSessionId).toBe("bot-a-home");
    expect(state.sending).toBe(false);
    expect(state.activeTurns[3]?.content).toBe("All subagents reported back.");
  });
});
