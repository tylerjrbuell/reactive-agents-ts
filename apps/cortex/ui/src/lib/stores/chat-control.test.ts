import { afterEach, describe, expect, it } from "bun:test";
import { get } from "svelte/store";
import type { RunControlApplied } from "@reactive-agents/ui-core";
import { answersPhase, canTerminate, chatApplied, chatPendingNote, controlFactsOfStreamEvent, hasRunningTool, onChatControlEvent } from "./chat-control.js";
import { interruptPhase, interruptTurn, releaseHeldInterrupt } from "./chat-interrupt.js";
import { streamAssistantTurn } from "./chat-stream.js";
import type { ChatTurn } from "./chat-store.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  releaseHeldInterrupt();
});

const sse = (e: object) => `data: ${JSON.stringify(e)}\n\n`;

async function stream(lines: string[]): Promise<void> {
  const enc = new TextEncoder();
  globalThis.fetch = Object.assign(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (const l of lines) c.enqueue(enc.encode(l));
            c.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      ),
    { preconnect: (): void => {} },
  );
  let turns: ChatTurn[] = [{ id: 1, role: "assistant", content: "", tokensUsed: 0, ts: 1, streaming: true }];
  await streamAssistantTurn({ endpoint: "http://x/stream", body: {}, signal: new AbortController().signal, assistantTurnId: 1, apply: (f) => (turns = f(turns)) });
}

const applied: RunControlApplied = { _tag: "RunControlApplied", kind: "stop", requestedAt: 1_000, appliedAt: 1_230, latencyMs: 230 };

describe("RunControlApplied on the chat stream", () => {
  it("releases the held Stop at once (before the stream ends) and records the framework's latency", async () => {
    const landed: unknown[] = [];
    await interruptTurn("stopping", async () => ({ ok: true as const, pending: true }), (a) => landed.push(a));
    expect(get(interruptPhase)).toBe("stopping");
    let seenWhileOpen: string | undefined;
    const enc = new TextEncoder();
    globalThis.fetch = Object.assign(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(c) {
              c.enqueue(enc.encode(sse({ _tag: "RunControlRequested", kind: "stop", requestedAt: 1_000 })));
              c.enqueue(enc.encode(sse(applied)));
              await new Promise((r) => setTimeout(r, 20));
              seenWhileOpen = get(interruptPhase);
              c.enqueue(enc.encode(sse({ _tag: "StreamCancelled", reason: "user", iterationsCompleted: 0 })));
              c.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      { preconnect: (): void => {} },
    );
    let turns: ChatTurn[] = [{ id: 1, role: "assistant", content: "", tokensUsed: 0, ts: 1, streaming: true }];
    await streamAssistantTurn({ endpoint: "http://x/stream", body: {}, signal: new AbortController().signal, assistantTurnId: 1, apply: (f) => (turns = f(turns)) });
    expect(seenWhileOpen).toBe("idle");
    expect(landed).toHaveLength(1);
    expect(get(chatApplied)).toEqual({ kind: "stop", latencyMs: 230 });
  });

  it("no event: the phase is held until the stream's end releases it, as before", async () => {
    await interruptTurn("stopping", async () => ({ ok: true as const, pending: true }));
    await stream([sse({ _tag: "TextDelta", text: "hi" })]);
    expect(get(interruptPhase)).toBe("stopping");
    releaseHeldInterrupt();
    expect(get(interruptPhase)).toBe("idle");
  });

  it("an Applied of another kind leaves the phase pending (a Stop does not answer a Pause)", async () => {
    await interruptTurn("pausing", async () => ({ ok: true as const, pending: true }));
    onChatControlEvent({ type: "RunControlApplied", kind: "stop", at: 1, latencyMs: 5 });
    expect(get(interruptPhase)).toBe("pausing");
    onChatControlEvent({ type: "RunControlApplied", kind: "terminate", at: 2, latencyMs: 9 });
    expect(get(interruptPhase)).toBe("idle");
  });
});

describe("chat control helpers", () => {
  it("maps the typed control events with the desk run view's mapping", () => {
    expect(controlFactsOfStreamEvent({ _tag: "RunControlRequested", kind: "pause", requestedAt: 5 })).toEqual({ type: "RunControlRequested", kind: "pause", at: 5 });
    expect(controlFactsOfStreamEvent(applied)).toEqual({ type: "RunControlApplied", kind: "stop", at: 1_230, latencyMs: 230 });
  });

  it("answersPhase / canTerminate / hasRunningTool", () => {
    expect(answersPhase("stopping", "stop")).toBe(true);
    expect(answersPhase("pausing", "stop")).toBe(false);
    expect(answersPhase("idle", "terminate")).toBe(false);
    expect(canTerminate("stopping", true)).toBe(true);
    expect(canTerminate("stopping", false)).toBe(false);
    expect(canTerminate("idle", true)).toBe(false);
    expect(hasRunningTool([{ toolCalls: [{ status: "done" }, { status: "running" }] }])).toBe(true);
    expect(hasRunningTool([{ toolCalls: [{ status: "done" }] }, {}])).toBe(false);
  });

  it("the wait is explained only for a running tool, after the note delay", () => {
    expect(chatPendingNote("stopping", 500, true)).toBeNull();
    expect(chatPendingNote("stopping", 2_000, false)).toBeNull();
    expect(chatPendingNote("stopping", 2_000, true)).toContain("running tool");
    expect(chatPendingNote("pausing", 2_000, true)).toContain("pause");
    expect(chatPendingNote("idle", 9_000, true)).toBeNull();
  });
});
