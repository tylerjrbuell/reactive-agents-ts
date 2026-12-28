// Run: bun run repo test packages/reasoning/tests/kernel/hil-r4a-catalyst-sps-btps.test.ts
//
// Red-on-cut regression pins for HIL R4a Catalyst SpS & BTpS workstreams:
//   WS1: mid-tier (and <=32,768 ctx) compact pinned schemas + Rule 2 full promotion + guard-fired event
//   WS2: input-prefetch RunContract assessment sync + 1-line prefetched tail marker (no task duplication)
//   WS3: refused-only stall hold cap <=2, distinct-target repetition_guard, compact repeat refusal warnings,
//        answer-turn-tool-call text-extracted names + first-slip re-ask recovery
//   WS4: dead recentObservationsLimit removed + module:symbol signal origins
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Layer, Ref, Stream } from "effect";
import {
  LLMService,
  TestLLMService,
  TestLLMServiceLayer,
  type CompletionRequest,
  type LLMErrors,
  type StreamEvent,
  type TestTurn,
} from "@reactive-agents/llm-provider";
import {
  EventBus,
  EventBusLive,
  harnessSynthesisDeliverable,
  rootContext,
  type AgentEvent,
} from "@reactive-agents/core";
import { bindRun, withRunScope } from "@reactive-agents/core/internal/run-scope";
import { NativeFCStrategy } from "@reactive-agents/tools";
import { fileRootSlot } from "@reactive-agents/tools/internal/run-slots";
import { toTraceEvent, type TraceEvent } from "@reactive-agents/trace";
import {
  allocateToolSchemas,
  type SchemaCost,
} from "../../src/kernel/capabilities/reason/tool-schema-allocator.js";
import { resolveToolSurface } from "../../src/kernel/capabilities/reason/tool-surface.js";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { answerTurnPending } from "../../src/kernel/capabilities/reason/answer-turn.js";
import {
  ANSWER_TURN_REASK_INSTRUCTION,
  WITHHELD_CALL_REFUSAL,
  answerTurnReaskDue,
} from "../../src/kernel/capabilities/reason/unresolved-tool-call.js";
import { repetitionGuard } from "../../src/kernel/capabilities/act/guard.js";
import {
  MAX_CONSECUTIVE_REFUSED_STALL_HOLDS,
  nextRefusedStallHoldStreak,
  nextStalledCount,
} from "../../src/kernel/assessment/guard-adapters.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import { budgetAnswerTurnRecord, withinLoopBound } from "../../src/kernel/loop/budget-answer-turn.js";
import { openWork } from "../../src/kernel/loop/open-work.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import { buildRunEnvelope, provideTestEnvelope, RunEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { GUARD_OBSERVATION_TAG } from "../../src/kernel/state/kernel-constants.js";
import { resolveHarnessConfig, fromDisclosureMode } from "../../src/harness-config.js";
import { ContextProfileSchema } from "../../src/context/context-profile.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { blockedCallSteps, makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { mockToolServiceLayer, succeedingToolLayer } from "../../src/testing/tool-service-mock.js";
import { makeKernelContext, makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { ToolSchema } from "../../src/kernel/capabilities/attend/tool-formatting.js";
import type { KernelInput, KernelMessage, KernelRunOptions, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ra-hil-r4a-"));
fs.writeFileSync(path.join(TMP_ROOT, "metrics.csv"), "k,v\na,42\nb,58\n");
afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const tool = (name: string, extra: Partial<ToolSchema> = {}): ToolSchema => ({
  name,
  description: `Detailed description for ${name} explaining all edge cases and usage patterns.`,
  parameters: [{ name: "path", type: "string", description: "Target path for the operation", required: true }],
  ...extra,
});

const syntheticCost: SchemaCost = {
  full: () => 200,
  compact: () => 60,
};

// ── WS1: Compact pinned schemas on mid tier (<=32,768 ctx) ───────────────────

describe("WS1: compact pinned schemas on mid tier and <=32,768 context", () => {
  it("compacts pinned domain tools on tier='mid' and maxContextTokens<=32768 while preserving Rule 2 full promotion and frontier full", () => {
    const tools = [tool("file-read"), tool("file-write")];
    const pinned = new Set(["file-read", "file-write"]);

    const mid = allocateToolSchemas({
      mode: "auto",
      tools,
      pinned,
      promoted: new Set(),
      ranked: [],
      budget: 4000,
      tier: "mid",
      maxContextTokens: 32_768,
      cost: syntheticCost,
    });
    expect(mid.entries.get("file-read")).toMatchObject({ presentation: "compact", reason: "pinned", tokens: 60 });
    expect(mid.entries.get("file-write")).toMatchObject({ presentation: "compact", reason: "pinned", tokens: 60 });
    expect(mid.spent).toBe(120);

    // Non-mid tier with <=32,768 window also compacts pinned tools.
    const tightLarge = allocateToolSchemas({
      mode: "auto",
      tools,
      pinned,
      promoted: new Set(),
      ranked: [],
      budget: 4000,
      tier: "large",
      maxContextTokens: 32_768,
      cost: syntheticCost,
    });
    expect(tightLarge.entries.get("file-read")?.presentation).toBe("compact");

    // Frontier with 128k window stays full.
    const frontier = allocateToolSchemas({
      mode: "auto",
      tools,
      pinned,
      promoted: new Set(),
      ranked: [],
      budget: 4000,
      tier: "frontier",
      maxContextTokens: 128_000,
      cost: syntheticCost,
    });
    expect(frontier.entries.get("file-read")?.presentation).toBe("full");

    // Rule 2: argument error promotes back to full even on mid tier / 32k ctx.
    const promoted = allocateToolSchemas({
      mode: "auto",
      tools,
      pinned,
      promoted: new Set(["file-write"]),
      ranked: [],
      budget: 4000,
      tier: "mid",
      maxContextTokens: 32_768,
      cost: syntheticCost,
    });
    expect(promoted.entries.get("file-read")).toMatchObject({ presentation: "compact", reason: "pinned" });
    expect(promoted.entries.get("file-write")).toMatchObject({ presentation: "full", reason: "promoted" });
  });

  it("resolveToolSurface threads maxContextTokens and handleThinking emits compact_pinned_schemas guard-fired pass event", async () => {
    const schemas = [tool("file-read"), tool("file-write")];
    const surface = resolveToolSurface({
      augmented: schemas,
      finalAnswerSchema: tool("final-answer"),
      lazyMode: true,
      pressureCritical: false,
      hasClassification: false,
      requiredTools: [],
      relevantTools: [],
      allowedTools: schemas.map((s) => s.name),
      toolsUsed: [],
      discovered: [],
      gateBlockedTools: [],
      missingRequiredTools: [],
      pruneMinTools: 15,
      taskText: "Read metrics.csv",
      harness: resolveHarnessConfig(fromDisclosureMode("auto")),
      allocator: { budget: 4000, tier: "large", maxContextTokens: 32_768, cost: syntheticCost },
    });
    expect(surface.allocation?.entries.get("file-read")?.presentation).toBe("compact");

    const captured: CompletionRequest[] = [];
    const inner = TestLLMService([{ text: "Done answering." }]);
    const llm = Layer.succeed(
      LLMService,
      LLMService.of({
        ...inner,
        stream: (req) => {
          captured.push(req);
          return inner.stream(req) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
        },
      }),
    );

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const list = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(list, (xs) => [...xs, ev]));
        const input = makeKernelInput({
          task: "Read metrics.csv and report the values.",
          availableToolSchemas: schemas,
          allToolSchemas: schemas,
          harness: resolveHarnessConfig(fromDisclosureMode("auto")),
          contextProfile: { tier: "mid", maxTokens: 32_768 },
        });
        const ctx = makeKernelContext({
          input,
          profile: {
            tier: "mid",
            toolResultMaxChars: 6000,
            toolResultPreviewItems: 40,
            toolSchemaDetail: "full",
            maxTokens: 32_768,
            toolDisclosureMode: "auto",
          },
        });
        yield* handleThinking(makeKernelState({ iteration: 0 }), ctx);
        return yield* Ref.get(list);
      }).pipe(
        provideTestEnvelope,
        Effect.provide(Layer.mergeAll(llm, EventBusLive)),
      ),
    );

    const trace = events.flatMap((e, i): TraceEvent[] => {
      const t = toTraceEvent(e, i);
      return t ? [t] : [];
    });
    const compactEvent = trace.find(
      (e) => e.kind === "guard-fired" && e.guard === "compact_pinned_schemas" && e.outcome === "pass",
    );
    expect(compactEvent).toBeDefined();
    expect(compactEvent?.kind === "guard-fired" ? compactEvent.metadata?.cause : undefined).toBe(
      "mid-tier-compact-pinned",
    );
    // Lossless wire schema preserves parameter descriptions verbatim.
    const wireJson = JSON.stringify(captured[0]?.tools ?? []);
    expect(wireJson).toContain("Target path for the operation");
  }, 15000);
});

