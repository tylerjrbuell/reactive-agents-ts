// Run: bun test packages/reasoning/tests/kernel/seam-strict-call-gate.test.ts --timeout 20000
//
// Strict cost ceiling wired into the kernel think call (`strict-call-gate.ts`):
// the request is priced before it is sent. A call that does not fit has its
// `maxTokens` lowered on the wire; a call nothing fits, or a model with no
// known price, is not sent and the run ends `budget_exceeded` through the
// Arbitrator. Strict unset: the request and the run are unchanged.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Option, Ref } from "effect";
import {
  LLMService,
  PriceBook,
  TestLLMService,
  type CompletionRequest,
  type PriceEntry,
} from "@reactive-agents/llm-provider";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { makeObservableLLM } from "../../src/kernel/observable-llm.js";
import { makeRunBudgetMeter, withRunBudgetMeter, type RunBudgetLimits } from "../../src/kernel/run-budget.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import type { KernelInput } from "../../src/kernel/state/kernel-state.js";

const toolLayer = mockToolServiceLayer({
  execute: () => Effect.succeed({ success: true, result: "pong" }),
  getTool: (name: string) =>
    Effect.succeed({ name, description: "ping the probe", parameters: [{ name: "input", type: "string", required: true }] }),
});
const SCHEMAS = [
  { name: "ping", description: "ping the probe", parameters: [{ name: "input", type: "string", required: true }] },
];

/** $1 / 1M input, $1000 / 1M output: output tokens dominate, so maxTokens decides the worst case. */
const PRICED: PriceEntry = { input: 1, output: 1000, source: "user" };

/** Scripted provider that records the `maxTokens` of every request it receives. */
const recordingProvider = (sent: (number | undefined)[]) => {
  const base = TestLLMService([
    { toolCall: { name: "ping", args: { input: "a" } } },
    { toolCall: { name: "ping", args: { input: "b" } } },
    { text: "Done." },
  ]);
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      stream: (req: CompletionRequest) => {
        sent.push(req.maxTokens);
        return base.stream(req);
      },
    }),
  );
};

const priceBook = (entry: PriceEntry | undefined) =>
  Layer.succeed(PriceBook, { priceFor: () => (entry === undefined ? Option.none() : Option.some(entry)) });

type Seen = { budgetType: string; limit: number; used: number };

const run = (limits: RunBudgetLimits | undefined, entry: PriceEntry | undefined) => {
  const sent: (number | undefined)[] = [];
  const meter = makeRunBudgetMeter();
  const body = Effect.gen(function* () {
    const sink = yield* Ref.make<readonly Seen[]>([]);
    const bus = yield* EventBus;
    yield* bus.on("BudgetExhausted", (ev) => Ref.update(sink, (xs) => [...xs, ev]));
    const pass = yield* runPass(
      reactKernel,
      {
        task: "Ping the probe service.",
        availableToolSchemas: SCHEMAS,
        agentId: "strict-call-gate-agent",
        ...(limits !== undefined ? { budgetLimits: limits } : {}),
      } as KernelInput,
      { maxIterations: 6, strategy: "reactive", kernelType: "react", taskId: "strict-call-gate" },
    );
    return { pass, seen: yield* Ref.get(sink) };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makeObservableLLM().pipe(Layer.provide(recordingProvider(sent))),
        toolLayer,
        EventBusLive,
        priceBook(entry),
      ),
    ),
  );
  return Effect.runPromise(withRunBudgetMeter(body, meter, limits)).then((r) => ({ ...r, sent, meter }));
};

describe("strict cost ceiling at the kernel think call", () => {
  it("lowers maxTokens on the wire so the call's worst case fits the costLimit", async () => {
    const unconstrained = await run({ costLimit: 100 }, PRICED);
    const requested = unconstrained.sent[0];
    expect(requested).toBeGreaterThan(0);

    // $0.30 allows ~300 output tokens at $1000/1M, less than the requested budget.
    const strict = await run({ costLimit: 0.3, strict: true }, PRICED);
    const first = strict.sent[0];
    expect(strict.sent.length).toBeGreaterThan(0);
    expect(first).toBeLessThan(requested as number);
    expect(first).toBeLessThanOrEqual(300);
    // The lowering is traced as a harness signal, not printed.
    expect(strict.pass.state.steps.some((s) => String(s.content ?? "").includes("strict-cost-ceiling: output budget lowered"))).toBe(true);
  }, 20000);

  it("a call nothing fits is not sent: the run ends budget_exceeded and publishes BudgetExhausted", async () => {
    const r = await run({ costLimit: 0.00001, strict: true }, PRICED);
    expect(r.sent).toEqual([]);
    expect(r.pass.state.status).toBe("failed");
    expect(r.pass.state.meta.terminatedBy).toBe("budget_exceeded");
    expect(r.pass.state.meta.strictBudgetRefusal?.reason).toBe("nothing-fits");
    expect(r.seen.map((s) => s.budgetType)).toEqual(["cost"]);
    expect(r.seen[0]?.limit).toBe(0.00001);
    expect(r.meter.cost).toBe(0);
  }, 20000);

  it("an unknown model price refuses the call under strict", async () => {
    const r = await run({ costLimit: 100, strict: true }, undefined);
    expect(r.sent).toEqual([]);
    expect(r.pass.state.meta.terminatedBy).toBe("budget_exceeded");
    expect(r.pass.state.meta.strictBudgetRefusal?.reason).toBe("unknown-price-model");
  }, 20000);

  // Pins the `refused` short-circuit in `callThinkWithRecovery` (think-call-recovery.ts):
  // a refused call is consumed as a refused result, never streamed. Red-on-cut:
  // dropping that branch makes `llm.stream` run (`sent` gets entries) for both refusals.
  it("a refused think call never reaches llm.stream (the refused short-circuit holds)", async () => {
    const nothingFits = await run({ costLimit: 0.00001, strict: true }, PRICED);
    const unknownPrice = await run({ costLimit: 100, strict: true }, undefined);
    for (const r of [nothingFits, unknownPrice]) {
      expect(r.sent).toHaveLength(0);
      expect(r.pass.state.meta.terminatedBy).toBe("budget_exceeded");
      expect(r.meter.llmCalls ?? 0).toBe(0);
    }
  }, 20000);

  it("strict unset: the same tight costLimit sends the request unchanged (non-strict is byte-identical)", async () => {
    const free = await run({ costLimit: 100 }, PRICED);
    const plain = await run({ costLimit: 0.3 }, PRICED);
    const unknownPrice = await run({ costLimit: 100 }, undefined);
    expect(plain.sent).toEqual(free.sent);
    expect(unknownPrice.sent).toEqual(free.sent);
    expect(plain.pass.state.meta.strictBudgetRefusal).toBeUndefined();
    expect(plain.pass.state.meta.terminatedBy).toBe(free.pass.state.meta.terminatedBy);
  }, 20000);

  it("strict with ample allowance sends the request unchanged", async () => {
    const free = await run({ costLimit: 100 }, PRICED);
    const strict = await run({ costLimit: 100, strict: true }, PRICED);
    expect(strict.sent).toEqual(free.sent);
    expect(strict.pass.state.meta.terminatedBy).toBe(free.pass.state.meta.terminatedBy);
  }, 20000);
});
