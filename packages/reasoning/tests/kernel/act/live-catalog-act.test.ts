/**
 * live-catalog-act.test.ts: zero-token seam pin for the live tool catalog at
 * the act kernel capability (issue #243). The pass input's schemas are frozen
 * when the pass starts; an MCP tool hydrated afterwards exists only in
 * `ToolService.listTools({ source: "mcp" })`. availableToolGuard and the
 * healer must read that live catalog, or the model's call is refused with
 * "Tool X is not available in this run".
 */
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { TextParseDriver } from "@reactive-agents/tools";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { StepId } from "../../../src/types/step.js";

const LATE_TOOL = "mcp-late-tool";

const LATE_SCHEMA = {
  name: LATE_TOOL,
  description: "Hydrated after the pass started",
  parameters: [{ name: "query", type: "string", required: true, description: "q" }],
};

/** ToolService stub whose live mcp list is mutated AFTER the pass input was built. */
function mutableToolService(live: Array<typeof LATE_SCHEMA>): Option.Option<ToolServiceInstance> {
  const executed: string[] = [];
  return Option.some({
    execute: (req) => {
      executed.push(req.toolName);
      return Effect.succeed({ success: true, result: { ok: req.toolName } });
    },
    getTool: () => Effect.fail(new Error("no schema")),
    listTools: (filter) => Effect.succeed(filter?.source === "mcp" ? live : []),
  });
}

function actingState(callName: string): KernelState {
  return {
    ...initialKernelState({
      maxIterations: 3,
      strategy: "react-kernel",
      kernelType: "react",
      taskId: "live-catalog-task",
    }),
    status: "acting",
    steps: [
      { id: "thought-1" as StepId, type: "thought", content: "Use the new tool.", timestamp: new Date() },
    ],
    meta: {
      pendingNativeToolCalls: [{ id: "tc-late-1", name: callName, arguments: { query: "x" } }],
      lastThought: "Use the new tool.",
      lastThinking: null,
    },
  };
}

function actingContext(toolService: Option.Option<ToolServiceInstance>): KernelContext {
  const profile = CONTEXT_PROFILES["mid"];
  return {
    // Frozen per-pass catalog: the late tool is NOT in it.
    input: {
      task: "Use the late tool",
      availableToolSchemas: [{ name: "web-search", description: "search", parameters: [] }],
      allToolSchemas: [{ name: "web-search", description: "search", parameters: [] }],
    } as KernelContext["input"],
    profile,
    compression: { budget: profile.toolResultMaxChars ?? 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService,
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
  };
}

const observationOf = (state: KernelState): { content: string; success: boolean | undefined; toolName: string | undefined } => {
  const obs = state.steps.filter((s) => s.type === "observation").at(-1)!;
  const result = obs.metadata?.observationResult as { success?: boolean; toolName?: string } | undefined;
  return { content: obs.content, success: result?.success, toolName: result?.toolName };
};

describe("act reads the live tool catalog (#243)", () => {
  it("does not refuse a tool hydrated after the pass input was built", async () => {
    const live: Array<typeof LATE_SCHEMA> = [];
    const toolService = mutableToolService(live);
    const context = actingContext(toolService);
    live.push(LATE_SCHEMA); // MCP connect lands after the pass began

    const next = await Effect.runPromise(
      handleActing(actingState(LATE_TOOL), context).pipe(Effect.provide(TestLLMServiceLayer())),
    );

    const obs = observationOf(next);
    expect(obs.content).not.toContain("is not available in this run");
    expect(obs.success).toBe(true);
    expect(next.toolsUsed.has(LATE_TOOL)).toBe(true);
  });

  it("heals a name variant of a hydrated tool against the live schemas", async () => {
    const live: Array<typeof LATE_SCHEMA> = [];
    const context = actingContext(mutableToolService(live));
    live.push(LATE_SCHEMA);

    const next = await Effect.runPromise(
      handleActing(actingState("mcp_late_tool"), context).pipe(Effect.provide(TestLLMServiceLayer())),
    );

    const obs = observationOf(next);
    expect(obs.content).not.toContain("is not available in this run");
    expect(obs.toolName).toBe(LATE_TOOL);
  });
});
