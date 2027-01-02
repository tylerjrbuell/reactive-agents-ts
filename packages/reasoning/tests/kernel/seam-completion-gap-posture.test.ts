// Run: bun test packages/reasoning/tests/kernel/seam-completion-gap-posture.test.ts --timeout 20000
//
// Seam pin for verify/completion-gap.ts: in plan posture a completion gap is
// not a refusal (small-model regression report 2026-12-02, failure class C11).
//
// Live failure (gemma4:e4b, `plan-mcp-auto`, 3 of 5 runs): a plan-posture run
// on a task naming a Notion write presented a complete plan, and the
// completion-gap guard in the final-answer guard chain refused it with
// "Task mentions "notion" but no notion/* tool was called". Plan posture
// withholds every capability tool, so the gap named a tool the model could not
// call; one run went back to `todo` adds and ended `loop_graceful`. The
// open-work rule (592310aee) already made the requested write advisory; this
// older path had no posture check and emitted no guard event.
//
// R5 (the report's pin): plan posture, a task naming Notion, the write tool
// present but withheld; scripted `todo add`, then the plan as text (answer
// turn) or through the `final-answer` tool. The run ends done, no "Task
// mentions" refusal step, and the guard event records the skip.
//
// RED-ON-CUT (verified, then restored): replace `isPlanPosture(input)` in
// `blockingCompletionGaps` with `false` and every R5 case and the unit
// plan-posture case fail (the refusal step appears, no `warn` event).

import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { EventBus, EventBusLive } from "@reactive-agents/core";
import { TestLLMServiceLayer, type TestTurn } from "@reactive-agents/llm-provider";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { guardCompletionGaps } from "../../src/kernel/capabilities/reason/think-guards.js";
import { blockingCompletionGaps, COMPLETION_GAP_GUARD } from "../../src/kernel/capabilities/verify/completion-gap.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import type { KernelInput, KernelRunOptions, KernelState } from "../../src/kernel/state/kernel-state.js";

const TASK = "Plan how to research the BTC price and then create a notion page with the markdown report";
const CREATE: ToolSchema = {
  name: "notion/notion-create-pages",
  description: "Create one or more Notion pages with properties and content.",
  parameters: [{ name: "pages", type: "array", description: "the pages to create", required: true }],
};
const TODO: ToolSchema = {
  name: "todo",
  description: "checklist",
  parameters: [
    { name: "action", type: "string", required: true },
    { name: "items", type: "array", required: false },
  ],
} as ToolSchema;
const PLAN = ["Get the BTC price", "Write the markdown report", "Create the Notion page with notion/notion-create-pages"];
const PLAN_TEXT = `Plan:\n${PLAN.map((s, i) => `${i + 1}. ${s}`).join("\n")}`;
// The answer-turn case needs a reply that skips the prose fast path
// (dispatch-think-response.ts: a `FINAL ANSWER:` prefix does), so it reaches
// the final-answer guard chain the live runs reached. A plain end_turn reply
// exits on the fast path and never meets the guard (why R2 stayed GREEN).
const PLAN_ANSWER = `FINAL ANSWER: ${PLAN_TEXT}`;

type Guard = { guard: string; outcome: string; metadata?: Record<string, unknown> };

const withGuards = <A>(guards: Guard[], body: Effect.Effect<A, unknown, EventBus>) =>
  Effect.gen(function* () {
    const bus = yield* EventBus;
    yield* bus.on("GuardFiredEmitted", (e) => Effect.sync(() => void guards.push({ guard: e.guard, outcome: e.outcome, metadata: e.metadata })));
    return yield* body;
  });

async function runPlan(turns: TestTurn[], posture: "plan" | undefined) {
  const guards: Guard[] = [];
  const input = {
    task: TASK,
    availableToolSchemas: [CREATE, TODO],
    allToolSchemas: [CREATE, TODO],
    metaTools: { todo: true },
    ...(posture !== undefined ? { posture } : {}),
    contextProfile: { tier: "local" },
  } as KernelInput;
  const opts: KernelRunOptions = { maxIterations: 8, strategy: "reactive", kernelType: "react", taskId: "r5", modelId: "gemma4:e4b" };
  const toolLayer = mockToolServiceLayer({
    execute: () => Effect.succeed({ success: true, result: "ok" }),
    getTool: (name: string) => Effect.succeed({ name, description: "t", parameters: [] }),
  });
  const state = await Effect.runPromise(
    withGuards(guards, runPass(reactKernel, input, opts).pipe(Effect.map((p) => p.state as KernelState))).pipe(
      Effect.provide(Layer.mergeAll(TestLLMServiceLayer(turns), toolLayer, EventBusLive)),
    ) as Effect.Effect<KernelState>,
  );
  return { state, guards };
}

