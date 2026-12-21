import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { get } from "svelte/store";
import { budgetState, startBudgetWatcher } from "./budget-watcher.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  budgetState.set(null);
});

describe("budget-watcher (WS push invalidation, zero setInterval)", () => {
  test("contains zero setInterval polling loops", () => {
    const src = readFileSync(resolve(import.meta.dir, "budget-watcher.ts"), "utf-8");
    expect(src).not.toMatch(/\bsetInterval\s*\(/);
  });

  test("fetches once on start and refreshes on push invalidation without idle polling", async () => {
    let calls = 0;
    let maxBudgets = 10;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/budgets")) {
        calls += 1;
        return new Response(
          JSON.stringify({ budgets: [], events: [], maxBudgets, generatedAt: Date.now() }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const listeners: (() => void)[] = [];
    const stop = startBudgetWatcher({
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
    expect(get(budgetState)?.maxBudgets).toBe(10);

    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(1);

    maxBudgets = 12;
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(2);
    expect(get(budgetState)?.maxBudgets).toBe(12);

    stop();
  });
});
