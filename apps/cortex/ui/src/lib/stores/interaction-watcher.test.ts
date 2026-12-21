import { describe, expect, test, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { get } from "svelte/store";
import { startInteractionWatcher, pendingInteractions } from "./interaction-watcher.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  pendingInteractions.set([]);
});

describe("interaction-watcher (WS push invalidation, zero setInterval)", () => {
  test("contains zero setInterval polling loops", () => {
    const src = readFileSync(resolve(import.meta.dir, "interaction-watcher.ts"), "utf-8");
    expect(src).not.toMatch(/\bsetInterval\s*\(/);
  });

  test("fetches once on start and refreshes on push invalidation without idle polling", async () => {
    let calls = 0;
    let empty = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("pending-interactions")) {
        calls += 1;
        return new Response(
          JSON.stringify({
            interactions: empty
              ? []
              : [
                  {
                    runId: "r1",
                    interactionId: "i1",
                    kind: "choice",
                    prompt: "Pick",
                    schema: { options: ["a"] },
                    task: "t",
                    updatedAt: 1,
                  },
                ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const listeners: (() => void)[] = [];
    const stop = startInteractionWatcher({
      subscribe: (onPush) => {
        listeners.push(onPush);
        return () => {
          const idx = listeners.indexOf(onPush);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    expect(get(pendingInteractions).length).toBe(1);
    expect(get(pendingInteractions)[0]?.interactionId).toBe("i1");

    // Idle wait causes zero extra fetches (no setInterval)
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(1);

    // Push invalidation refreshes immediately
    empty = true;
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(2);
    expect(get(pendingInteractions).length).toBe(0);

    stop();
  });
});
