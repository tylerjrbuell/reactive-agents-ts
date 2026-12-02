import { describe, expect, test } from "bun:test";
import { budgetAwareFetch, installBudgetFetch } from "./budget-fetch.js";
import { BUDGET_OVERRIDE_HEADER, type BudgetBlock } from "./budgets.js";

const block: BudgetBlock = { message: "Blocked by budget. Daily budget for all runs: $2.10 of $2.00.", overrideToken: "tok-1", budgets: [] };
const refusal = () => new Response(JSON.stringify({ error: block.message, blocked: block }), { status: 402, headers: { "Content-Type": "application/json" } });

/** A fetch that refuses until the override header arrives, recording what it saw. */
function server() {
  const seen: { url: string; override: string | null; body: unknown }[] = [];
  const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const override = new Headers(init?.headers).get(BUDGET_OVERRIDE_HEADER);
    seen.push({ url: String(input), override, body: init?.body });
    return override ? new Response(JSON.stringify({ runId: "r1" }), { status: 200 }) : refusal();
  }) as typeof fetch;
  return { base, seen };
}

describe("budgetAwareFetch", () => {
  test("passes every other response through untouched and never asks", async () => {
    let asked = 0;
    const f = budgetAwareFetch((async () => new Response("{}", { status: 500 })) as unknown as typeof fetch, async () => (asked++, true));
    expect((await f("/api/runs")).status).toBe(500);
    expect(asked).toBe(0);
  });

  test("on a refusal the person confirms: the same request goes again once, with the token", async () => {
    const { base, seen } = server();
    const asks: BudgetBlock[] = [];
    const f = budgetAwareFetch(base, async (b) => (asks.push(b), true));
    const res = await f("/api/runs", { method: "POST", body: JSON.stringify({ prompt: "hi" }), headers: { "Content-Type": "application/json" } });
    expect(res.status).toBe(200);
    expect(asks).toHaveLength(1);
    expect(seen.map((s) => s.override)).toEqual([null, "tok-1"]);
    expect(seen[1]?.body).toBe(seen[0]?.body);
  });

  test("when the person says no nothing is retried and the caller gets the 402 and its message", async () => {
    const { base, seen } = server();
    const f = budgetAwareFetch(base, async () => false);
    const res = await f("/api/runs", { method: "POST", body: "{}" });
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: string }).error).toContain("Blocked by budget");
    expect(seen).toHaveLength(1);
  });

  test("a 402 that is not a budget block is left alone", async () => {
    let asked = 0;
    const f = budgetAwareFetch((async () => new Response(JSON.stringify({ error: "payment needed" }), { status: 402 })) as unknown as typeof fetch, async () => (asked++, true));
    expect((await f("/x")).status).toBe(402);
    expect(asked).toBe(0);
  });

  test("a Request input is retried with its own copy of the body", async () => {
    const bodies: string[] = [];
    const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input as Request;
      bodies.push(await req.text());
      return new Headers(init?.headers).get(BUDGET_OVERRIDE_HEADER) || req.headers.get(BUDGET_OVERRIDE_HEADER) ? new Response("{}", { status: 200 }) : refusal();
    }) as typeof fetch;
    const f = budgetAwareFetch(base, async () => true);
    const res = await f(new Request("http://localhost/api/runs", { method: "POST", body: "payload" }));
    expect(res.status).toBe(200);
    expect(bodies).toEqual(["payload", "payload"]);
  });
});

describe("installBudgetFetch", () => {
  test("replaces fetch and restores it", async () => {
    const { base } = server();
    const target = { fetch: base };
    const restore = installBudgetFetch(async () => true, target);
    expect(target.fetch).not.toBe(base);
    expect((await target.fetch("/api/runs")).status).toBe(200);
    restore();
    expect(target.fetch).toBe(base);
  });
});
