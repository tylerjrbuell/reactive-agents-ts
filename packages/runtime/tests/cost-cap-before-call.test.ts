// Run: bun test packages/runtime/tests/cost-cap-before-call.test.ts --timeout 20000
//
// A per-run budget (`.withBudget({ costLimit })` or `{ tokenLimit }`) stops the
// run BEFORE a model call starts once the run's metered spend has reached the
// limit, so the overshoot is bounded by the one call that crossed it.
//
// Probe: a priced test provider ($0.045 per call) scripted to keep calling a
// tool, cap $0.08. Two calls reach $0.09 >= $0.08, so no third call may start.
//
// The check lives in the kernel (reasoning `kernel/loop/budget-pre-call.ts`,
// run before each think call). Before it landed, the budget was consulted only
// when an exit was proposed, so a run that kept calling tools ran to
// max_iterations (10 calls, $0.45).
//
// Where a user reads the stop reason today (2026-12-02):
// - `AgentResult.terminatedBy` / `StreamCompleted.terminatedBy`: "max_iterations".
//   The public set (core `TerminatedBy`) has no budget value, so
//   `deriveTerminatedBy` (reasoning `kernel/loop/terminate-reason.ts`) narrows
//   the raw reason to the iteration-cap outcome class.
// - `AgentResult.error` / `StreamCompleted.error`: starts "budget_exceeded: ...".
// - `AgentCompleted.terminationReason` (EventBus): "budget_exceeded".
// - `BudgetExhausted` (EventBus): budgetType "cost" or "tokens", limit, used.
// - `metadata.runLedger` terminal verdict and
//   `metadata.extensions.terminalOutcome.terminatedBy`: "budget_exceeded".
// `metadata.rawTerminatedBy` is NOT on the public AgentResult metadata.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService, TestLLMService, type StreamEvent } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/index.js";

const PRICE = 0.045;
const CAP = 0.08;

const priced = <U extends { readonly estimatedCost?: number }>(u: U) => ({
  ...u,
  estimatedCost: PRICE,
  priceSource: "price-book" as const,
});

/** The scripted test provider with every call billed at {@link PRICE}. */
const pricedProvider = () => {
  const turns = Array.from({ length: 12 }, (_, i) => ({
    toolCall: { name: "ping", args: { input: `probe ${i}` } },
  }));
  const base = TestLLMService([...turns, { text: "Done." }]);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (req) => base.complete(req).pipe(Effect.map((r) => ({ ...r, usage: priced(r.usage) }))),
      stream: (req) =>
        base.stream(req).pipe(
          Effect.map((s) =>
            Stream.map(s, (ev: StreamEvent): StreamEvent => (ev.type === "usage" ? { ...ev, usage: priced(ev.usage) } : ev)),
          ),
        ),
    }),
  );
};

const ping = {
  definition: {
    name: "ping",
    description: "Ping the probe service with an input string.",
    parameters: [{ name: "input", type: "string" as const, description: "Input string", required: true }],
    riskLevel: "low" as const,
    timeoutMs: 5_000,
    requiresApproval: false,
    source: "function" as const,
  },
  handler: (args: Record<string, unknown>) => Effect.succeed(`pong ${String(args["input"])}`),
};

async function cappedRun(opts: {
  readonly costLimit?: number;
  readonly tokenLimit?: number;
  readonly perRequest?: number;
  readonly stream: boolean;
}) {
  const base = ReactiveAgents.create()
    .withName("cost-cap-probe")
    .withProvider("test")
    .withReplayLLM(pricedProvider())
    .withReasoning({ maxIterations: 10 })
    .withTools({ tools: [ping] });
  const withTracking = opts.perRequest !== undefined ? base.withCostTracking({ perRequest: opts.perRequest }) : base;
  const limits = {
    ...(opts.costLimit !== undefined ? { costLimit: opts.costLimit } : {}),
    ...(opts.tokenLimit !== undefined ? { tokenLimit: opts.tokenLimit } : {}),
  };
  const agent = await (Object.keys(limits).length > 0 ? withTracking.withBudget(limits) : withTracking).build();
  let started = 0;
  const callTokens: number[] = [];
  const exhausted: { budgetType: string; limit: number; used: number }[] = [];
  let terminationReason: string | undefined;
  await agent.subscribe((event) => {
    if (event._tag === "LLMRequestStarted") started += 1;
    if (event._tag === "LLMRequestCompleted") callTokens.push(event.tokensUsed);
    if (event._tag === "BudgetExhausted")
      exhausted.push({ budgetType: event.budgetType, limit: event.limit, used: event.used });
    if (event._tag === "AgentCompleted") terminationReason = event.terminationReason;
  });
  try {
    if (!opts.stream) {
      const result = await agent.run("Ping the probe service repeatedly.");
      return {
        started,
        callTokens,
        exhausted,
        terminationReason,
        tokens: result.metadata.tokensUsed,
        cost: result.metadata.cost,
        terminatedBy: result.terminatedBy,
        success: result.success,
        error: result.error,
      };
    }
    let cost = Number.NaN;
    let tokens = Number.NaN;
    let terminatedBy: string | undefined;
    let success: boolean | undefined;
    let error: string | undefined;
    for await (const ev of agent.runStream("Ping the probe service repeatedly.")) {
      if (ev._tag === "StreamCompleted") {
        cost = ev.metadata.cost;
        tokens = ev.metadata.tokensUsed;
        terminatedBy = ev.terminatedBy;
        success = ev.success;
        error = ev.error;
      }
      if (ev._tag === "StreamError") {
        success = false;
        error = ev.cause;
      }
    }
    return { started, callTokens, exhausted, terminationReason, tokens, cost, terminatedBy, success, error };
  } finally {
    await agent.dispose();
  }
}

