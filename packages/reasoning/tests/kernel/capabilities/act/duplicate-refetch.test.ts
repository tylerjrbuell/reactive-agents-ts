// Run: bun test packages/reasoning/tests/kernel/capabilities/act/duplicate-refetch.test.ts --timeout 15000
/**
 * R2 — an exact re-fetch is a cached replay, never a failed or denied call.
 *
 * Owner traces (gemini-flash, umami task, maxIterations 16):
 * - 01M7SZPWPNY8: seq 1356 re-sent the call of seq 1267 with its argument keys
 *   in another order.
 * - 01M7T08Q64H1: seven distinct get_website_metrics calls ran (one compacted
 *   to `_tool_result_1`), then a batch of four exact repeats, keys reordered
 *   (seq 253=160, 258=158, 263=162, 268=199).
 *
 * `duplicateGuard` compared raw `JSON.stringify`, so it missed every one, and
 * `repetitionGuard` refused them with "You have already called ... 7 times. Stop
 * repeating this tool". The calls were recorded ok:false, and Cortex showed them
 * as red "unique calls denied".
 *
 * Fixed: the duplicate check compares canonical arguments; the reply replays
 * the earlier result (the full stored copy when it was compacted), says
 * "Already fetched at step N; this is that result.", is recorded as a success,
 * and fires `duplicate_guard` as a `redirect`, not a `block`.
 */
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { EventBus, EventBusLive, HarnessPipeline, RegistrationHarness } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { TextParseDriver, type ToolCallSpec } from "@reactive-agents/tools";
import { handleActing } from "../../../../src/kernel/capabilities/act/act.js";
import { checkToolCall, defaultGuards, duplicateGuard } from "../../../../src/kernel/capabilities/act/guard.js";
import { makeStep } from "../../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelHooks,
  type KernelInput,
  type KernelState,
  type ToolServiceInstance,
} from "../../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../../src/context/context-profile.js";
import type { ReasoningStep } from "../../../../src/types/index.js";
import { withEvidence } from "../../tool-evidence-fixture.js";

const METRICS = "umami/get_website_metrics";
let seq = 0;
const call = (args: Record<string, unknown>): ToolCallSpec => {
  seq += 1;
  return { id: `c${seq}`, name: METRICS, arguments: args };
};

function ran(tc: ToolCallSpec, result: string, storedKey?: string): ReasoningStep[] {
  return [
    makeStep("action", `${tc.name}(${JSON.stringify(tc.arguments)})`, { toolCall: tc }),
    makeStep("observation", result, {
      toolCallId: tc.id,
      ...(storedKey !== undefined ? { storedKey } : {}),
      observationResult: makeObservationResult(tc.name, true, result),
    }),
  ];
}

const day = { websiteId: "w1", startAt: "2026-11-17T00:00:00.000Z", endAt: "2026-11-17T23:59:59.000Z" };
const PREVIEW = "[umami/get_website_metrics result — compressed preview]\nType: Object(7 keys) | data: Array(20)";
/** The compacted result's full stored copy (scripted rows <= 300c for inline replay pin). */
const FULL_PATH = JSON.stringify({ type: "path", data: Array.from({ length: 8 }, (_, i) => ({ x: `/p${i}`, y: 8 - i })) });

/** 01M7T08Q64H1's seven distinct calls, in its key orders; `path` was compacted. */
const sevenDistinct = (): ReasoningStep[] => [
  ...ran(call({ startAt: day.startAt, websiteId: day.websiteId, type: "path", endAt: day.endAt }), PREVIEW, "_tool_result_1"),
  ...ran(call({ startAt: day.startAt, type: "referrer", websiteId: day.websiteId, endAt: day.endAt }), "rows: r1 9"),
  ...ran(call({ websiteId: day.websiteId, type: "channel", endAt: day.endAt, startAt: day.startAt }), "rows: c1 7"),
  ...ran(call({ ...day, type: "country" }), "rows: k1 4"),
  ...ran(call({ ...day, type: "browser" }), "rows: b1 3"),
  ...ran(call({ ...day, type: "device" }), "rows: d1 2"),
  ...ran(call({ websiteId: day.websiteId, type: "utmCampaign", startAt: day.startAt, endAt: day.endAt }), "rows: u1 1"),
];

/** The batch of four exact repeats, keys reordered as gemini sent them. */
const fourRepeats = (): ToolCallSpec[] => [
  call({ startAt: day.startAt, type: "referrer", endAt: day.endAt, websiteId: day.websiteId }),
  call({ endAt: day.endAt, type: "path", websiteId: day.websiteId, startAt: day.startAt }),
  call({ endAt: day.endAt, websiteId: day.websiteId, startAt: day.startAt, type: "channel" }),
  call({ websiteId: day.websiteId, startAt: day.startAt, type: "utmCampaign", endAt: day.endAt }),
];

