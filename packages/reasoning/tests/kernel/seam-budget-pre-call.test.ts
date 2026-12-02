// Run: bun test packages/reasoning/tests/kernel/seam-budget-pre-call.test.ts --timeout 20000
//
// A run budget (`.withBudget({ costLimit | tokenLimit })`) is checked before
// every kernel think call (`kernel/loop/budget-pre-call.ts`). Once the run's
// spend has reached a limit, no further model call starts and the run ends
// `failed` with terminatedBy `budget_exceeded`, so the overshoot is at most the
// one call that crossed the limit.
//
// Before the check, the budget pre-guard ran only inside arbitrate(), which
// runs only when an exit is proposed. A run that keeps calling tools never
// proposes one, so a $0.08 cap let ten $0.045 calls through.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Ref, Stream } from "effect";
import { LLMService, TestLLMService, type StreamEvent } from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { makeObservableLLM } from "../../src/kernel/observable-llm.js";
import { makeRunBudgetMeter, withRunBudgetMeter, type RunBudgetLimits } from "../../src/kernel/run-budget.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import type { KernelInput } from "../../src/kernel/state/kernel-state.js";

const PRICE = 0.045;

const toolLayer = mockToolServiceLayer({
  execute: () => Effect.succeed({ success: true, result: "pong" }),
  getTool: (name: string) =>
    Effect.succeed({ name, description: "ping the probe", parameters: [{ name: "input", type: "string", required: true }] }),
});

const SCHEMAS = [
  { name: "ping", description: "ping the probe", parameters: [{ name: "input", type: "string", required: true }] },
];

/** Scripted provider: 12 tool-call turns then an answer; every call billed at {@link PRICE}; counts calls. */
const pricedProvider = (calls: { n: number }) => {
  const turns = Array.from({ length: 12 }, (_, i) => ({ toolCall: { name: "ping", args: { input: `probe ${i}` } } }));
  const base = TestLLMService([...turns, { text: "Done." }]);
  const priced = <U extends { readonly estimatedCost?: number }>(u: U) => ({ ...u, estimatedCost: PRICE });
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (req) =>
        Effect.sync(() => { calls.n += 1; }).pipe(
          Effect.zipRight(base.complete(req)),
          Effect.map((r) => ({ ...r, usage: priced(r.usage) })),
        ),
      stream: (req) =>
        Effect.sync(() => { calls.n += 1; }).pipe(
          Effect.zipRight(base.stream(req)),
          Effect.map((s) =>
            Stream.map(s, (ev: StreamEvent): StreamEvent => (ev.type === "usage" ? { ...ev, usage: priced(ev.usage) } : ev)),
          ),
        ),
    }),
  );
};

type Seen = { budgetType: string; limit: number; used: number };

const run = (limits: RunBudgetLimits | undefined) => {
  const calls = { n: 0 };
  const meter = makeRunBudgetMeter();
  const body = Effect.gen(function* () {
    const sink = yield* Ref.make<readonly Seen[]>([]);
    const bus = yield* EventBus;
    yield* bus.on("BudgetExhausted", (ev) => Ref.update(sink, (xs) => [...xs, ev]));
    const pass = yield* runPass(
      reactKernel,
      {
        task: "Ping the probe service repeatedly.",
        availableToolSchemas: SCHEMAS,
        agentId: "budget-pre-call-agent",
        ...(limits !== undefined ? { budgetLimits: limits } : {}),
      } as KernelInput,
      { maxIterations: 10, strategy: "reactive", kernelType: "react", taskId: "budget-pre-call" },
    );
    return { pass, seen: yield* Ref.get(sink) };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(makeObservableLLM().pipe(Layer.provide(pricedProvider(calls))), toolLayer, EventBusLive),
    ),
  );
  return Effect.runPromise(withRunBudgetMeter(body, meter, limits)).then((r) => ({ ...r, calls: calls.n, meter }));
};

describe("run budget is checked before each kernel think call", () => {
  it("costLimit: the call that crosses the cap is the last one; the run ends budget_exceeded", async () => {
    // Two calls reach $0.09 >= $0.08: no third call may start.
    const r = await run({ costLimit: 0.08 });
    expect(r.calls).toBe(2);
    expect(r.meter.cost).toBeCloseTo(2 * PRICE, 10);
    expect(r.pass.state.status).toBe("failed");
    expect(r.pass.state.meta.terminatedBy).toBe("budget_exceeded");
    expect(r.seen.map((s) => s.budgetType)).toEqual(["cost"]);
    expect(r.seen[0]?.limit).toBe(0.08);
  }, 20000);

  it("tokenLimit: stops before the call after the one that crosses the limit", async () => {
    const r = await run({ tokenLimit: 1 });
    expect(r.calls).toBe(1);
    expect(r.pass.state.status).toBe("failed");
    expect(r.pass.state.meta.terminatedBy).toBe("budget_exceeded");
    expect(r.seen.map((s) => s.budgetType)).toEqual(["tokens"]);
  }, 20000);

  it("a run under its budget makes the same calls as an unbudgeted run", async () => {
    const capped = await run({ costLimit: 100, tokenLimit: 10_000_000 });
    const free = await run(undefined);
    expect(capped.calls).toBe(free.calls);
    expect(capped.calls).toBeGreaterThan(2);
    expect(capped.pass.state.meta.terminatedBy).toBe(free.pass.state.meta.terminatedBy);
    expect(capped.pass.state.meta.terminatedBy).not.toBe("budget_exceeded");
    expect(capped.seen).toEqual([]);
  }, 20000);
});