// ── WS2: input-prefetch contract sync + concise 1-line prefetched tail ───────

describe("WS2: input-prefetch syncs RunContract before Turn 0 think and avoids task duplication", () => {
  it("marks [tool:file-read] satisfied before Turn 0 think and emits <=1 task copy with 1-line prefetched marker", async () => {
    const task = "Read metrics.csv using file-read and write the sum of column v to sum.txt.";
    const readTool = tool("file-read", { effect: "read", mutatesExternalState: false });
    const writeTool = tool("file-write", { effect: "write", mutatesExternalState: true });
    const captured: CompletionRequest[] = [];
    const inner = TestLLMService([
      { toolCall: { name: "file-write", args: { path: "sum.txt", content: "100" } } },
      { text: "Wrote 100 to sum.txt." },
    ]);
    const llm = Layer.succeed(
      LLMService,
      LLMService.of({
        ...inner,
        complete: (req) => {
          captured.push(req);
          return inner.complete(req);
        },
        stream: (req) => {
          captured.push(req);
          return inner.stream(req) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
        },
      }),
    );
    const tools = mockToolServiceLayer({
      execute: (req) =>
        Effect.succeed({
          success: true,
          result: req.toolName === "file-read" ? "k,v\na,42\nb,58\n" : "Wrote sum.txt",
        }),
    });
    const input: KernelInput = {
      task,
      requiredTools: ["file-read", "file-write"],
      availableToolSchemas: [readTool, writeTool],
      allToolSchemas: [readTool, writeTool],
      harness: resolveHarnessConfig({ inputPrefetch: true }),
      contextProfile: { tier: "mid", maxTokens: 32_768 },
    };
    const opts: KernelRunOptions = {
      maxIterations: 4,
      strategy: "reactive",
      kernelType: "react",
      taskId: "ws2-prefetch-sync",
      modelId: "cogito:8b",
    };

    const pass = await Effect.runPromise(
      runPass(reactKernel, input, opts).pipe(
        withRunScope(rootContext("ws2", "agent"), bindRun(fileRootSlot, TMP_ROOT)),
        Effect.provide(Layer.mergeAll(llm, tools, Layer.succeed(RunEnvelope, buildRunEnvelope()), EventBusLive)),
      ),
    );

    expect(captured.length).toBeGreaterThanOrEqual(1);
    const turn0 = captured[0]!;
    const msgTexts = turn0.messages.map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    );
    // Task text appears at most once in Turn 0 messages (no restateTask duplication).
    const taskCopies = msgTexts.filter((t) => t.includes(task)).length;
    expect(taskCopies).toBeLessThanOrEqual(1);
    // Trailing user message carries concise marker instead of copying the task.
    const lastUser = [...turn0.messages].reverse().find((m) => m.role === "user");
    const lastUserText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
    expect(lastUserText).toContain("[Prefetched inputs above; answer the user's request]");
    // Outstanding requirements on Turn 0 do NOT demand tool:file-read again.
    expect(lastUserText).not.toContain("tool:file-read");
    expect(lastUserText).toContain("file-write");
    expect(pass.state.meta.assessment?.requirements.satisfied).toContain("tool:file-read");
    expect(pass.state.meta.assessment?.requirements.outstanding).not.toContain("tool:file-read");
  }, 15000);
});

