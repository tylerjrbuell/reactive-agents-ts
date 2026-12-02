import { describe, expect, test } from "bun:test";
import {
  alertToast,
  bannerOf,
  blockOfBody,
  bodyOf,
  draftOf,
  draftProblem,
  emptyDraft,
  fetchBudgets,
  freshEvents,
  overrideRequest,
  paceText,
  PERIOD_OPTIONS,
  removeBudget,
  resetText,
  saveBudget,
  statusText,
  stoppedChip,
  usdText,
  worstState,
  type BudgetEvent,
  type BudgetView,
} from "./budgets.js";

const view = (o: Partial<BudgetView> & { state?: "ok" | "warn" | "exceeded"; spent?: number } = {}): BudgetView => {
  const { state = "ok", spent = 0, ...rest } = o;
  return {
    id: "b1",
    scope: "global",
    scopeId: null,
    period: "day",
    limitUsd: 2,
    warnPct: 80,
    enabled: true,
    label: "Daily budget for all runs",
    status: { spentUsd: spent, complete: true, pct: (spent / 2) * 100, remainingUsd: Math.max(0, 2 - spent), state, windowKey: "2026-12-02", resetsAt: 0, projectedToExceed: false },
    ...rest,
  };
};

const ev = (o: Partial<BudgetEvent> = {}): BudgetEvent => ({ id: 1, budgetId: "b1", kind: "warn", windowKey: "2026-12-02", runId: null, at: 0, spentUsd: 1.7, limitUsd: 2, message: "Daily budget for all runs is at 85%", ...o });

describe("words", () => {
  test("status reads spent of limit and percent, with a lower-bound mark", () => {
    expect(statusText(view({ spent: 1.2 }))).toBe("$1.20 of $2.00 today · 60%");
    expect(statusText({ ...view({ period: "month", spent: 1 }), status: { ...view().status!, spentUsd: 1, pct: 50, complete: false } })).toBe("at least $1.00 of $2.00 this month · 50%");
    expect(statusText({ ...view({ period: "run", limitUsd: 0.05 }), status: undefined })).toBe("$0.05 per run");
  });
  test("small amounts keep their digits", () => {
    expect(usdText(0.0042)).toBe("$0.0042");
    expect(usdText(1234.5)).toBe("$1234.50");
  });
  test("reset time is hours then days", () => {
    const now = Date.UTC(2026, 11, 2, 12);
    expect(resetText(Date.UTC(2026, 11, 3), now)).toBe("Resets in 12h");
    expect(resetText(Date.UTC(2027, 0, 1), now)).toBe("Resets in 30d");
    expect(resetText(now + 60_000, now)).toBe("Resets within the hour");
  });
  test("pace is said only when it crosses the limit", () => {
    const b = view({ spent: 1.2 });
    expect(paceText(b)).toBeUndefined();
    expect(paceText({ ...b, status: { ...b.status!, projectedUsd: 3.4, projectedToExceed: true } })).toBe("At this pace: about $3.40 by the end of the day, over the limit.");
  });
});

describe("banner and worst state", () => {
  test("no banner while everything is on track, or when the near-limit budget is disabled", () => {
    expect(bannerOf([view()])).toBeUndefined();
    expect(bannerOf([view({ state: "warn", enabled: false })])).toBeUndefined();
    expect(worstState([view({ state: "warn", enabled: false })])).toBe("ok");
  });
  test("a warn is a warn banner; any exceeded makes it bad and names the override", () => {
    expect(bannerOf([view({ state: "warn" })])).toMatchObject({ tone: "warn", short: "Budget near limit" });
    const bad = bannerOf([view({ state: "warn" }), view({ id: "b2", state: "exceeded", label: "Monthly budget for all runs" })]);
    expect(bad?.tone).toBe("bad");
    expect(bad?.text).toContain("Monthly budget for all runs has reached its limit");
    expect(bad?.text).toContain("override once");
    expect(worstState([view({ state: "warn" }), view({ state: "exceeded" })])).toBe("exceeded");
  });
  test("a per-run cap has no window state and never raises the banner", () => {
    expect(bannerOf([{ ...view({ period: "run" }), status: undefined }])).toBeUndefined();
  });
});

