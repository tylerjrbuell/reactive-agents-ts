// Run: bun test packages/reasoning/tests/kernel/act/tool-call-replaced.test.ts --timeout 15000
/**
 * ToolCallCompleted.replaced: a call the harness answered itself instead of
 * running the tool says so, with a typed reason, on success (a duplicate
 * replay) and on failure (a refusal). P7 (2026-12-10) found 3 of 5 wrong
 * `rax-diagnose cause` labels came from replaced calls a trace reader could
 * only guess at from the notice text.
 *
 * Each guard outcome below comes from the REAL guard, so a renamed guard
 * breaks the reason mapping loudly instead of silently dropping the marker.
 * RED-ON-CUT: make `replacedReasonOf` (act/guard-refusal.ts) return undefined,
 * or drop the `replaced` spread in `toolCallCompletedEvent`.
 */
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { NativeFCDriver, type ToolCallSpec } from "@reactive-agents/tools";
import type { KernelStateLike } from "@reactive-agents/core";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { executeToolAndObserve } from "../../../src/kernel/capabilities/act/tool-observe.js";
import {
  availableToolGuard,
  blockedGuard,
  duplicateGuard,
  repetitionGuard,
  sideEffectGuard,
  type GuardOutcome,
} from "../../../src/kernel/capabilities/act/guard.js";
import { withRoundReadFirst } from "../../../src/kernel/capabilities/act/batch-read-first.js";
import { refuseGuardedCall, type GuardRefusal } from "../../../src/kernel/capabilities/act/guard-refusal.js";
import { buildKernelHooks } from "../../../src/kernel/state/kernel-hooks.js";
import { makeStep } from "../../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../../src/kernel/utils/observation-helpers.js";
import {
  initialKernelState,
  type KernelContext,
  type KernelInput,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { makeKernelInput } from "../../../src/testing/kernel-fixtures.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { ReasoningStep } from "../../../src/types/index.js";
import type { StepId } from "../../../src/types/step.js";

interface Published {
  readonly _tag: string;
  readonly success?: boolean;
  readonly notExecuted?: boolean;
  readonly failureKind?: string;
  readonly replaced?: string;
}

function recordingBus(sink: Published[]) {
  return {
    _tag: "Some" as const,
    value: { publish: (event: unknown) => Effect.sync(() => { sink.push(event as Published); }) },
  };
}

const SEARCH = { name: "web-search", description: "search", parameters: [{ name: "query", type: "string", description: "q", required: true }] };
const PAGE_UPDATE = { name: "page-update", description: "update a page", effect: "write" as const, parameters: [{ name: "id", type: "string", description: "page", required: true }] };

const stateWith = (steps: readonly ReasoningStep[]): KernelState => ({
  ...initialKernelState({ maxIterations: 8, strategy: "reactive", kernelType: "react", taskId: "replaced-task" }),
  steps: [...steps],
});

/** An action + observation pair for `tc` that ran, succeeding or failing with `result`. */
function ran(tc: ToolCallSpec, result: string, success = true): ReasoningStep[] {
  return [
    makeStep("action", `${tc.name}(${JSON.stringify(tc.arguments)})`, { toolCall: tc, toolUsed: tc.name }),
    makeStep("observation", result, { toolCallId: tc.id, observationResult: makeObservationResult(tc.name, success, result) }),
  ];
}

const refusalOf = (outcome: GuardOutcome): GuardRefusal => {
  expect(outcome.pass).toBe(false);
  return outcome.pass ? { observation: "the guard passed the call" } : outcome;
};

/** The ToolCallCompleted refuseGuardedCall publishes for `call` refused with `refusal`. */
async function completedFor(state: KernelState, call: ToolCallSpec, refusal: GuardRefusal): Promise<Published> {
  const published: Published[] = [];
  await Effect.runPromise(refuseGuardedCall(state, state.steps, call, refusal, buildKernelHooks(recordingBus(published) as never)));
  const completed = published.filter((e) => e._tag === "ToolCallCompleted");
  expect(completed).toHaveLength(1);
  return completed[0]!;
}

describe("ToolCallCompleted.replaced at refuseGuardedCall", () => {
  it("duplicate replay: ok:true, replaced duplicate-replay", async () => {
    const prior: ToolCallSpec = { id: "c1", name: "web-search", arguments: { query: "effect ts" } };
    const repeat: ToolCallSpec = { id: "c2", name: "web-search", arguments: { query: "effect ts" } };
    const state = stateWith(ran(prior, "results: 3 hits"));
    const input = makeKernelInput({ task: "search", availableToolSchemas: [SEARCH] });
    const event = await completedFor(state, repeat, refusalOf(duplicateGuard(repeat, state, input)));
    expect(event.success).toBe(true);
    expect(event.replaced).toBe("duplicate-replay");
    expect("notExecuted" in event).toBe(false);
  });

  it("side-effect guard: ok:false, replaced duplicate-refusal", async () => {
    const prior: ToolCallSpec = { id: "u1", name: "page-update", arguments: { id: "p1" } };
    const repeat: ToolCallSpec = { id: "u2", name: "page-update", arguments: { id: "p1" } };
    const state = stateWith(ran(prior, "updated"));
    const input = makeKernelInput({ task: "update the page", availableToolSchemas: [PAGE_UPDATE] });
    const event = await completedFor(state, repeat, refusalOf(sideEffectGuard(repeat, state, input)));
    expect(event.success).toBe(false);
    expect(event.notExecuted).toBe(true);
    expect(event.replaced).toBe("duplicate-refusal");
  });

  it("repetition guard (identical failed resend): replaced repetition-guard", async () => {
    const tc = (id: string): ToolCallSpec => ({ id, name: "web-search", arguments: { query: "bad" } });
    const state = stateWith([...ran(tc("f1"), "error: bad query", false), ...ran(tc("f2"), "error: bad query", false)]);
    const input = makeKernelInput({ task: "search", availableToolSchemas: [SEARCH] });
    const event = await completedFor(state, tc("f3"), refusalOf(repetitionGuard(tc("f3"), state, input)));
    expect(event.success).toBe(false);
    expect(event.replaced).toBe("repetition-guard");
  });

  it("batch read-first: replaced write-before-read", async () => {
    const task = "Six files in your working directory, notes-1.txt through notes-6.txt, each contain one integer. For each notes-N.txt, write out-N.txt containing exactly double that integer (digits only). Finish all six.";
    const input: KernelInput = makeKernelInput({ task, requiredTools: [], requiredToolQuantities: {} });
    const readCall: ToolCallSpec = { id: "r", name: "file-read", arguments: { path: "notes-2.txt" } };
    const writeCall: ToolCallSpec = { id: "w", name: "file-write", arguments: { path: "out-2.txt", content: "?" } };
    const state = stateWith([]);
    const check = withRoundReadFirst(() => ({ pass: true }), [readCall, writeCall], state);
    const event = await completedFor(state, writeCall, refusalOf(check(writeCall, state, input)));
    expect(event.success).toBe(false);
    expect(event.replaced).toBe("write-before-read");
  });

  it("blocked tool: replaced tool-policy", async () => {
    const tc: ToolCallSpec = { id: "b1", name: "web-search", arguments: { query: "x" } };
    const input = makeKernelInput({ task: "search", availableToolSchemas: [SEARCH], blockedTools: ["web-search"] });
    const event = await completedFor(stateWith([]), tc, refusalOf(blockedGuard(tc, stateWith([]), input)));
    expect(event.replaced).toBe("tool-policy");
  });

  it("unknown tool and a custom guard: no replaced field", async () => {
    const tc: ToolCallSpec = { id: "x1", name: "no-such-tool", arguments: {} };
    const input = makeKernelInput({ task: "search", availableToolSchemas: [SEARCH] });
    const missing = await completedFor(stateWith([]), tc, refusalOf(availableToolGuard(tc, stateWith([]), input)));
    expect("replaced" in missing).toBe(false);
    const custom = await completedFor(stateWith([]), tc, { observation: "custom says no" });
    expect("replaced" in custom).toBe(false);
  });
});

// ── through the real act path ─────────────────────────────────────────────────

function toolService(reply: { result: unknown; success?: boolean; failureKind?: "not-executed" | "failed" | "timed-out" }): Option.Option<ToolServiceInstance> {
  return Option.some({
    execute: () => Effect.succeed(reply),
    getTool: () => Effect.fail(new Error("no schema")),
    listTools: () => Effect.succeed([]),
  });
}

async function actCompleted(service: Option.Option<ToolServiceInstance>, input: Partial<KernelContext["input"]> = {}): Promise<Published[]> {
  const published: Published[] = [];
  const state: KernelState = {
    ...initialKernelState({ maxIterations: 3, strategy: "reactive", kernelType: "react", taskId: "replaced-act" }),
    status: "acting",
    steps: [{ id: "t-1" as StepId, type: "thought", content: "search", timestamp: new Date() }],
    meta: { pendingNativeToolCalls: [{ id: "call-1", name: "web-search", arguments: { query: "effect ts" } }], lastThought: "search", lastThinking: null },
  };
  const context: KernelContext = {
    input: { task: "search", availableToolSchemas: [SEARCH], ...input } as KernelContext["input"],
    profile: CONTEXT_PROFILES["mid"],
    compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService: service,
    hooks: buildKernelHooks(recordingBus(published) as never),
    toolCallingDriver: new NativeFCDriver(),
  };
  await Effect.runPromise(handleActing(state, context).pipe(Effect.provide(TestLLMServiceLayer())));
  return published.filter((e) => e._tag === "ToolCallCompleted");
}

describe("ToolCallCompleted.replaced on the act path", () => {
  it("a call the tool policy refuses carries replaced tool-policy", async () => {
    const completed = await actCompleted(toolService({ success: true, result: { ok: true } }), { allowedTools: ["file-read"] });
    expect(completed).toHaveLength(1);
    expect(completed[0]!.success).toBe(false);
    expect(completed[0]!.replaced).toBe("tool-policy");
  });

  it("plan-execute primitive: a call the tool policy refuses publishes Started + Completed with replaced tool-policy", async () => {
    const published: Published[] = [];
    const syntheticState: KernelStateLike = {
      taskId: "pe-task", strategy: "plan-execute", kernelType: "react", steps: [],
      toolsUsed: new Set<string>(), iteration: 0, tokens: 0, status: "acting", output: null, error: null, meta: {},
    };
    await Effect.runPromise(
      executeToolAndObserve(
        toolService({ success: true, result: "should not run" }),
        { toolName: "web-search", args: { query: "effect ts" } },
        { iteration: 1, phase: "act", strategy: "plan-execute", state: syntheticState, callId: "pe-policy" },
        { extractFactsLLM: false, emitToolCallEvents: true, eventBus: recordingBus(published) as never, taskId: "pe-task", forbiddenTools: ["web-search"] },
      ),
    );
    expect(published.filter((e) => e._tag === "ToolCallStarted")).toHaveLength(1);
    const completed = published.filter((e) => e._tag === "ToolCallCompleted");
    expect(completed).toHaveLength(1);
    expect(completed[0]!.success).toBe(false);
    expect(completed[0]!.notExecuted).toBe(true);
    expect(completed[0]!.replaced).toBe("tool-policy");
  });

  it("a call that ran and failed carries no replaced field", async () => {
    const completed = await actCompleted(
      toolService({ success: false, failureKind: "failed", result: { success: false, failureKind: "failed", error: "boom" } }),
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]!.success).toBe(false);
    expect("replaced" in completed[0]!).toBe(false);
  });

  it("a call that ran and succeeded carries no replaced field", async () => {
    const completed = await actCompleted(toolService({ success: true, result: { ok: true } }));
    expect(completed).toHaveLength(1);
    expect("replaced" in completed[0]!).toBe(false);
  });
});
