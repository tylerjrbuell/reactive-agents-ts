// Run: bun test packages/reasoning/tests/kernel/loop/killswitch-stop-outcome.test.ts --timeout 20000
//
// A run a compose killswitch stopped is never a success (v0.20.0 false-success
// class, found 2026-12-02). `budgetLimit()` / `timeoutAfter()` / `watchdog()`
// abort with the graceful `stop` verb by default; the run used to end `done`,
// the terminal steps assembled the last tool result as the answer, and the
// strategy result read `completed`, output = the raw tool result,
// terminalOutcome.success true (authority `budget`, or `unclassified:…` for a
// timeout). The `killswitch-stop` terminal step (`kernel/loop/killswitch-stop.ts`)
// ends such a run `failed` with the cause on `error`.
//
// No compose import (reasoning does not depend on it): the hooks below return
// the exact abort shapes the compose killswitches return
// (packages/compose/src/killswitches/*.ts, pinned there).
//
// RED-on-cut: with the `killswitch-stop` step removed from
// KERNEL_TERMINAL_STEPS, the budget / timeout / watchdog / approval cases ship
// "TOOL OUTPUT ROW 1" as a completed answer and fail here.
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import { HarnessPipeline, RegistrationHarness } from "@reactive-agents/core";
import type { Harness } from "@reactive-agents/core";
import { executeReactive } from "../../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../../src/types/config.js";
import { mockToolServiceLayer } from "../../../src/testing/tool-service-mock.js";
import { provideTestEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import { applyKillswitchStop } from "../../../src/kernel/loop/killswitch-stop.js";
import { isKillswitchLimitReason } from "../../../src/kernel/loop/terminate-reason.js";
import { initialKernelState, type KernelState } from "../../../src/kernel/state/kernel-state.js";

const TOOL_OUTPUT = "TOOL OUTPUT ROW 1";
const SCHEMAS = [{ name: "read-tool", description: "read", parameters: [{ name: "q", type: "string", required: true }] }];

const toolLayer = mockToolServiceLayer({
  execute: () => Effect.succeed({ success: true, result: TOOL_OUTPUT }),
  getTool: (name: string) =>
    Effect.succeed({ name, description: "read", parameters: [{ name: "q", type: "string", required: true }] }),
});

const TOOL_THEN_ANSWER: TestTurn[] = [
  { toolCall: { name: "read-tool", args: { q: "a" } } },
  { text: "The record is ROW 1." },
];

const pipelineOf = (gate: (h: Harness) => void): HarnessPipeline => {
  const reg = new RegistrationHarness();
  gate(reg);
  return new HarnessPipeline(reg._collected as ConstructorParameters<typeof HarnessPipeline>[0]);
};

/** Abort before the think after the first (tool) turn, the way budgetLimit()/timeoutAfter() do. */
const beforeThinkStop = (reason: string) =>
  pipelineOf((h) => h.before("think", (ctx) => (ctx.state.tokens >= 1 ? { abort: "stop", reason } : undefined)));

interface Outcome {
  readonly success?: boolean;
  readonly authority?: string;
  readonly terminatedBy?: string;
}

const run = (harnessPipeline: HarnessPipeline, turns: TestTurn[] = TOOL_THEN_ANSWER) =>
  Effect.runPromise(
    executeReactive({
      taskDescription: "Read the record with read-tool and report it.",
      taskType: "research",
      memoryContext: "",
      availableTools: ["read-tool"],
      availableToolSchemas: SCHEMAS,
      config: defaultReasoningConfig,
      harnessPipeline,
    } as never).pipe(Effect.provide(Layer.merge(TestLLMServiceLayer(turns), toolLayer)), provideTestEnvelope),
  ).then((r) => ({
    r,
    outcome: ((r.metadata as { extensions?: { terminalOutcome?: Outcome } }).extensions?.terminalOutcome ?? {}) as Outcome,
  }));

describe("a run a compose killswitch stopped ends failed, never with the last tool result as its answer", () => {
  const cases: ReadonlyArray<{
    name: string;
    pipeline: () => HarnessPipeline;
    reason: RegExp;
    authority: string;
    cause: RegExp;
    turns?: TestTurn[];
  }> = [
    {
      name: "budgetLimit() (before think)",
      pipeline: () => beforeThinkStop("budget-limit:tokens:122/1"),
      reason: /^budget-limit:tokens:/,
      authority: "budget",
      cause: /within the available budget/,
    },
    {
      name: "timeoutAfter() (before think)",
      pipeline: () => beforeThinkStop("timeout-after:50ms"),
      reason: /^timeout-after:50ms$/,
      authority: "timeout",
      cause: /stopped by timeout-after:50ms/,
    },
    {
      name: "watchdog() (after act)",
      pipeline: () => pipelineOf((h) => h.after("act", () => ({ abort: "stop", reason: "watchdog:no-progress-for:900ms" }))),
      reason: /^watchdog:/,
      authority: "guard:watchdog",
      cause: /stopped by watchdog:/,
    },
    {
      name: "requireApprovalFor() denial of the second call (before act)",
      pipeline: () => {
        let acts = 0;
        return pipelineOf((h) =>
          h.before("act", () => (++acts >= 2 ? { abort: "stop", reason: "require-approval-for:denied:read-tool" } : undefined)),
        );
      },
      reason: /^require-approval-for:denied:/,
      authority: "guard:approval_denied",
      cause: /stopped by require-approval-for:denied:read-tool/,
      turns: [
        { toolCall: { name: "read-tool", args: { q: "a" } } },
        { toolCall: { name: "read-tool", args: { q: "b" } } },
        { text: "The record is ROW 1." },
      ],
    },
    {
      name: "maxIterations() (before think)",
      pipeline: () => beforeThinkStop("max-iterations:1"),
      reason: /^max-iterations:1$/,
      authority: "strategy-exhausted",
      cause: /within the available budget/,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: failed, empty output, cause on error, typed authority`, async () => {
      const { r, outcome } = await run(c.pipeline(), c.turns);
      expect(r.status).toBe("failed");
      expect(r.output ?? "").toBe("");
      expect(String(r.error)).toMatch(c.cause);
      expect(String(r.error)).toContain("What was attempted: 1 tool call(s) attempted (read-tool)");
      expect(outcome.success).toBe(false);
      expect(outcome.authority).toBe(c.authority);
      expect(outcome.terminatedBy).toMatch(c.reason);
    }, 20000);
  }

  it("a model answer the run reached before the limit is unaffected", async () => {
    // The gate would fire from the second think on; the model answers on the first.
    const { r, outcome } = await run(beforeThinkStop("budget-limit:tokens:9/1"), [{ text: "The record is ROW 1." }]);
    expect(r.status).toBe("completed");
    expect(r.output).toBe("The record is ROW 1.");
    expect(outcome.success).toBe(true);
    expect(outcome.authority).toBe("model-final");
  }, 20000);

  it("a custom hook's own stop reason is not a killswitch limit: it ends as before", async () => {
    const { r } = await run(beforeThinkStop("enough-data"));
    expect(r.status).toBe("completed");
    expect(r.output).toBe(TOOL_OUTPUT);
  }, 20000);
});

describe("applyKillswitchStop (the killswitch-stop terminal step)", () => {
  const base = initialKernelState({ maxIterations: 4, strategy: "reactive", kernelType: "react" });
  const at = (status: KernelState["status"], terminatedBy: string): KernelState => ({
    ...base,
    status,
    output: TOOL_OUTPUT,
    meta: { ...base.meta, terminatedBy },
  });

  it("flips a done killswitch stop to failed, drops the output, keeps the raw reason", () => {
    const s = applyKillswitchStop(at("done", "budget-limit:cost:0.0900/0.08"));
    expect(s.status).toBe("failed");
    expect(s.output).toBeNull();
    expect(s.meta.terminatedBy).toBe("budget-limit:cost:0.0900/0.08");
  });

  it("leaves every other terminal untouched", () => {
    for (const s of [at("done", "final_answer"), at("done", "killswitch:stop"), at("done", "stop_requested"), at("failed", "timeout-after:1s")]) {
      expect(applyKillswitchStop(s)).toBe(s);
    }
  });

  it("isKillswitchLimitReason covers every compose killswitch family and nothing else", () => {
    for (const r of ["budget-limit:tokens:1/0", "max-iterations:5", "timeout-after:30s", "watchdog:no-progress-for:9ms", "require-approval-for:denied:x"]) {
      expect(isKillswitchLimitReason(r)).toBe(true);
    }
    for (const r of ["killswitch:stop", "max_iterations", "budget_exceeded", "stop_requested", "end_turn", undefined]) {
      expect(isKillswitchLimitReason(r)).toBe(false);
    }
  });
});