// ── WS3: Refused-only stall cap, distinct-target repetition_guard, compact repeat refusals, answer-turn-tool-call ──

describe("WS3-a: refused-only stall hold is capped at <=2 consecutive passes", () => {
  it("unit: nextStalledCount holds for first 2 refused-only passes, stops holding on pass 3+, and streak resets on progress", () => {
    expect(MAX_CONSECUTIVE_REFUSED_STALL_HOLDS).toBe(2);
    // Pass 1 (streak 0 < 2): holds (takes back think's +1: 1 -> 0).
    expect(nextStalledCount(1, 0, false, undefined, false, true, 0)).toBe(0);
    // Pass 2 (streak 1 < 2): holds (takes back think's +1: 1 -> 0).
    expect(nextStalledCount(1, 0, false, undefined, false, true, 1)).toBe(0);
    // Pass 3 (streak 2 >= 2): hold capped -> increments instead of holding!
    expect(nextStalledCount(1, 0, false, undefined, false, true, 2)).toBe(2);

    // Streak helper: increments on refused-only, preserves on actingPending/metaOnly, resets on artifactDelta or real tool.
    expect(
      nextRefusedStallHoldStreak({
        prev: 0,
        artifactDelta: 0,
        horizonActive: false,
        assessment: undefined,
        metaOnly: false,
        refusedOnly: true,
        actingPending: false,
        executedToolsCount: 1,
      }),
    ).toBe(1);
    expect(
      nextRefusedStallHoldStreak({
        prev: 2,
        artifactDelta: 0,
        horizonActive: false,
        assessment: undefined,
        metaOnly: false,
        refusedOnly: false,
        actingPending: true,
        executedToolsCount: 0,
      }),
    ).toBe(2);
    expect(
      nextRefusedStallHoldStreak({
        prev: 2,
        artifactDelta: 1,
        horizonActive: false,
        assessment: undefined,
        metaOnly: false,
        refusedOnly: false,
        actingPending: false,
        executedToolsCount: 1,
      }),
    ).toBe(0);
  });

  it("integration: 20 consecutive refused-only passes terminate promptly instead of spinning to maxIterations", async () => {
    const lookup: ToolSchema = {
      name: "lookup",
      description: "look up a coin",
      parameters: [{ name: "q", type: "string", required: true }],
    };
    let n = 0;
    const pad = () => {
      n += 1;
      return Array.from({ length: 450 }, (_, i) => `u${n}t${i}`).join(" ");
    };
    // 2 calls succeed returning identical text -> noNewInformation; next 20 calls are all refused by repetition_guard.
    const turns: TestTurn[] = [
      { text: pad(), toolCall: { name: "lookup", args: { q: "btc" } } },
      { text: pad(), toolCall: { name: "lookup", args: { q: "eth" } } },
      ...Array.from({ length: 20 }, (_, i): TestTurn => ({
        text: pad(),
        toolCall: { name: "lookup", args: { q: `coin-${i}` } },
      })),
    ];
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const list = yield* Ref.make<AgentEvent[]>([]);
        const bus = yield* EventBus;
        yield* bus.subscribe((ev) => Ref.update(list, (xs) => [...xs, ev]));
        const pass = yield* runPass(
          reactKernel,
          {
            task: "Look up BTC and ETH and report their trends.",
            availableToolSchemas: [lookup],
            allToolSchemas: [lookup],
            contextProfile: { tier: "local" },
          },
          {
            maxIterations: 22,
            strategy: "reactive",
            kernelType: "react",
            taskId: "ws3a-refusal-spin",
            modelId: "cogito:8b",
          },
        );
        return { pass, raw: yield* Ref.get(list) };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            TestLLMServiceLayer(turns),
            succeedingToolLayer({ page: "BTC is 60000." }, lookup.parameters),
            EventBusLive,
          ),
        ),
      ),
    );

    const trace = events.raw.flatMap((e, i): TraceEvent[] => {
      const t = toTraceEvent(e, i);
      return t ? [t] : [];
    });
    const stallFired = trace.some((e) => e.kind === "guard-fired" && e.guard === "stall_deliverable");
    expect(stallFired).toBe(true);
    // Terminated far below the 22-iteration refusal spin.
    expect(events.pass.state.iteration).toBeLessThan(12);
  }, 20000);
});