/**
 * The public stop reason for a budget stop. The closed core `TerminatedBy` set
 * has no budget value, so it narrows to the iteration-cap outcome class. If
 * core gains `budget_exceeded`, change this constant (owner decision pending).
 */
const PUBLIC_BUDGET_TERMINATED_BY = "max_iterations";

describe("per-run budgets are checked before each model call", () => {
  for (const stream of [false, true]) {
    const path = stream ? "runStream" : "run";
    it(`${path}: cap $${CAP} at $${PRICE}/call stops after 2 calls`, async () => {
      const r = await cappedRun({ costLimit: CAP, stream });
      expect(r.started).toBe(2);
      expect(r.cost).toBeCloseTo(2 * PRICE, 10);
      expect(r.cost).toBeLessThanOrEqual(CAP + PRICE);
      expect(r.success).toBe(false);
      // The raw reason, where a user can read it today.
      expect(r.error?.startsWith("budget_exceeded")).toBe(true);
      expect(r.terminationReason).toBe("budget_exceeded");
      expect(r.exhausted).toEqual([{ budgetType: "cost", limit: CAP, used: r.cost }]);
      expect(r.terminatedBy).toBe(PUBLIC_BUDGET_TERMINATED_BY);
    }, 20000);
  }

  // Calls bill 117 + 162 tokens, so a 200-token cap is crossed by the second
  // call and must stop the third.
  it("tokenLimit 200 stops after the 2 calls that cross it", async () => {
    const r = await cappedRun({ tokenLimit: 200, stream: false });
    expect(r.started).toBe(2);
    expect(r.callTokens[0]).toBeLessThan(200);
    expect(r.tokens).toBeGreaterThanOrEqual(200);
    expect(r.success).toBe(false);
    expect(r.error?.startsWith("budget_exceeded")).toBe(true);
    expect(r.terminationReason).toBe("budget_exceeded");
    expect(r.exhausted).toEqual([{ budgetType: "tokens", limit: 200, used: r.tokens }]);
    expect(r.terminatedBy).toBe(PUBLIC_BUDGET_TERMINATED_BY);
  }, 20000);

  // Real behavior pin (2026-12-02): `.withCostTracking({ perRequest })` is NOT
  // enforced per call. The only call site of the cost budget check is the
  // pre-run check in `pre-loop-dispatch.ts`, which passes a $0 estimate, so
  // `estimatedCost > perRequest` never holds, and the kernel's before-call
  // check reads only the run budget. A $0.01 per-request limit lets every
  // $0.045 call through. If per-call enforcement lands, update this pin.
  it("perRequest is not enforced per call: a call costing more than it still runs", async () => {
    const r = await cappedRun({ perRequest: 0.01, stream: false });
    // 2026-12-09: 10 loop calls + 1 answer-turn re-ask (the always-tool-calling
    // model slips the exit gate's answer turn; the kernel grants one more think call).
    expect(r.started).toBe(11);
    expect(r.cost).toBeCloseTo(11 * PRICE, 10);
    expect(r.exhausted).toEqual([]);
    expect(r.terminatedBy).toBe("max_iterations");
  }, 20000);

  it("a run under the cap is unaffected", async () => {
    const capped = await cappedRun({ costLimit: 100, stream: false });
    const free = await cappedRun({ stream: false });
    expect(capped.started).toBe(free.started);
    expect(capped.started).toBeGreaterThan(2);
    expect(capped.terminatedBy).toBe(free.terminatedBy);
    expect(capped.exhausted).toEqual([]);
  }, 20000);
});
