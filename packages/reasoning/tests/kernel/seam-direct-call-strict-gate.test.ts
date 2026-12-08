// Run: bun test packages/reasoning/tests/kernel/seam-direct-call-strict-gate.test.ts --timeout 20000
//
// Strict cost ceiling at the gateway: a model call a strategy makes DIRECTLY
// (`gatewayComplete`, outside the kernel think step) is priced like a kernel
// think call. A call whose worst case exceeds the remaining `costLimit` has its
// `maxTokens` lowered; one nothing fits, or whose model has no known price, is
// not sent, fails, and leaves a refusal on the run meter that the budget signal
// reads as exceeded (the Arbitrator then ends the run `budget_exceeded`).
// No strict ceiling: the request is untouched.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Option } from "effect";
import {
  LLMService,
  PriceBook,
  TestLLMService,
  type CompletionRequest,
  type PriceEntry,
} from "@reactive-agents/llm-provider";
import { gatewayComplete } from "../../src/kernel/llm-gateway.js";
import { budgetSignalOfState } from "../../src/kernel/capabilities/decide/budget-signal.js";
import { initialKernelState } from "../../src/kernel/state/kernel-state.js";
import { makeRunBudgetMeter, withRunBudgetMeter, type RunBudgetLimits } from "../../src/kernel/run-budget.js";

/** $1 / 1M input, $1000 / 1M output: output tokens dominate, so maxTokens decides the worst case. */
const PRICED: PriceEntry = { input: 1, output: 1000, source: "user" };

const priceBook = (entry: PriceEntry | undefined) =>
  Layer.succeed(PriceBook, { priceFor: () => (entry === undefined ? Option.none() : Option.some(entry)) });

/** Run one direct call; reports every `maxTokens` the provider received and the call's outcome. */
const directCall = (limits: RunBudgetLimits | undefined, entry: PriceEntry | undefined, spendUsd = 0) => {
  const sent: (number | undefined)[] = [];
  const meter = makeRunBudgetMeter();
  meter.cost = spendUsd;
  const base = TestLLMService([{ text: "ok" }]);
  const provider = LLMService.of({
    ...base,
    complete: (req: CompletionRequest) => {
      sent.push(req.maxTokens);
      return base.complete(req);
    },
  });
  const call = gatewayComplete(provider, { purpose: "synthesize", budgetTokens: 4000 }, {
    messages: [{ role: "user", content: "Summarise the findings." }],
    model: "strict-test-model",
  }).pipe(Effect.either, Effect.provide(priceBook(entry)));
  return Effect.runPromise(withRunBudgetMeter(call, meter, limits)).then((outcome) => ({ outcome, sent, meter }));
};

describe("strict cost ceiling at the gateway's direct calls", () => {
  it("lowers maxTokens so the call's worst case fits the remaining costLimit", async () => {
    // $0.30 allows ~300 output tokens at $1000/1M; the call asked for 4000.
    const r = await directCall({ costLimit: 0.3, strict: true }, PRICED);
    expect(r.outcome._tag).toBe("Right");
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toBeLessThanOrEqual(300);
    expect(r.sent[0]).toBeGreaterThan(0);
    expect(r.meter.strictRefusal).toBeUndefined();
  });

  it("a call that fits is sent unchanged", async () => {
    const r = await directCall({ costLimit: 100, strict: true }, PRICED);
    expect(r.outcome._tag).toBe("Right");
    expect(r.sent).toEqual([4000]);
  });

  it("the remaining allowance counts: prior run spend shrinks what a call may use", async () => {
    const fresh = await directCall({ costLimit: 5, strict: true }, PRICED);
    const spent = await directCall({ costLimit: 5, strict: true }, PRICED, 4.9);
    expect(fresh.sent[0]).toBe(4000);
    expect(spent.sent[0]).toBeLessThan(4000);
  });

  it("a call nothing fits is not sent; the refusal is on the meter and reads as an exceeded budget", async () => {
    const r = await directCall({ costLimit: 0.00001, strict: true }, PRICED);
    expect(r.sent).toEqual([]);
    expect(r.outcome._tag).toBe("Left");
    if (r.outcome._tag === "Left") expect(String(r.outcome.left.message)).toContain("strict-cost-ceiling: call refused");
    expect(r.meter.strictRefusal?.reason).toBe("nothing-fits");
    const fresh = initialKernelState({ maxIterations: 1, strategy: "reactive", kernelType: "react", taskId: "direct-gate" });
    const signal = budgetSignalOfState({
      ...fresh,
      meta: { ...fresh.meta, runBudgetMeter: r.meter, runBudgetLimits: { costLimit: 0.00001, strict: true } },
    });
    expect(signal?.status).toBe("exceeded");
    expect(signal?.strictRefusal?.reason).toBe("nothing-fits");
  });

  it("an unknown model price refuses the call under strict", async () => {
    const r = await directCall({ costLimit: 100, strict: true }, undefined);
    expect(r.sent).toEqual([]);
    expect(r.outcome._tag).toBe("Left");
    expect(r.meter.strictRefusal?.reason).toBe("unknown-price-model");
  });

  it("unknown earlier spend refuses the call under strict", async () => {
    const meter = makeRunBudgetMeter();
    meter.costComplete = false;
    const sent: (number | undefined)[] = [];
    const base = TestLLMService([{ text: "ok" }]);
    const provider = LLMService.of({ ...base, complete: (req: CompletionRequest) => (sent.push(req.maxTokens), base.complete(req)) });
    const outcome = await Effect.runPromise(
      withRunBudgetMeter(
        gatewayComplete(provider, { purpose: "classify" }, { messages: [{ role: "user", content: "x" }], model: "strict-test-model" }).pipe(
          Effect.either,
          Effect.provide(priceBook(PRICED)),
        ),
        meter,
        { costLimit: 100, strict: true },
      ),
    );
    expect(outcome._tag).toBe("Left");
    expect(sent).toEqual([]);
    expect(meter.strictRefusal?.reason).toBe("unknown-price-spend");
  });

  it("non-strict: an unpriced model and a tiny costLimit change nothing", async () => {
    for (const limits of [{ costLimit: 0.00001 }, { costLimit: 100, strict: false }, undefined]) {
      const r = await directCall(limits, undefined);
      expect(r.outcome._tag).toBe("Right");
      expect(r.sent).toEqual([4000]);
      expect(r.meter.strictRefusal).toBeUndefined();
    }
  });

  it("no ambient meter: the request is untouched even with strict limits elsewhere", async () => {
    const sent: (number | undefined)[] = [];
    const base = TestLLMService([{ text: "ok" }]);
    const provider = LLMService.of({ ...base, complete: (req: CompletionRequest) => (sent.push(req.maxTokens), base.complete(req)) });
    await Effect.runPromise(
      gatewayComplete(provider, { purpose: "synthesize", budgetTokens: 4000 }, { messages: [{ role: "user", content: "x" }], model: "m" }),
    );
    expect(sent).toEqual([4000]);
  });
});