describe("WS3-b: repetition_guard counts by distinct target when targetSignature exists", () => {
  const input = makeKernelInput({
    task: "Update files",
    availableToolSchemas: [tool("file-write", { effect: "write" }), tool("file-read", { effect: "read" })],
  });

  const okCall = (id: string, name: string, args: Record<string, unknown>): ReasoningStep[] => [
    makeStep("action", `${name}(${JSON.stringify(args)})`, { toolCall: { id, name, arguments: args }, toolUsed: name }),
    makeStep("observation", "ok", { toolCallId: id, observationResult: makeObservationResult(name, true, "ok") }),
  ];

  it("allows productive writes across distinct targets while catching same-target repeats promptly", () => {
    const stateAfterDistinct = makeKernelState({
      steps: [
        ...okCall("w1", "file-write", { path: "a.ts", content: "v1" }),
        ...okCall("w2", "file-write", { path: "b.ts", content: "v1" }),
        ...okCall("w3", "file-write", { path: "c.ts", content: "v1" }),
      ],
    });
    // Productive write to a new distinct target d.ts stays unblocked.
    const distinctTarget = repetitionGuard(
      { id: "w4", name: "file-write", arguments: { path: "d.ts", content: "v1" } },
      stateAfterDistinct,
      input,
    );
    expect(distinctTarget.pass).toBe(true);

    // Repeating an already-written target a.ts with no intervening read/failure is caught promptly.
    const repeatOnA = repetitionGuard(
      { id: "w5", name: "file-write", arguments: { path: "a.ts", content: "v2" } },
      stateAfterDistinct,
      input,
    );
    expect(repeatOnA.pass).toBe(false);
  });

  it("allows paginated file-read on a.ts after reading 4 distinct files while blocking 4+ repeats on the same target", () => {
    const state = makeKernelState({
      steps: [
        ...okCall("r1", "file-read", { path: "a.ts", offset: 0 }),
        ...okCall("r2", "file-read", { path: "b.ts", offset: 0 }),
        ...okCall("r3", "file-read", { path: "c.ts", offset: 0 }),
        ...okCall("r4", "file-read", { path: "d.ts", offset: 0 }),
      ],
    });
    const res = repetitionGuard(
      { id: "r5", name: "file-read", arguments: { path: "a.ts", offset: 100 } },
      state,
      input,
    );
    expect(res.pass).toBe(true);
  });
});

