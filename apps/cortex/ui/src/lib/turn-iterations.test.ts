import { afterEach, describe, expect, it } from "bun:test";
import { reactLoopChip, reactLoopOf, stopHeadline } from "@reactive-agents/ui-core";
import { streamAssistantTurn } from "./stores/chat-stream.js";
import type { ChatTurn } from "./stores/chat-store.js";
import { iterationCountOfTurn } from "./turn-iterations.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const sse = (e: object) => `data: ${JSON.stringify(e)}\n\n`;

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
  let turns: ChatTurn[] = [{ id: 1, role: "assistant", content: "", tokensUsed: 0, ts: 1, streaming: true }];
  await streamAssistantTurn({
    endpoint: "http://x/stream",
    body: {},
    signal: new AbortController().signal,
    assistantTurnId: 1,
    apply: (f) => {
      turns = f(turns);
    },
  });
  return turns[0]!;
}

describe("turn iterations", () => {
  it("keeps metadata.iterations and the cap apart from the step count", async () => {
    const turn = await run([
      sse({ _tag: "IterationProgress", iteration: 6, maxIterations: 10, status: "running" }),
      sse({ _tag: "StreamCompleted", output: "", metadata: { iterations: 10, stepsCount: 19 } }),
    ]);
    expect(turn.iterations).toBe(10);
    expect(turn.maxIterations).toBe(10);
    expect(turn.steps).toBe(19);
    expect(iterationCountOfTurn(turn)).toEqual({ iterations: 10, maxIterations: 10 });
  });

  it("does not report iterations as steps when stepsCount is absent", async () => {
    const turn = await run([sse({ _tag: "StreamCompleted", output: "", metadata: { iterations: 4 } })]);
    expect(turn.iterations).toBe(4);
    expect(turn.steps).toBeUndefined();
    expect(turn.maxIterations).toBeUndefined();
  });

  it("a max-iterations stop reads '10 of 10 iterations', not the loop's row count", () => {
    const count = iterationCountOfTurn({ iterations: 10, maxIterations: 10 });
    expect(stopHeadline("budget", { reason: "max_iterations", ...count })).toContain("(10 of 10 iterations)");
    const loop = reactLoopOf({
      ended: true,
      steps: [1, 2, 3, 4, 5, 6].map((n) => ({ iteration: n, thought: `t${n}` })),
      calls: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `c${n}`, iteration: n, name: "t", status: "done" as const })),
    });
    expect(reactLoopChip(loop, true)).toContain("6 iterations");
    expect(reactLoopChip(loop, true, count)).toBe("10 of 10 iterations, 1 tool");
  });
});
