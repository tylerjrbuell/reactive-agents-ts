// Run: bun run repo test packages/reasoning/tests/kernel/seam-resource-meter.test.ts
//
// GH #329 — the opt-in resource meter (HarnessConfig.resourceMeter /
// RA_RESOURCE_METER=1, default OFF) and the thinHarness() preset.
//
//   1. Switch: absent from the default resolved harness; env fills a hole,
//      config wins; thinHarness() turns default-on scaffolding off and leaves
//      the meter off.
//   2. Sources: makeRunBudgetMeter() is unchanged without a time limit; the
//      observable LLM wrapper records each call's prompt-cache reads.
//   3. Kernel: meter on -> each request's last user-role message ends its
//      harness-status block with the meter line; `prompt.meter` replaces it,
//      `null` drops it, a throwing hook keeps the default; meter off -> the
//      requests are byte-identical and the hook never fires.
import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { HarnessPipeline, RegistrationHarness, type MeterCtx } from "@reactive-agents/core";
import {
  LLMService,
  TestLLMService,
  messageContentToString,
  type CompletionRequest,
  type LLMErrors,
  type StreamEvent,
} from "@reactive-agents/llm-provider";
import { resolveHarnessConfig, thinHarness, type ResolvedHarness } from "../../src/harness-config.js";
import { makeRunBudgetMeter, noteCacheRead, withRunBudgetMeter, type RunBudgetMeter } from "../../src/kernel/run-budget.js";
import { makeObservableLLM } from "../../src/kernel/observable-llm.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import type { KernelInput } from "../../src/kernel/state/kernel-state.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { HARNESS_STATUS_LABEL } from "../../src/kernel/state/guidance-channel.js";
import { RESOURCE_METER_TOKEN_CAP } from "../../src/assembly/resource-meter.js";
import { textTokens } from "../../src/assembly/result-headroom.js";

const priorEnv = process.env.RA_RESOURCE_METER;
afterEach(() => {
  if (priorEnv === undefined) delete process.env.RA_RESOURCE_METER;
  else process.env.RA_RESOURCE_METER = priorEnv;
});

describe("1: the resourceMeter switch and thinHarness()", () => {
  it("default resolved harness has no resourceMeter key", () => {
    delete process.env.RA_RESOURCE_METER;
    expect("resourceMeter" in resolveHarnessConfig()).toBe(false);
    expect("resourceMeter" in resolveHarnessConfig({ resourceMeter: false })).toBe(false);
    expect(resolveHarnessConfig({ resourceMeter: true }).resourceMeter).toBe(true);
  });

  it("RA_RESOURCE_METER=1 turns it on; explicit config beats the env", () => {
    process.env.RA_RESOURCE_METER = "1";
    expect(resolveHarnessConfig().resourceMeter).toBe(true);
    expect("resourceMeter" in resolveHarnessConfig({ resourceMeter: false })).toBe(false);
    process.env.RA_RESOURCE_METER = "0";
    expect("resourceMeter" in resolveHarnessConfig()).toBe(false);
  });

  it("thinHarness() sets exactly the default-on scaffolding switches off", () => {
    expect(thinHarness()).toEqual({
      budgetAnswerTurn: false,
      parallelToolHint: false,
      inputPrefetch: false,
      autoTick: false,
      bookkeepingRefund: false,
      planToolCatalog: false,
      finalTurnThinking: "off",
    });
    // A fresh object each call: a caller's mutation never leaks into the next.
    expect(thinHarness()).not.toBe(thinHarness());
  });

  it("resolveHarnessConfig(thinHarness()) leaves the meter off and every scaffolding switch off", () => {
    delete process.env.RA_RESOURCE_METER;
    const h = resolveHarnessConfig(thinHarness());
    expect("resourceMeter" in h).toBe(false);
    expect("budgetAnswerTurn" in h).toBe(false);
    expect("parallelToolHint" in h).toBe(false);
    expect("inputPrefetch" in h).toBe(false);
    expect("planToolCatalog" in h).toBe(false);
    expect("finalTurnThinking" in h).toBe(false);
    expect(h.autoTick).toBe(false);
    expect(h.bookkeepingRefund).toBe(false);
    // Spread then override: the documented way to add the meter.
    expect(resolveHarnessConfig({ ...thinHarness(), resourceMeter: true }).resourceMeter).toBe(true);
  });
});