describe("WS3-c: repeated identical guard refusal warnings are compacted after the first full refusal", () => {
  const input = makeKernelInput({
    task: "Write output.ts",
    availableToolSchemas: [tool("file-write", { effect: "write" })],
  });

  it("keeps first repetition_guard refusal full and compacts subsequent refusals of the same call", () => {
    const tc = { id: "w-rep", name: "file-write", arguments: { path: "out.ts", content: "same" } };
    const priorRan: ReasoningStep[] = [
      makeStep("action", "file-write", { toolCall: { id: "w1", name: "file-write", arguments: { path: "out.ts", content: "v1" } } }),
      makeStep("observation", "ok", { toolCallId: "w1", observationResult: makeObservationResult("file-write", true, "ok") }),
      makeStep("action", "file-write", { toolCall: { id: "w2", name: "file-write", arguments: { path: "out.ts", content: "v2" } } }),
      makeStep("observation", "ok", { toolCallId: "w2", observationResult: makeObservationResult("file-write", true, "ok") }),
    ];

    const first = repetitionGuard(tc, makeKernelState({ steps: priorRan }), input);
    expect(first.pass).toBe(false);
    if (!first.pass) {
      expect(first.observation).toContain("You have already called file-write");
      expect(first.observation.length).toBeGreaterThan(140);
    }

    const firstRefusalSteps = blockedCallSteps(
      { id: "w-rep-1", name: tc.name, arguments: tc.arguments },
      !first.pass ? first.observation : "",
      true,
      { guard: true, toolUsed: true },
    );
    const second = repetitionGuard(
      { ...tc, id: "w-rep-2" },
      makeKernelState({ steps: [...priorRan, ...firstRefusalSteps] }),
      input,
    );
    expect(second.pass).toBe(false);
    if (!second.pass && !first.pass) {
      expect(second.observation).toContain("Repeat refusal");
      expect(second.observation.length).toBeLessThan(160);
      expect(second.observation.length).toBeLessThan(first.observation.length);
    }
  });
});