const input = {
  task: "Analyze my website stats for the last 5 days to see the cause of the recent traffic spike",
  availableToolSchemas: [{ name: METRICS, description: "metrics ranking", parameters: [] }],
  harnessPipeline: new HarnessPipeline(new RegistrationHarness()._collected),
  requiredToolQuantities: {},
  nextMovesPlanning: { maxBatchSize: 4 },
} as KernelInput;

function stateOf(steps: ReasoningStep[], pending: readonly ToolCallSpec[] = []): KernelState {
  const base = initialKernelState({ maxIterations: 16, strategy: "reactive", kernelType: "react", taskId: "r2" });
  return withEvidence({
    ...base,
    status: "acting",
    steps,
    scratchpad: new Map([["_tool_result_1", FULL_PATH]]),
    meta: { ...base.meta, maxIterations: 16, pendingNativeToolCalls: [...pending], lastThought: "go", lastThinking: null },
  } as KernelState);
}

type Completed = { readonly result: string; readonly success: boolean };

describe("R2 — exact re-fetch is a cached replay", () => {
  it("guard level: each key-reordered repeat replays its own earlier result, never 'already called N times'", () => {
    const steps = sevenDistinct();
    const expected = [FULL_PATH, "rows: r1 9", "rows: c1 7", "rows: u1 1"];
    const repeats = fourRepeats();
    const order = [1, 0, 2, 3]; // fourRepeats() is referrer, path, channel, utmCampaign
    repeats.forEach((tc, i) => {
      const outcome = checkToolCall(defaultGuards)(tc, stateOf(steps), input);
      expect(outcome.pass).toBe(false);
      if (outcome.pass) return;
      expect(outcome.guard).toBe("duplicate_guard");
      expect(outcome.replay).toBe(true);
      expect(outcome.observation).not.toContain("You have already called");
      expect(outcome.observation).not.toContain("Stop repeating");
      expect(outcome.observation.startsWith(expected[order[i]!]!)).toBe(true);
      expect(outcome.observation).toMatch(/Already fetched at step \d+; this is that result\./);
    });
  });

  it("a compacted earlier result is replayed in full from its stored copy, not as the preview", () => {
    const outcome = duplicateGuard(fourRepeats()[1]!, stateOf(sevenDistinct()), input);
    expect(outcome.pass).toBe(false);
    if (outcome.pass) return;
    expect(outcome.observation).toContain(FULL_PATH);
    expect(outcome.observation).not.toContain("compressed preview");
    // The path call is the first step of the run.
    expect(outcome.observation).toContain("Already fetched at step 1;");
  });

  it("act path: the four repeats are answered as successes and fire duplicate_guard redirect, with no tool execution", async () => {
    const completed: Completed[] = [];
    const hooks: KernelHooks = {
      ...noopHooks,
      onObservation: (_s, result, success) => Effect.sync(() => void completed.push({ result, success })),
    };
    let executed = 0;
    const toolService: Option.Option<ToolServiceInstance> = Option.some({
      execute: () => Effect.sync(() => { executed += 1; return { success: true, result: "rows: fresh" }; }),
      getTool: () => Effect.fail(new Error("no schema")),
      listTools: () => Effect.succeed([]),
    });
    const profile = CONTEXT_PROFILES["mid"];
    const ctx: KernelContext = {
      input: input as KernelContext["input"],
      profile,
      compression: { budget: profile.toolResultMaxChars ?? 800, previewItems: 3, autoStore: true, codeTransform: true },
      toolService,
      hooks,
      toolCallingDriver: new TextParseDriver(),
    };
    const repeats = fourRepeats();
    const { state, fired } = await Effect.runPromise(
      Effect.gen(function* () {
        const fired: { guard: string; outcome: string }[] = [];
        const bus = yield* EventBus;
        yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => void fired.push({ guard: e.guard, outcome: e.outcome })));
        const state = yield* handleActing(stateOf(sevenDistinct(), repeats), ctx).pipe(Effect.provide(TestLLMServiceLayer()));
        return { state, fired };
      }).pipe(Effect.provide(EventBusLive)),
    );

    expect(executed).toBe(0);
    expect(completed).toHaveLength(4);
    for (const c of completed) {
      expect(c.success).toBe(true);
      expect(c.result).not.toContain("You have already called");
    }
    const dup = fired.filter((f) => f.guard === "duplicate_guard");
    expect(dup).toHaveLength(4);
    expect(dup.every((f) => f.outcome === "redirect")).toBe(true);
    expect(fired.some((f) => f.guard === "repetition_guard")).toBe(false);
    for (const tc of repeats) {
      const obs = state.steps.find((s) => s.type === "observation" && s.metadata?.toolCallId === tc.id);
      expect(obs?.metadata?.observationResult?.success).toBe(true);
    }
  }, 15000);

  it("whitespace-only differences in string args are the same call", () => {
    const steps = ran(call({ query: "traffic  spike" }), "result A");
    expect(duplicateGuard(call({ query: " traffic spike " }), stateOf(steps), input).pass).toBe(false);
  });

  it("an uncompacted earlier result replays its own text with no recall pointer", () => {
    const steps = ran(call({ ...day, type: "referrer" }), "rows: r1 9");
    const outcome = duplicateGuard(call({ type: "referrer", ...day }), stateOf(steps), input);
    expect(outcome.pass).toBe(false);
    if (!outcome.pass) {
      expect(outcome.observation.startsWith("rows: r1 9 [Already done")).toBe(true);
      expect(outcome.observation).not.toContain("recall(");
    }
  });

  it("a call with different args is not a duplicate", () => {
    const steps = ran(call({ ...day, type: "referrer" }), "rows: r1 9");
    expect(duplicateGuard(call({ ...day, type: "referrer", limit: 10 }), stateOf(steps), input)).toEqual({ pass: true });
  });

  it("caps large (> 300 chars) cached-result redirect payloads at <= 300 chars with compact step & recall pointer", () => {
    const hugeStored = JSON.stringify({ type: "path", rows: Array.from({ length: 500 }, (_, i) => ({ x: `/page-${i}`, y: 500 - i })) });
    expect(hugeStored.length).toBeGreaterThan(10_000);
    const tc = call({ ...day, type: "huge-stored" });
    const steps = ran(tc, PREVIEW, "_tool_result_1");
    const st = stateOf(steps);
    st.scratchpad.set("_tool_result_1", hugeStored);

    const outcome = duplicateGuard(call({ type: "huge-stored", ...day }), st, input);
    expect(outcome.pass).toBe(false);
    if (outcome.pass) return;
    expect(outcome.guard).toBe("duplicate_guard");
    expect(outcome.replay).toBe(true);
    expect(outcome.observation.length).toBeLessThanOrEqual(300);
    expect(outcome.observation).toContain("Already fetched at step 1 — use recall if you need details, or write your final answer now");
    expect(outcome.observation).toContain('recall("_tool_result_1")');
    expect(outcome.observation).not.toContain("/page-499");

    // Uncompacted > 300c observation without storedKey is also capped at <= 300 chars without a bogus recall key.
    const bigRaw = "x".repeat(1200);
    const rawTc = call({ ...day, type: "huge-raw" });
    const rawOutcome = duplicateGuard(call({ type: "huge-raw", ...day }), stateOf(ran(rawTc, bigRaw)), input);
    expect(rawOutcome.pass).toBe(false);
    if (rawOutcome.pass) return;
    expect(rawOutcome.observation.length).toBeLessThanOrEqual(300);
    expect(rawOutcome.observation).toContain("Already fetched at step 1 — use recall if you need details, or write your final answer now");
    expect(rawOutcome.observation).not.toContain("recall(");
  });
});

