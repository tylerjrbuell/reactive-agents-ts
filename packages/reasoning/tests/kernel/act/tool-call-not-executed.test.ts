/**
 * ToolCallCompleted says when a call never ran (`notExecuted`) and why a call
 * failed (`failureKind`), so a trace can tell a refused call from one that ran
 * and failed. Both fields stay absent on a successful call. Pinned at both
 * emitters:
 *   - kernel path: act.ts / guard-refusal.ts -> hooks.onObservation -> kernel-hooks.ts
 *   - canonical primitive (plan-execute): tool-observe.ts with emitToolCallEvents
 */
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { NativeFCDriver } from "@reactive-agents/tools";
import type { KernelStateLike } from "@reactive-agents/core";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { executeToolAndObserve } from "../../../src/kernel/capabilities/act/tool-observe.js";
import { refuseGuardedCall } from "../../../src/kernel/capabilities/act/guard-refusal.js";
import { buildKernelHooks } from "../../../src/kernel/state/kernel-hooks.js";
import {
  initialKernelState,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { StepId } from "../../../src/types/step.js";

interface Published {
  readonly _tag: string;
  readonly toolName?: string;
  readonly success?: boolean;
  readonly notExecuted?: boolean;
  readonly failureKind?: string;
}

/** Minimal EventBus double (an `Option`-shaped duck-type) recording what is published. */
function recordingBus(sink: Published[]) {
  return {
    _tag: "Some" as const,
    value: {
      publish: (event: unknown) => Effect.sync(() => { sink.push(event as Published); }),
    },
  };
}

type ExecResult = { result: unknown; success?: boolean; failureKind?: "not-executed" | "failed" | "timed-out" };

function toolService(reply: ExecResult): Option.Option<ToolServiceInstance> {
  return Option.some({
    execute: () => Effect.succeed(reply),
    getTool: () => Effect.fail(new Error("no schema")),
    listTools: () => Effect.succeed([]),
  });
}

const SEARCH_SCHEMA = {
  name: "web-search",
  description: "search",
  parameters: [{ name: "query", type: "string", description: "q", required: true }],
};

function actingState(): KernelState {
  return {
    ...initialKernelState({ maxIterations: 3, strategy: "reactive", kernelType: "react", taskId: "ne-task" }),
    status: "acting",
    steps: [{ id: "t-1" as StepId, type: "thought", content: "search", timestamp: new Date() }],
    meta: {
      pendingNativeToolCalls: [{ id: "call-1", name: "web-search", arguments: { query: "effect ts" } }],
      lastThought: "search",
      lastThinking: null,
    },
  };
}

/** Runs one act round for a `web-search` call and returns the ToolCallCompleted events. */
async function actCompleted(
  service: Option.Option<ToolServiceInstance>,
  input: Partial<KernelContext["input"]> = {},
): Promise<Published[]> {
  const published: Published[] = [];
  const context: KernelContext = {
    input: { task: "search", availableToolSchemas: [SEARCH_SCHEMA], ...input } as KernelContext["input"],
    profile: CONTEXT_PROFILES["mid"],
    compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService: service,
    hooks: buildKernelHooks(recordingBus(published) as never),
    toolCallingDriver: new NativeFCDriver(),
  };
  await Effect.runPromise(handleActing(actingState(), context).pipe(Effect.provide(TestLLMServiceLayer())));
  return published.filter((e) => e._tag === "ToolCallCompleted");
}

describe("ToolCallCompleted notExecuted / failureKind", () => {
  it("kernel: a successful call carries neither field", async () => {
    const completed = await actCompleted(toolService({ success: true, result: { ok: true } }));
    expect(completed).toHaveLength(1);
    expect(completed[0]!.success).toBe(true);
    expect("notExecuted" in completed[0]!).toBe(false);
    expect("failureKind" in completed[0]!).toBe(false);
  });

  it("kernel: a call refused by tool policy is not executed", async () => {
    const completed = await actCompleted(toolService({ success: true, result: { ok: true } }), {
      allowedTools: ["file-read"],
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]!.success).toBe(false);
    expect(completed[0]!.notExecuted).toBe(true);
    expect(completed[0]!.failureKind).toBe("not-executed");
  });

  it("kernel: a call with no tool service is not executed", async () => {
    const completed = await actCompleted(Option.none());
    expect(completed).toHaveLength(1);
    expect(completed[0]!.notExecuted).toBe(true);
    expect(completed[0]!.failureKind).toBe("not-executed");
  });

  it("kernel: a call that ran and timed out carries the tool's failureKind, not notExecuted", async () => {
    const completed = await actCompleted(
      toolService({ success: false, failureKind: "timed-out", result: { success: false, failureKind: "timed-out", error: "killed" } }),
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]!.success).toBe(false);
    expect(completed[0]!.failureKind).toBe("timed-out");
    expect("notExecuted" in completed[0]!).toBe(false);
  });

  it("kernel: a call a guard refused is not executed; a cached replay is not marked", async () => {
    const run = async (replay: boolean): Promise<Published[]> => {
      const published: Published[] = [];
      const state = actingState();
      await Effect.runPromise(
        refuseGuardedCall(
          state,
          state.steps,
          { id: "call-g", name: "web-search", arguments: { query: "effect ts" } },
          { observation: "blocked by guard", guard: "repetitionGuard", ...(replay ? { replay: true as const } : {}) },
          buildKernelHooks(recordingBus(published) as never),
        ),
      );
      return published.filter((e) => e._tag === "ToolCallCompleted");
    };
    const refused = await run(false);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.notExecuted).toBe(true);
    expect(refused[0]!.failureKind).toBe("not-executed");
    const replayed = await run(true);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.success).toBe(true);
    expect("notExecuted" in replayed[0]!).toBe(false);
    expect("failureKind" in replayed[0]!).toBe(false);
  });

  it("canonical primitive: a payload saying nothing ran is not executed", async () => {
    const published: Published[] = [];
    const syntheticState: KernelStateLike = {
      taskId: "ne-task", strategy: "plan-execute", kernelType: "react", steps: [],
      toolsUsed: new Set<string>(), iteration: 0, tokens: 0, status: "acting", output: null, error: null, meta: {},
    };
    await Effect.runPromise(
      executeToolAndObserve(
        toolService({ success: false, result: { executed: false, success: false, error: "shell input refused" } }),
        { toolName: "web-search", args: { query: "effect ts" } },
        { iteration: 2, phase: "act", strategy: "plan-execute", state: syntheticState, callId: "pe-1" },
        { extractFactsLLM: false, emitToolCallEvents: true, eventBus: recordingBus(published) as never, taskId: "ne-task" },
      ),
    );
    const completed = published.filter((e) => e._tag === "ToolCallCompleted");
    expect(completed).toHaveLength(1);
    expect(completed[0]!.notExecuted).toBe(true);
    expect(completed[0]!.failureKind).toBe("not-executed");
  });
});