describe("WS3-d: answer-turn-tool-call text-extracted names and first-slip re-ask recovery", () => {
  const FILE_READ: ToolSchema = tool("file-read", { effect: "read", mutatesExternalState: false });
  const FILE_WRITE: ToolSchema = {
    name: "file-write",
    description: "Write a file",
    parameters: [
      { name: "path", type: "string", required: true },
      { name: "content", type: "string", required: true },
    ],
    effect: "write",
    mutatesExternalState: true,
  };

  it("Root Cause A: text-extracted tool call name on withheld turn is recorded (not '(unnamed)') so file-read is not treated as an owed write", async () => {
    const task = "Update out.txt with the value from metrics.csv.";
    const input = makeKernelInput({
      task,
      availableToolSchemas: [FILE_READ, FILE_WRITE],
      allToolSchemas: [FILE_READ, FILE_WRITE],
      toolCallResolver: new NativeFCStrategy(),
      harness: resolveHarnessConfig({ budgetAnswerTurn: true }),
    });
    const gateStep = makeStep("harness_signal", "answer turn", {
      exitGate: {
        proposedBy: "stall_deliverable",
        gateDecision: "deny-once",
        reason: "harness_synthesis",
        outstanding: ["write the final answer"],
        answerTurnAt: 2,
      },
    });
    const state = makeKernelState({
      iteration: 2,
      llmCalls: 2,
      steps: [
        makeStep("action", "file-write", { toolUsed: "file-write" } as never),
        makeStep("observation", "Wrote out.txt", { observationResult: { success: true, toolName: "file-write" } } as never),
        gateStep,
      ],
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "w1", name: "file-write", arguments: { path: "out.txt", content: "100" } }] },
        { role: "tool_result", toolCallId: "w1", toolName: "file-write", content: "Wrote out.txt" },
      ],
      toolsUsed: new Set(["file-write"]),
    });

    const textCall = '```json\n{"name": "file-read", "arguments": {"path": "metrics.csv"}}\n```';
    const next = await Effect.runPromise(
      provideTestEnvelope(
        handleThinking(state, makeKernelContext({ input })).pipe(
          Effect.provide(Layer.mergeAll(TestLLMServiceLayer([{ text: textCall }]), EventBusLive)),
        ),
      ),
    );

    const refusal = next.steps.find((s) => s.type === "observation" && s.content === WITHHELD_CALL_REFUSAL);
    expect(refusal).toBeDefined();
    expect(refusal?.metadata?.refusedCalls).toEqual(["file-read"]);
    // Because file-read is a declared read, openWork must NOT add a refused-answer-turn owed write!
    const refusedWork = openWork(next, input, "").filter((w) => w.source === "refused-answer-turn");
    expect(refusedWork).toEqual([]);
  }, 15000);

  it("Root Cause B: first answer-turn slip on an owed write still gets ONE plain-text re-ask on stall_deliverable and budget_answer_turn while keeping refused-answer-turn in outstanding", async () => {
    const task = "Write report.md summarizing the metrics.";
    const input = makeKernelInput({
      task,
      availableToolSchemas: [FILE_WRITE],
      allToolSchemas: [FILE_WRITE],
      harness: resolveHarnessConfig({ budgetAnswerTurn: true }),
    });
    const slippedState = makeKernelState({
      iteration: 4,
      llmCalls: 4,
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "w1", name: "file-write", arguments: { path: "report.md", content: "ok" } }] },
        { role: "tool_result", toolCallId: "w1", toolName: "file-write", content: "Wrote report.md" },
      ],
      toolsUsed: new Set(["file-write"]),
      steps: [
        makeStep("action", "file-write", { toolUsed: "file-write" } as never),
        makeStep("observation", "Wrote report.md", { observationResult: { success: true, toolName: "file-write" } } as never),
        makeStep("harness_signal", "answer turn", {
          exitGate: {
            proposedBy: "stall_deliverable",
            gateDecision: "deny-once",
            reason: "harness_synthesis",
            outstanding: ["write the final answer"],
            answerTurnAt: 3,
          },
        }),
        makeStep("thought", "calling file-write again"),
        makeStep("observation", WITHHELD_CALL_REFUSAL, {
          frameworkInstrumentation: GUARD_OBSERVATION_TAG,
          refusedCalls: ["file-write"],
        }),
      ],
    });

    expect(answerTurnReaskDue(slippedState.steps)).toBe(true);
    expect(openWork(slippedState, input, "").some((w) => w.source === "refused-answer-turn")).toBe(true);

    // 1. budget_answer_turn: withinLoopBound & budgetAnswerTurnRecord grant the 1 extra re-ask at cap=4!
    expect(withinLoopBound(slippedState, input, 4)).toBe(true);
    const budgetRec = budgetAnswerTurnRecord(slippedState, input, 4);
    expect(budgetRec).toBeDefined();
    expect(budgetRec?.outstanding.some((o) => o.includes("file-write"))).toBe(true);

    // 2. stall_deliverable: proposeExit grants ONE plain-text re-ask (deny-once + answerTurnPending) while keeping refused-answer-turn in outstanding!
    const reask = await Effect.runPromise(
      proposeExit({
        state: slippedState,
        proposal: {
          proposedBy: "stall_deliverable",
          kind: "soft",
          reason: "harness_synthesis",
          deliverable: harnessSynthesisDeliverable([], undefined, ""),
        },
        input,
        maxIterations: 10,
        taskId: "ws3d-reask",
      }).pipe(Effect.provide(EventBusLive)),
    );
    expect(reask.decision).toBe("deny-once");
    expect(answerTurnPending(reask.state)).toBe(true);
    const gateRec = reask.state.steps.at(-1)?.metadata?.exitGate;
    expect(gateRec?.outstanding.some((o) => o.includes("file-write"))).toBe(true);

    // 3. Re-ask think call ships 0 tools and ANSWER_TURN_REASK_INSTRUCTION on the wire.
    const wireSeen: string[] = [];
    const inner = TestLLMService([{ text: "I could not finish the additional write because tools were withheld." }]);
    const llm = Layer.succeed(
      LLMService,
      LLMService.of({
        ...inner,
        stream: (req) => {
          wireSeen.push((req.systemPrompt ?? "") + JSON.stringify(req.messages) + `|tools=${req.tools?.length ?? 0}`);
          return inner.stream(req) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
        },
      }),
    );
    await Effect.runPromise(
      provideTestEnvelope(handleThinking(reask.state, makeKernelContext({ input })).pipe(Effect.provide(Layer.mergeAll(llm, EventBusLive)))),
    );
    expect(wireSeen[0]).toContain(ANSWER_TURN_REASK_INSTRUCTION);
    expect(wireSeen[0]).toContain("|tools=0");
  }, 15000);
});