describe("RC-3 — duplicate spawn-agents redirects to manage-agents continue", () => {
  const spawnCall = (id: string): ToolCallSpec => ({
    id,
    name: "spawn-agents",
    arguments: { agents: [{ name: "pricing", task: "Check pricing doc" }] },
  });

  const SPAWN_OUTPUT =
    '✓ Sub-agent "pricing" (2 steps, 410 tok):\npricing.txt was not found.\n\n⏳ Still running (1): pricing (id: agent-pricing-1, status: running)';

  it("includes manage-agents continue redirect and existing agent ID when manage-agents is in the tool surface", () => {
    const steps = ran(spawnCall("s1"), SPAWN_OUTPUT);
    const inputWithManage = {
      ...input,
      availableToolSchemas: [
        { name: "spawn-agents", description: "spawn sub-agents", parameters: [] },
        { name: "manage-agents", description: "manage running sub-agents", parameters: [] },
      ],
    } as KernelInput;

    const first = duplicateGuard(spawnCall("s2"), stateOf(steps), inputWithManage);
    expect(first.pass).toBe(false);
    if (first.pass) return;
    expect(first.guard).toBe("duplicate_guard");
    expect(first.replay).toBe(true);
    expect(first.observation).toContain("manage-agents");
    expect(first.observation).toContain('action: "continue"');
    expect(first.observation).toContain("agent-pricing-1");

    // Repeat refusal after a prior guard refusal also keeps the redirect + ID.
    const stepsWithPriorRefusal: ReasoningStep[] = [
      ...steps,
      makeStep("action", "spawn-agents(...)", { toolCall: spawnCall("s2") }),
      makeStep("observation", first.observation, {
        toolCallId: "s2",
        frameworkInstrumentation: "harness-guard",
        observationResult: makeObservationResult("spawn-agents", true, first.observation),
      }),
    ];
    const repeat = duplicateGuard(spawnCall("s3"), stateOf(stepsWithPriorRefusal), inputWithManage);
    expect(repeat.pass).toBe(false);
    if (repeat.pass) return;
    expect(repeat.observation).toContain("manage-agents");
    expect(repeat.observation).toContain('action: "continue"');
    expect(repeat.observation).toContain("agent-pricing-1");
  });

  it("omits manage-agents redirect when manage-agents is absent from the tool surface", () => {
    const steps = ran(spawnCall("s1"), SPAWN_OUTPUT);
    const inputWithoutManage = {
      ...input,
      availableToolSchemas: [
        { name: "spawn-agents", description: "spawn sub-agents", parameters: [] },
      ],
    } as KernelInput;

    const outcome = duplicateGuard(spawnCall("s2"), stateOf(steps), inputWithoutManage);
    expect(outcome.pass).toBe(false);
    if (outcome.pass) return;
    expect(outcome.guard).toBe("duplicate_guard");
    expect(outcome.observation).not.toContain("manage-agents");
    expect(outcome.observation).not.toContain('action: "continue"');
  });
});