describe("2: run-scoped meter sources", () => {
  it("makeRunBudgetMeter() without a time limit carries no time fields", () => {
    expect(makeRunBudgetMeter()).toEqual({ tokens: 0, cost: 0, inputTokens: 0, outputTokens: 0, llmCalls: 0 });
    expect("startedAtMs" in makeRunBudgetMeter({})).toBe(false);
  });

  it("makeRunBudgetMeter({ timeoutMs }) stamps the start time and the limit", () => {
    const before = Date.now();
    const meter = makeRunBudgetMeter({ timeoutMs: 30_000 });
    expect(meter.timeoutMs).toBe(30_000);
    expect(meter.startedAtMs).toBeGreaterThanOrEqual(before);
    expect(meter.startedAtMs).toBeLessThanOrEqual(Date.now());
    expect("timeoutMs" in makeRunBudgetMeter({ timeoutMs: Number.NaN })).toBe(false);
  });

  it("noteCacheRead records a reported number and leaves the last reading otherwise", () => {
    const meter = makeRunBudgetMeter();
    noteCacheRead(meter, { cacheReadInputTokens: 0 });
    expect(meter.lastCacheReadTokens).toBe(0);
    noteCacheRead(meter, { cacheReadInputTokens: 512 });
    noteCacheRead(meter, {});
    noteCacheRead(meter, undefined);
    expect(meter.lastCacheReadTokens).toBe(512);
  });

  const usageWithCache = { inputTokens: 10, outputTokens: 2, totalTokens: 12, estimatedCost: 0, cacheReadInputTokens: 2048 };
  const observed = (inner: typeof LLMService.Service) =>
    makeObservableLLM().pipe(Layer.provide(Layer.succeed(LLMService, inner)));
  const request: CompletionRequest = { messages: [{ role: "user", content: "hi" }], maxTokens: 16 };

  it("the observable wrapper records cache reads from a streamed call on the run meter", async () => {
    const base = TestLLMService([{ text: "ok" }]);
    const events: readonly StreamEvent[] = [
      { type: "text_delta", text: "ok" },
      { type: "content_complete", content: "ok" },
      { type: "usage", usage: usageWithCache },
    ];
    const inner = { ...base, stream: () => Effect.succeed(Stream.fromIterable(events)) };
    const meter = makeRunBudgetMeter();
    await Effect.runPromise(
      withRunBudgetMeter(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          yield* Stream.runDrain(yield* llm.stream(request));
        }),
        meter,
      ).pipe(Effect.provide(observed(inner))),
    );
    expect(meter.lastCacheReadTokens).toBe(2048);
    expect(meter.tokens).toBe(12);
  }, 15000);

  it("the observable wrapper records cache reads from a complete() call; a call without them keeps the last", async () => {
    const base = TestLLMService([{ text: "ok" }]);
    let calls = 0;
    const inner: typeof LLMService.Service = {
      ...base,
      complete: (req) =>
        base.complete(req).pipe(Effect.map((r) => (calls++ === 0 ? { ...r, usage: usageWithCache } : r))),
    };
    const meter = makeRunBudgetMeter();
    await Effect.runPromise(
      withRunBudgetMeter(
        Effect.gen(function* () {
          const llm = yield* LLMService;
          yield* llm.complete(request);
          expect(meter.lastCacheReadTokens).toBe(2048);
          yield* llm.complete(request);
        }),
        meter,
      ).pipe(Effect.provide(observed(inner))),
    );
    expect(meter.lastCacheReadTokens).toBe(2048);
  }, 15000);
});

