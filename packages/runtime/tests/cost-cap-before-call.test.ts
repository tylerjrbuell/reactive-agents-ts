// Run: bun test packages/runtime/tests/cost-cap-before-call.test.ts --timeout 20000
//
// A per-run cost cap (`.withBudget({ costLimit })`) stops the run BEFORE a
// model call starts once the run's metered cost has reached the cap, so the
// overshoot is bounded by the one call in flight.
//
// Probe: a priced test provider ($0.045 per call) scripted to keep calling a
// tool, cap $0.08. Two calls reach $0.09 >= $0.08, so no third call may start.
//
// Root cause of the late stop: the kernel's budget pre-guard lives only in
// arbitrate() (reasoning `kernel/capabilities/decide/arbitrator.ts`), which
// runs when an exit is proposed (final answer, early stop). A run that keeps
// calling tools never proposes an exit, so it never consults the meter and
// runs on to max_iterations or until the model answers.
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

/**
 * Stand-in for the proposed kernel pre-call check: before each think, end the
 * run `budget_exceeded` once the run meter's cost has reached the run limit.
 */
const preCallCostCheck = (harness: import("@reactive-agents/core").Harness) => {
  harness.before("think", (ctx) => {
    const meta = (ctx.state as { meta?: { runBudgetMeter?: { cost: number }; runBudgetLimits?: { costLimit?: number } } }).meta;
    const cost = meta?.runBudgetMeter?.cost;
    const limit = meta?.runBudgetLimits?.costLimit;
    if (cost === undefined || limit === undefined || cost < limit) return undefined;
    return { abort: "stop", reason: "budget_exceeded", meta: { budgetType: "cost", limit, used: cost } };
  });
};

async function cappedRun(opts: {
  readonly costLimit?: number;
  readonly tokenLimit?: number;
  readonly perRequest?: number;
  readonly stream: boolean;
  readonly standIn?: boolean;
}) {
  const base = ReactiveAgents.create()
    .withName("cost-cap-probe")
    .withProvider("test")
    .withReplayLLM(pricedProvider())
    .withReasoning({ maxIterations: 10 })
    .withTools({ tools: [ping] });
  const withStandIn = opts.standIn === true ? base.withHarness(preCallCostCheck) : base;
  const withTracking =
    opts.perRequest !== undefined ? withStandIn.withCostTracking({ perRequest: opts.perRequest }) : withStandIn;
  const limits = {
    ...(opts.costLimit !== undefined ? { costLimit: opts.costLimit } : {}),
    ...(opts.tokenLimit !== undefined ? { tokenLimit: opts.tokenLimit } : {}),
  };
  const agent = await (Object.keys(limits).length > 0 ? withTracking.withBudget(limits) : withTracking).build();
  let started = 0;
  const callTokens: number[] = [];
  await agent.subscribe((event) => {
    if (event._tag === "LLMRequestStarted") started += 1;
    if (event._tag === "LLMRequestCompleted") callTokens.push(event.tokensUsed);
  });
  try {
    if (!opts.stream) {
      const result = await agent.run("Ping the probe service repeatedly.");
      return {
        started,
        callTokens,
        tokens: result.metadata.tokensUsed,
        cost: result.metadata.cost,
        terminatedBy: result.terminatedBy,
        success: result.success,
      };
    }
    let cost = Number.NaN;
    let terminatedBy: string | undefined;
    let success: boolean | undefined;
    for await (const ev of agent.runStream("Ping the probe service repeatedly.")) {
      if (ev._tag === "StreamCompleted") {
        cost = ev.metadata.cost;
        terminatedBy = ev.terminatedBy;
        success = true;
      }
      if (ev._tag === "StreamError") success = false;
    }
    return { started, callTokens, tokens: Number.NaN, cost, terminatedBy, success };
  } finally {
    await agent.dispose();
  }
}

describe("per-run cost cap is checked before each model call", () => {
  for (const stream of [false, true]) {
    const path = stream ? "runStream" : "run";
    // KNOWN DEFECT (2026-12-02): today the cap is ignored on a tool-calling run
    // (10 calls, $0.45, terminatedBy max_iterations). `it.failing` passes while
    // the pin fails; once the kernel checks the cap before each think, this
    // flips red: change `it.failing` to `it` then.
    it.failing(`${path}: cap $${CAP} at $${PRICE}/call stops after 2 calls`, async () => {
      const r = await cappedRun({ costLimit: CAP, stream });
      expect(r.started).toBe(2);
      expect(r.cost).toBeLessThanOrEqual(CAP + PRICE);
      expect(r.terminatedBy).toBe("budget_exceeded");
    }, 20000);
    // The meter is fed before the next think on BOTH paths (stream spend lands
    // in the stream finalizer, before the kernel acts), so a check at the
    // start of each think is enough to bound overshoot by one call.
    it(`${path}: a before-think cost check sees the 2 calls' spend and stops the third`, async () => {
      const r = await cappedRun({ costLimit: CAP, stream, standIn: true });
      expect(r.started).toBe(2);
      expect(r.cost).toBeCloseTo(2 * PRICE, 10);
    }, 20000);
  }

  // KNOWN DEFECT, same root cause as costLimit: tokenLimit is consulted only
  // when an exit is proposed. Calls bill 117 + 162 tokens, so a 200-token cap
  // must stop the third call. Today: 10 calls, 1,227 tokens, max_iterations.
  it.failing("tokenLimit 200 stops after the 2 calls that cross it", async () => {
    const r = await cappedRun({ tokenLimit: 200, stream: false });
    expect(r.started).toBe(2);
    expect(r.terminatedBy).toBe("budget_exceeded");
  }, 20000);

  // Real behavior pin (2026-12-02): `.withCostTracking({ perRequest })` does
  // NOT refuse a call. The only call site of the cost budget check is the
  // pre-run check in `pre-loop-dispatch.ts`, which passes a $0 estimate, so
  // `estimatedCost > perRequest` never holds. A $0.01 per-request limit lets
  // every $0.045 call through. If per-call enforcement lands, update this pin.
  it("perRequest does not refuse a call that costs more than it", async () => {
    const r = await cappedRun({ perRequest: 0.01, stream: false });
    expect(r.started).toBe(10);
    expect(r.cost).toBeCloseTo(10 * PRICE, 10);
    expect(r.terminatedBy).toBe("max_iterations");
  }, 20000);

  it("a run under the cap is unaffected", async () => {
    const capped = await cappedRun({ costLimit: 100, stream: false });
    const free = await cappedRun({ stream: false });
    expect(capped.started).toBe(free.started);
    expect(capped.started).toBeGreaterThan(2);
    expect(capped.terminatedBy).toBe(free.terminatedBy);
  }, 20000);
});
