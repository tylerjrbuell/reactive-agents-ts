import { describe, it, expect, afterEach } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService, TestLLMService, TestLLMServiceLayer, type LLMErrors, type StreamEvent } from "@reactive-agents/llm-provider";
import { buildEnvironmentContext, withEnvContext } from "../src/context/context-engine.js";
import { executeReActKernel } from "../src/kernel/loop/react-kernel.js";
import { mockToolServiceLayer } from "../src/testing/tool-service-mock.js";

describe("buildEnvironmentContext — env block (ported from deleted buildStaticContext wrapper, Phase 1b)", () => {
  const PRIOR = process.env.RA_ENV_TIME_PRECISION;
  afterEach(() => {
    if (PRIOR === undefined) delete process.env.RA_ENV_TIME_PRECISION;
    else process.env.RA_ENV_TIME_PRECISION = PRIOR;
  });

  it("includes Date: line", () => {
    expect(buildEnvironmentContext()).toContain("Date:");
  });

  it("OMITS the volatile Time: line by DEFAULT (KV-cache prefix stability)", () => {
    delete process.env.RA_ENV_TIME_PRECISION;
    const ctx = buildEnvironmentContext();
    expect(ctx).not.toContain("Time:");
    expect(ctx).toContain("Date:");
  });

  it("includes Timezone: line", () => {
    expect(buildEnvironmentContext()).toContain("Timezone:");
  });

  it("merges custom environment context keys", () => {
    const ctx = buildEnvironmentContext({ Agent: "cortex-desk", RunId: "abc123" });
    expect(ctx).toContain("Agent: cortex-desk");
    expect(ctx).toContain("RunId: abc123");
  });
});

describe("buildEnvironmentContext — time precision (control-first KV-cache knob)", () => {
  const PRIOR = process.env.RA_ENV_TIME_PRECISION;
  afterEach(() => {
    if (PRIOR === undefined) delete process.env.RA_ENV_TIME_PRECISION;
    else process.env.RA_ENV_TIME_PRECISION = PRIOR;
  });

  it("default (date): Date present, Time absent → stable prefix", () => {
    delete process.env.RA_ENV_TIME_PRECISION;
    const env = buildEnvironmentContext();
    expect(env).toContain("Date:");
    expect(env).not.toContain("Time:");
  });

  it("explicit param 'minute' restores the Time line (opt-in)", () => {
    const env = buildEnvironmentContext(undefined, "minute");
    expect(env).toContain("Time:");
  });

  it("RA_ENV_TIME_PRECISION=minute env override restores the Time line", () => {
    process.env.RA_ENV_TIME_PRECISION = "minute";
    const env = buildEnvironmentContext();
    expect(env).toContain("Time:");
  });

  it("explicit param wins over env (param 'date' + env 'minute' → no Time)", () => {
    process.env.RA_ENV_TIME_PRECISION = "minute";
    const env = buildEnvironmentContext(undefined, "date");
    expect(env).not.toContain("Time:");
  });
});