describe("3: the kernel places the meter in the request tail", () => {
  const TOOL_SCHEMA = { name: "web-search", description: "Search the web", parameters: [{ name: "query", type: "string", description: "query", required: true }] };

  interface Captured {
    readonly systemPrompt: string | undefined;
    readonly messages: CompletionRequest["messages"];
    readonly tools: CompletionRequest["tools"];
  }

  async function run(opts: {
    readonly harness?: ResolvedHarness;
    readonly register?: (h: RegistrationHarness) => void;
    readonly meter?: RunBudgetMeter;
    readonly tokenLimit?: number;
  }): Promise<readonly Captured[]> {
    const inner = TestLLMService([{ toolCall: { name: "web-search", args: { query: "x" } } }, { text: "FINAL ANSWER: done" }]);
    const captured: Captured[] = [];
    const llm = Layer.succeed(LLMService, LLMService.of({
      ...inner,
      stream: (request) => {
        captured.push({ systemPrompt: request.systemPrompt, messages: request.messages, tools: request.tools });
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
      },
    }));
    const tools = mockToolServiceLayer({
      execute: () => Effect.succeed({ success: true, result: { results: [{ title: "hit", url: "https://example.com", content: "data" }] } }),
      getTool: (name: string) => Effect.succeed({ name, description: "t", parameters: [{ name: "query", type: "string", required: true }] }),
    });
    const reg = new RegistrationHarness();
    opts.register?.(reg);
    const pass = runPass(
      reactKernel,
      {
        task: "search and finish",
        availableToolSchemas: [TOOL_SCHEMA],
        ...(opts.harness ? { harness: opts.harness } : {}),
        ...(opts.register ? { harnessPipeline: new HarnessPipeline(reg._collected) } : {}),
      } as KernelInput,
      { maxIterations: 4, strategy: "reactive", kernelType: "react", taskId: "resource-meter" },
    );
    const metered = opts.meter ? withRunBudgetMeter(pass, opts.meter, opts.tokenLimit !== undefined ? { tokenLimit: opts.tokenLimit } : undefined) : pass;
    await Effect.runPromise(metered.pipe(Effect.provide(Layer.merge(llm, tools)), provideTestEnvelope));
    return captured;
  }

  const lastUserText = (c: Captured): string => {
    const last = c.messages.at(-1)!;
    expect(last.role).toBe("user");
    return messageContentToString(last.content);
  };
  const meterLine = (text: string): string | undefined => text.split("\n").find((l) => l.startsWith("Meter: "));

  it("meter on: every request's tail carries one meter line within the cap, counting down the iterations", async () => {
    const captured = await run({ harness: resolveHarnessConfig({ resourceMeter: true }) });
    expect(captured.length).toBeGreaterThanOrEqual(2);
    const lines = captured.map((c) => {
      const text = lastUserText(c);
      expect(text.split(HARNESS_STATUS_LABEL).length - 1).toBe(1);
      const line = meterLine(text);
      expect(line).toBeDefined();
      expect(textTokens(line!)).toBeLessThanOrEqual(RESOURCE_METER_TOKEN_CAP);
      expect(c.systemPrompt?.includes("Meter:")).toBe(false);
      return line!;
    });
    expect(lines[0]).toMatch(/^Meter: ctx \d+%, 4\/4 iters left$/);
    expect(lines[1]).toMatch(/^Meter: ctx \d+%, 3\/4 iters left$/);
  }, 15000);

  it("with an armed run meter, tokens, time and cache status render from run-scoped sources", async () => {
    const meter = makeRunBudgetMeter({ timeoutMs: 600_000 });
    meter.lastCacheReadTokens = 900;
    const captured = await run({ harness: resolveHarnessConfig({ resourceMeter: true }), meter, tokenLimit: 50_000 });
    const first = meterLine(lastUserText(captured[0]!))!;
    // No call has spent yet: the whole 50k; 600s less the run so far floors to 9m (10m at 0 ms elapsed).
    expect(first).toMatch(/^Meter: ctx \d+%, 4\/4 iters left, 50k tok left, (9|10)m left, cache hit$/);
  }, 15000);

  it("a prompt.meter transform replaces the line and sees the reading", async () => {
    const seen: MeterCtx[] = [];
    const captured = await run({
      harness: resolveHarnessConfig({ resourceMeter: true }),
      register: (h) => h.on("prompt.meter", (_text, ctx) => {
        seen.push(ctx);
        return `Meter: ${ctx.reading.iterationsLeft} calls left`;
      }),
    });
    expect(meterLine(lastUserText(captured[0]!))).toBe("Meter: 4 calls left");
    expect(seen[0]!.reading.maxIterations).toBe(4);
    expect(seen[0]!.phase).toBe("think");
  }, 15000);

  it("hook text over the cap is truncated to 25 tokens", async () => {
    const long = "Meter: ".concat("a very long budget sentence that keeps going ".repeat(12));
    const captured = await run({ harness: resolveHarnessConfig({ resourceMeter: true }), register: (h) => h.on("prompt.meter", () => long) });
    const line = meterLine(lastUserText(captured[0]!))!;
    expect(textTokens(line)).toBeLessThanOrEqual(RESOURCE_METER_TOKEN_CAP);
    expect(long.startsWith(line)).toBe(true);
  }, 15000);

  it("a transform returning null removes the line: the requests equal a meter-off run", async () => {
    const off = await run({ harness: resolveHarnessConfig() });
    const dropped = await run({ harness: resolveHarnessConfig({ resourceMeter: true }), register: (h) => h.on("prompt.meter", () => null) });
    for (const c of dropped) expect(meterLine(lastUserText(c))).toBeUndefined();
    expect(JSON.stringify(dropped)).toBe(JSON.stringify(off));
  }, 15000);

  it("a throwing transform keeps the default line and the run continues", async () => {
    const captured = await run({
      harness: resolveHarnessConfig({ resourceMeter: true }),
      register: (h) => h.on("prompt.meter", () => {
        throw new TypeError("hook bug");
      }),
    });
    expect(captured.length).toBeGreaterThanOrEqual(2);
    expect(meterLine(lastUserText(captured[0]!))).toMatch(/^Meter: ctx \d+%, 4\/4 iters left$/);
  }, 15000);

  it("meter off: requests are byte-identical to a run without the field, and prompt.meter never fires", async () => {
    delete process.env.RA_RESOURCE_METER;
    const fired: string[] = [];
    const without = await run({ harness: resolveHarnessConfig() });
    const explicitOff = await run({
      harness: resolveHarnessConfig({ resourceMeter: false }),
      register: (h) => {
        h.tap("prompt.meter", () => {
          fired.push("tap");
        });
      },
    });
    expect(JSON.stringify(explicitOff)).toBe(JSON.stringify(without));
    expect(fired).toEqual([]);
    for (const c of without) expect(messageContentToString(c.messages.at(-1)!.content).includes("Meter:")).toBe(false);
  }, 15000);
});