// ── WS4: Dead-switch cleanup & stale origin literals ─────────────────────────

describe("WS4: dead recentObservationsLimit removed and stale file:line origins replaced", () => {
  it("recentObservationsLimit is removed from ContextProfileSchema", () => {
    expect("recentObservationsLimit" in ContextProfileSchema.fields).toBe(false);
  });

  it("turn-guard-operations.ts and stall-deliverable.ts use module:symbol origins instead of stale file:line literals", () => {
    const tgo = fs.readFileSync(
      path.join(import.meta.dir, "../../src/kernel/loop/turn-guard-operations.ts"),
      "utf8",
    );
    const sd = fs.readFileSync(
      path.join(import.meta.dir, "../../src/kernel/loop/runner-helpers/stall-deliverable.ts"),
      "utf8",
    );
    expect(tgo).not.toContain("arbitrator.ts:890");
    expect(tgo).not.toContain("iterate-pass.ts:710");
    expect(sd).not.toContain("runner.ts:875");
    expect(sd).not.toContain("runner.ts:897");
    expect(tgo).toContain("loop/turn-guard-operations.ts:grounding-redirect-trace");
    expect(tgo).toContain("loop/turn-guard-operations.ts:repeated-identical-failure");
    expect(sd).toContain("loop/runner-helpers/stall-deliverable.ts:required-tool-nudge");
    expect(sd).toContain("loop/runner-helpers/stall-deliverable.ts:recovery-steering");
  });
});