// Fork-replay hooks (2026-12-02): a forked or replayed run must be able to show
// the model the RECORDED date, not the clock's. A custom field under a built-in
// label (`.withEnvironment({ Date })`) replaces that line in place.
describe("buildEnvironmentContext — a custom field pins a built-in line", () => {
  const DATE = "Monday, December 1, 2026";

  it("no custom fields: the block is unchanged (Date, Timezone, Platform from the clock and host)", () => {
    const lines = buildEnvironmentContext(undefined, "date").split("\n");
    expect(lines[0]).toBe("Environment:");
    expect(lines[1]).toMatch(/^Date: \w+day, \w+ \d{1,2}, \d{4}$/);
    expect(lines[2]).toBe(`Timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
    expect(lines[3]).toBe(`Platform: ${process.platform} (${process.arch})`);
    expect(lines).toHaveLength(4);
  });

  it("a Date field replaces the Date line in place; no second Date line", () => {
    const env = buildEnvironmentContext({ Date: DATE, "User Location": "Lisbon" }, "date");
    const lines = env.split("\n");
    expect(lines[1]).toBe(`Date: ${DATE}`);
    expect(lines.filter((l) => l.startsWith("Date:"))).toHaveLength(1);
    expect(lines.at(-1)).toBe("User Location: Lisbon");
  });

  it("the pinned block is byte-identical across calls (a fork reproduces it)", () => {
    const pins = { Date: DATE, Time: "09:15 AM", Timezone: "UTC", Platform: "linux (x64)" };
    const env = buildEnvironmentContext(pins, "minute");
    expect(env).toBe("Environment:\nDate: Monday, December 1, 2026\nTime: 09:15 AM\nTimezone: UTC\nPlatform: linux (x64)");
    expect(buildEnvironmentContext(pins, "minute")).toBe(env);
  });

  it("a Time field without a time line (date precision) still lists, as before", () => {
    const env = buildEnvironmentContext({ Time: "09:15 AM" }, "date");
    expect(env.split("\n").at(-1)).toBe("Time: 09:15 AM");
  });

  it("through a kernel run: the pinned Date reaches the model's prompt and the clock's does not", async () => {
    const clockDate = new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
    const run = (environmentContext?: Record<string, string>) =>
      Effect.runPromise(
        executeReActKernel({ task: "What is today's date?", maxIterations: 2, ...(environmentContext ? { environmentContext } : {}) }).pipe(
          Effect.provide(
            TestLLMServiceLayer([
              { match: `Date: ${clockDate}`, text: "FINAL ANSWER: clock" },
              { match: `Date: ${DATE}`, text: "FINAL ANSWER: pinned" },
            ]),
          ),
        ),
      );
    expect((await run()).output).toBe("clock");
    expect((await run({ Date: DATE })).output).toBe("pinned");
  });

  it("pins Environment Date once at run start across midnight rollover (23:59:59 -> 00:00:01) with zero prefix drift", async () => {
    const RealDate = globalThis.Date;
    let currentMs = new RealDate(2026, 11, 31, 23, 59, 59).getTime();
    class FakeDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(currentMs);
        else super(...(args as [number]));
      }
      static override now(): number {
        return currentMs;
      }
    }
    const systemPrompts: string[] = [];
    const inner = TestLLMService([
      { toolCall: { name: "ping", args: { q: "1" } } },
      { text: "FINAL ANSWER: done" },
    ]);
    const llm = Layer.succeed(
      LLMService,
      LLMService.of({
        ...inner,
        stream: (request) => {
          systemPrompts.push(request.systemPrompt ?? "");
          // Advance clock past midnight before iteration 1 executes.
          currentMs = new RealDate(2027, 0, 1, 0, 0, 1).getTime();
          return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
        },
      }),
    );
    const tools = mockToolServiceLayer({
      execute: () => Effect.succeed({ success: true, result: "pong" }),
      getTool: (name: string) => Effect.succeed({ name, description: "ping", parameters: [{ name: "q", type: "string", required: true }] }),
    });
    globalThis.Date = FakeDate as DateConstructor;
    try {
      await Effect.runPromise(
        executeReActKernel({
          task: "Ping once and finish.",
          maxIterations: 4,
          availableToolSchemas: [{ name: "ping", description: "ping", parameters: [{ name: "q", type: "string", description: "q", required: true }] }],
        }).pipe(Effect.provide(Layer.merge(llm, tools))),
      );
    } finally {
      globalThis.Date = RealDate;
    }
    expect(systemPrompts.length).toBeGreaterThanOrEqual(2);
    expect(systemPrompts[0]).toContain("Date: Thursday, December 31, 2026");
    expect(systemPrompts[1]).toBe(systemPrompts[0]);
    expect(systemPrompts[1]).not.toContain("January 1, 2027");
  });

  it("withEnvContext is idempotent when Environment Date header is already pinned", () => {
    const pinned = withEnvContext("You are helpful.", { Date: DATE });
    expect(withEnvContext(pinned, { Date: "Friday, January 1, 2027" })).toBe(pinned);
  });
});
