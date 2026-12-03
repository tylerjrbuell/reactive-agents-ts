// A turn whose stream just ended carries its receipt and the run it is for, so the inspector's
// Receipt section can read the stored copy by that run and keep its card when the server's row
// replaces the live turn (`chat-receipt.ts`). `runId` itself stays unset until the stored row.
import { afterEach, describe, expect, it } from "bun:test";
import { streamAssistantTurn } from "./chat-stream.js";
import type { ChatTurn } from "./chat-store.js";
import { chatReceiptKey, chatReceiptRunId, chatReceiptState, holdLiveReceipt } from "../chat-receipt.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const receipt = { verdict: "tool-grounded", confidence: 0.8, toolsUsed: ["file-read"], toolCallStats: { ok: 1, failed: 0 } };
const completed = (extra: Record<string, unknown>): string =>
  `data: ${JSON.stringify({ _tag: "StreamCompleted", output: "Done.", success: true, metadata: { duration: 10, cost: 0, tokensUsed: 5, stepsCount: 1 }, ...extra })}\n\n`;

async function run(lines: string[]): Promise<ChatTurn> {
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
  let turns: ChatTurn[] = [{ id: 1, role: "assistant", content: "", tokensUsed: 0, ts: 0, streaming: true }];
  await streamAssistantTurn({
    endpoint: "http://x/stream", body: {}, signal: new AbortController().signal, assistantTurnId: 1,
    apply: (f) => { turns = f(turns); },
  });
  return turns[0]!;
}

describe("a live turn's receipt and its run", () => {
  it("StreamCompleted puts the receipt and its run id on the turn; runId waits for the stored row", async () => {
    const t = await run([completed({ taskId: "01RUN", receipt })]);
    expect(t.receipt).toEqual(receipt);
    expect(t.liveRunId).toBe("01RUN");
    expect(t.runId).toBeUndefined();
    expect(chatReceiptRunId(t)).toBe("01RUN");
  });

  it("the section's run is the same before and after the stored row replaces the live turn", async () => {
    const live = await run([completed({ taskId: "01RUN", receipt })]);
    const storedRow: ChatTurn = { id: 7, role: "assistant", content: "Done.", tokensUsed: 5, ts: 1, runId: "01RUN" };
    expect(chatReceiptRunId(storedRow)).toBe(chatReceiptRunId(live));
    expect(chatReceiptKey(live)).toBe("01RUN:live");
    // The card shown for the live turn is still the one shown for the stored row, not "loading".
    const held = holdLiveReceipt(undefined, live);
    expect(chatReceiptState(storedRow, undefined, false, holdLiveReceipt(held, storedRow))).toMatchObject({ kind: "receipt", source: "live", receipt });
  });

  it("a completion with no receipt, or a paused one, names no run for the section", async () => {
    expect((await run([completed({ taskId: "01RUN" })])).liveRunId).toBeUndefined();
    const paused = await run([completed({ taskId: "01RUN", receipt, status: "awaiting-approval", pendingApproval: { runId: "d1", gateId: "g1", toolName: "file-write", args: {} } })]);
    expect(paused.liveRunId).toBeUndefined();
    expect(paused.receipt).toBeUndefined();
  });
});