describe("Stage 3b 2a — transient retryable HTTP/rate-limit exemption from duplicate_guard", () => {
  const curlCall = (id: string): ToolCallSpec => ({
    id,
    name: "shell-execute",
    arguments: { command: "curl -i https://api.example.com/v1/items" },
  });
  const shellInput = {
    ...input,
    availableToolSchemas: [{ name: "shell-execute", description: "run shell command", parameters: [] }],
  } as KernelInput;

  const HTTP_429 = "HTTP/1.1 429 Too Many Requests\nRetry-After: 1\n{\"error\":\"rate_limited\"}";

  it("allows up to 3 fresh retries after HTTP 429 + Retry-After (ok: true) and blocks on the 4th retry", () => {
    // Initial attempt returned 429 with ok: true (e.g. curl -i exits 0).
    let steps = ran(curlCall("r0"), HTTP_429);

    // Retries 1, 2, 3 must pass both duplicateGuard and the full defaultGuards pipeline.
    for (let retry = 1; retry <= 3; retry++) {
      const next = curlCall(`r${retry}`);
      expect(duplicateGuard(next, stateOf(steps), shellInput)).toEqual({ pass: true });
      expect(checkToolCall(defaultGuards)(next, stateOf(steps), shellInput)).toEqual({ pass: true });
      steps = [...steps, ...ran(next, HTTP_429)];
    }

    // Retry 4 (5th total identical call) must engage duplicate_guard so infinite loops still terminate.
    const fourth = checkToolCall(defaultGuards)(curlCall("r4"), stateOf(steps), shellInput);
    expect(fourth.pass).toBe(false);
    if (fourth.pass) return;
    expect(fourth.guard).toBe("duplicate_guard");
    expect(fourth.replay).toBe(true);
  });

  it("exempts 502/503/504, Service Unavailable, ECONNRESET, and ETIMEDOUT up to 3 fresh retries", () => {
    for (const payload of [
      "HTTP/1.1 502 Bad Gateway",
      "HTTP/2 503 Service Unavailable",
      "HTTP/1.1 504 Gateway Timeout",
      "Error: read ECONNRESET",
      "Error: connect ETIMEDOUT 10.0.0.1:443",
    ]) {
      const steps = ran(curlCall("t0"), payload);
      expect(checkToolCall(defaultGuards)(curlCall("t1"), stateOf(steps), shellInput)).toEqual({ pass: true });
    }
  });

  it("re-engages duplicate_guard immediately once a retry succeeds with non-transient 200 OK", () => {
    const steps = [
      ...ran(curlCall("s0"), HTTP_429),
      ...ran(curlCall("s1"), "HTTP/1.1 200 OK\n{\"items\":[1,2,3]}"),
    ];
    const outcome = checkToolCall(defaultGuards)(curlCall("s2"), stateOf(steps), shellInput);
    expect(outcome.pass).toBe(false);
    if (outcome.pass) return;
    expect(outcome.guard).toBe("duplicate_guard");
    expect(outcome.replay).toBe(true);
    expect(outcome.observation).toContain("HTTP/1.1 200 OK");
  });
});