const refusalSteps = (state: KernelState) => state.steps.filter((s) => s.type === "observation" && s.content.includes("Task mentions"));

describe("R5: plan posture, a task naming a Notion write, the write withheld", () => {
  it("the plan as text (answer turn): no completion-gap refusal, the run ends done", async () => {
    const { state, guards } = await runPlan(
      [{ toolCall: { name: "todo", args: { action: "add", items: PLAN } } }, { text: PLAN_ANSWER }, { text: PLAN_ANSWER }, { text: PLAN_ANSWER }],
      "plan",
    );
    expect(refusalSteps(state)).toEqual([]);
    expect(state.status).toBe("done");
    const gap = guards.filter((g) => g.guard === COMPLETION_GAP_GUARD);
    expect(gap.some((g) => g.outcome === "warn" && g.metadata?.cause === "plan-posture" && g.metadata?.site === "answer-turn")).toBe(true);
    expect(gap.some((g) => g.outcome === "redirect")).toBe(false);
  }, 30000);

  it("the plan through the final-answer tool: not refused for the withheld write", async () => {
    const { state, guards } = await runPlan(
      [
        { toolCall: { name: "todo", args: { action: "add", items: PLAN } } },
        { toolCall: { name: "final-answer", args: { output: PLAN_TEXT, format: "text", summary: "plan", confidence: "high" } } },
        { text: PLAN_TEXT },
        { text: PLAN_TEXT },
      ],
      "plan",
    );
    expect(refusalSteps(state)).toEqual([]);
    expect(state.status).toBe("done");
    expect(guards.some((g) => g.guard === COMPLETION_GAP_GUARD && g.outcome === "redirect")).toBe(false);
  }, 30000);
});