describe("alerts", () => {
  test("the first read marks history without replaying it; later reads return what is new, oldest first", () => {
    const first = freshEvents([ev({ id: 5 }), ev({ id: 4 })], undefined);
    expect(first.fresh).toEqual([]);
    expect(first.lastSeen).toBe(5);
    const next = freshEvents([ev({ id: 7 }), ev({ id: 6 }), ev({ id: 5 })], first.lastSeen);
    expect(next.fresh.map((e) => e.id)).toEqual([6, 7]);
    expect(next.lastSeen).toBe(7);
    expect(freshEvents([ev({ id: 7 })], next.lastSeen).fresh).toEqual([]);
  });
  test("warn, exceeded and stopped toast; blocked and overridden are history only", () => {
    expect(alertToast(ev({ kind: "warn" }))).toMatchObject({ kind: "warning", title: "Budget near its limit" });
    expect(alertToast(ev({ kind: "exceeded" }))).toMatchObject({ kind: "error", title: "Budget limit reached" });
    expect(alertToast(ev({ kind: "stopped", runId: "r9", message: "Stopped by budget: $0.01 cap" }))).toMatchObject({ kind: "error", href: "/run/r9" });
    expect(alertToast(ev({ kind: "blocked" }))).toBeUndefined();
    expect(alertToast(ev({ kind: "overridden" }))).toBeUndefined();
  });
  test("the run chip names the cap, or just the stop when the cap is unknown", () => {
    expect(stoppedChip([ev({ kind: "warn" })])).toBeUndefined();
    expect(stoppedChip([ev({ kind: "stopped", limitUsd: 0.01, message: "Stopped by budget: $0.01 cap (cost $0.0123)" })])?.text).toBe("Stopped by budget: $0.01 cap");
    expect(stoppedChip([ev({ kind: "stopped", limitUsd: 0, message: "Stopped by budget" })])?.text).toBe("Stopped by budget");
  });
});

describe("blocked start", () => {
  const body = { error: "Blocked by budget.", blocked: { message: "Blocked by budget. Daily budget for all runs: $2.10 of $2.00.", overrideToken: "tok", budgets: [] } };
  test("reads the 402 body", () => {
    expect(blockOfBody(body)?.overrideToken).toBe("tok");
    expect(blockOfBody({ error: "x" })).toBeUndefined();
    expect(blockOfBody(null)).toBeUndefined();
    expect(blockOfBody({ blocked: { message: "m" } })).toBeUndefined();
  });
  test("the confirmation says what happens and offers Override once", () => {
    const r = overrideRequest(body.blocked);
    expect(r.confirmLabel).toBe("Override once");
    expect(r.message).toContain("only this one start goes through");
    expect(r.message).toContain("$2.10 of $2.00");
  });
});

describe("form", () => {
  const ok = { ...emptyDraft(), limitUsd: "5" };
  test("a fresh form is a daily budget for all runs with the default warning", () => {
    expect(emptyDraft()).toMatchObject({ scope: "global", period: "day", warnPct: "80", enabled: true });
    expect(draftProblem(ok)).toBeUndefined();
  });
  test("names what is wrong", () => {
    expect(draftProblem({ ...ok, limitUsd: "" })).toContain("limit");
    expect(draftProblem({ ...ok, limitUsd: "0" })).toContain("limit");
    expect(draftProblem({ ...ok, limitUsd: "abc" })).toContain("limit");
    expect(draftProblem({ ...ok, warnPct: "100" })).toContain("1 to 99");
    expect(draftProblem({ ...ok, scope: "agent" })).toContain("agent");
    expect(draftProblem({ ...ok, scope: "model", scopeId: "gpt-4o" })).toContain("provider/model");
    expect(draftProblem({ ...ok, scope: "model", scopeId: "openai/gpt-4o" })).toBeUndefined();
  });
  test("sends numbers, and no scope id for all runs", () => {
    expect(bodyOf({ ...ok, scopeId: "stale" })).toEqual({ scope: "global", scopeId: null, period: "day", limitUsd: 5, warnPct: 80, enabled: true });
    expect(bodyOf({ ...ok, scope: "agent", scopeId: " a1 " }).scopeId).toBe("a1");
  });
  test("editing an existing budget starts from it", () => {
    expect(draftOf(view({ limitUsd: 7.5 }))).toMatchObject({ limitUsd: "7.5", warnPct: "80", period: "day" });
  });
});

describe("wire", () => {
  const reply = (status: number, json: unknown) => (async () => new Response(JSON.stringify(json), { status })) as unknown as typeof fetch;
  test("fetch reads the list and reports a failure", async () => {
    expect((await fetchBudgets(reply(200, { budgets: [], events: [], maxBudgets: 50, generatedAt: 1 }))).maxBudgets).toBe(50);
    await expect(fetchBudgets(reply(500, {}))).rejects.toThrow("HTTP 500");
  });
  test("save posts a new budget and patches an existing one; the server's message is the error", async () => {
    const calls: { url: string; method: string | undefined }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      return new Response(JSON.stringify(view()), { status: 200 });
    }) as unknown as typeof fetch;
    await saveBudget({ ...emptyDraft(), limitUsd: "3" }, undefined, f);
    await saveBudget({ ...emptyDraft(), limitUsd: "3" }, "b1", f);
    expect(calls.map((c) => c.method)).toEqual(["POST", "PATCH"]);
    expect(calls[1]?.url).toContain("/api/budgets/b1");
    expect(await saveBudget(emptyDraft(), undefined, reply(409, { error: "A budget with this scope and period already exists." }))).toEqual({ ok: false, error: "A budget with this scope and period already exists." });
    expect(await removeBudget("b1", reply(404, { error: "Budget not found" }))).toEqual({ ok: false, error: "Budget not found" });
  });
});

describe("per-run cap wording", () => {
  test("says it is checked before each model call, never when the agent finishes", () => {
    const label = PERIOD_OPTIONS.find((o) => o.value === "run")?.label ?? "";
    expect(label).toContain("before each model call");
    expect(label).not.toContain("finishes");
  });
});