describe("completion-gap guard (unit): plan posture skips, execute refuses", () => {
  const run = (posture: "plan" | undefined) => {
    const guards: Guard[] = [];
    const input = makeKernelInput({ task: TASK, allToolSchemas: [CREATE], ...(posture !== undefined ? { posture } : {}) } as Partial<KernelInput>);
    const state = makeKernelState({ iteration: 1 });
    const result = Effect.runSync(
      withGuards(guards, guardCompletionGaps(input, state, state.steps, 0, 0)).pipe(Effect.provide(EventBusLive)) as Effect.Effect<KernelState | undefined>,
    );
    return { result, guards };
  };

  it("plan posture: no redirect; one `warn` event with cause plan-posture and the gaps", () => {
    const { result, guards } = run("plan");
    expect(result).toBeUndefined();
    expect(guards).toHaveLength(1);
    expect(guards[0]!.guard).toBe(COMPLETION_GAP_GUARD);
    expect(guards[0]!.outcome).toBe("warn");
    expect(guards[0]!.metadata?.cause).toBe("plan-posture");
    expect(JSON.stringify(guards[0]!.metadata?.gaps)).toContain("notion");
  });

  it("execute posture: the redirect stands and is recorded as `redirect`", () => {
    const { result, guards } = run(undefined);
    expect(result?.pendingGuidance?.oracleGuidance ?? "").toContain('Task mentions "notion"');
    expect(guards.map((g) => `${g.guard}:${g.outcome}`)).toEqual([`${COMPLETION_GAP_GUARD}:redirect`]);
  });

  it("filters non-callable tools out via allowedTools so web-search is never demanded when excluded from the run surface", () => {
    const webSearch: ToolSchema = { name: "web-search", description: "Search the web", parameters: [] };
    const fileRead: ToolSchema = { name: "file-read", description: "Read a file", parameters: [] };
    const guards: Guard[] = [];
    const input = makeKernelInput({
      task: "Look up the architecture notes in the repository",
      allToolSchemas: [webSearch, fileRead],
      availableToolSchemas: [fileRead],
      allowedTools: ["file-read"],
    } as Partial<KernelInput>);
    const gaps = Effect.runSync(
      withGuards(
        guards,
        blockingCompletionGaps({
          input,
          toolsUsed: new Set(["file-read"]),
          steps: [
            makeStep("observation", "notes", {
              observationResult: makeObservationResult("file-read", true, "notes"),
            }),
          ],
          at: { taskId: "cg-1", iteration: 1, site: "answer-turn" },
        }),
      ).pipe(Effect.provide(EventBusLive)) as Effect.Effect<readonly string[]>,
    );
    expect(gaps).toEqual([]);
    expect(guards).toEqual([]);
  });

  it("does not demand web-search when a specialized MCP search tool succeeded (airbnb-kalamazoo)", () => {
    const webSearch: ToolSchema = { name: "web-search", description: "Search the web", parameters: [] };
    const airbnbSearch: ToolSchema = { name: "airbnb/airbnb_search", description: "Search Airbnb listings", parameters: [] };
    const guards: Guard[] = [];
    const input = makeKernelInput({
      task: "Look up Airbnb listings in Kalamazoo, MI for next weekend",
      allToolSchemas: [webSearch, airbnbSearch],
      availableToolSchemas: [webSearch, airbnbSearch],
    } as Partial<KernelInput>);
    const gaps = Effect.runSync(
      withGuards(
        guards,
        blockingCompletionGaps({
          input,
          toolsUsed: new Set(["airbnb/airbnb_search"]),
          steps: [
            makeStep("action", "airbnb/airbnb_search", {
              toolCall: { id: "tc1", name: "airbnb/airbnb_search", arguments: { location: "Kalamazoo, MI" } },
            }),
            makeStep("observation", '{"listings":[{"name":"Cozy Cottage"}]}', {
              toolCallId: "tc1",
              observationResult: makeObservationResult("airbnb/airbnb_search", true, '{"listings":[{"name":"Cozy Cottage"}]}'),
            }),
          ],
          at: { taskId: "cg-2", iteration: 1, site: "answer-turn" },
        }),
      ).pipe(Effect.provide(EventBusLive)) as Effect.Effect<readonly string[]>,
    );
    expect(gaps).toEqual([]);
    expect(guards).toEqual([]);
  });

  it("emits warn (not redirect) with cause substantive-tools-executed when real domain tools already succeeded", () => {
    const githubSearch: ToolSchema = { name: "github/search_repositories", description: "Search repos", parameters: [] };
    const guards: Guard[] = [];
    const input = makeKernelInput({
      task: TASK,
      allToolSchemas: [CREATE, githubSearch],
      availableToolSchemas: [CREATE, githubSearch],
    } as Partial<KernelInput>);
    const gaps = Effect.runSync(
      withGuards(
        guards,
        blockingCompletionGaps({
          input,
          toolsUsed: new Set(["github/search_repositories"]),
          steps: [
            makeStep("observation", "found 3 matching repos", {
              observationResult: makeObservationResult("github/search_repositories", true, "found 3 matching repos"),
            }),
          ],
          at: { taskId: "cg-substantive", iteration: 2, site: "answer-turn" },
        }),
      ).pipe(Effect.provide(EventBusLive)) as Effect.Effect<readonly string[]>,
    );
    expect(gaps).toEqual([]);
    expect(guards).toHaveLength(1);
    expect(guards[0]!.guard).toBe(COMPLETION_GAP_GUARD);
    expect(guards[0]!.outcome).toBe("warn");
    expect(guards[0]!.metadata?.cause).toBe("substantive-tools-executed");
    expect(guards[0]!.metadata?.successfulToolCalls).toBe(1);
  });

  it("still redirects when only meta-tools or failed domain tool calls occurred (0 successful domain calls)", () => {
    const githubSearch: ToolSchema = { name: "github/search_repositories", description: "Search repos", parameters: [] };
    const guards: Guard[] = [];
    const input = makeKernelInput({
      task: TASK,
      allToolSchemas: [CREATE, githubSearch, TODO],
      availableToolSchemas: [CREATE, githubSearch, TODO],
    } as Partial<KernelInput>);
    const gaps = Effect.runSync(
      withGuards(
        guards,
        blockingCompletionGaps({
          input,
          toolsUsed: new Set(["todo"]),
          steps: [
            makeStep("observation", "todo added", {
              observationResult: makeObservationResult("todo", true, "todo added"),
            }),
            makeStep("observation", "500 server error", {
              observationResult: makeObservationResult("github/search_repositories", false, "500 server error"),
            }),
          ],
          at: { taskId: "cg-zero-ok", iteration: 2, site: "final-answer-tool" },
        }),
      ).pipe(Effect.provide(EventBusLive)) as Effect.Effect<readonly string[]>,
    );
    expect(gaps.length).toBeGreaterThan(0);
    expect(guards.map((g) => `${g.guard}:${g.outcome}`)).toEqual([`${COMPLETION_GAP_GUARD}:redirect`]);
  });
});
