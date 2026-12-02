// Run: bun test packages/reasoning/tests/kernel/act/shell-stderr-on-success.test.ts --timeout 15000
//
// A shell-execute result that exits 0 with some stdout dropped stderr and the
// exit code. `bun test` prints its banner on stdout and its results on stderr,
// so after a passing run the model saw only "bun test v1.3.10" and could not
// confirm the pass (found while building the H3 rw-7b task: run tests, fix,
// re-run). The observation now carries stderr and the exit code whenever
// stderr is non-empty, whatever the exit code. With empty stderr, a non-zero
// exit appends the exit code to stdout; exit 0 leaves stdout unchanged.
//
// RED-ON-CUT: in tool-execution.ts normalizeObservation, restore the old
// `exitCode !== 0` condition on the `[stderr]` append and the act-path test
// fails (the model-visible tool message lacks "3 pass" and "[exit code 0]").
import { describe, it, expect } from "bun:test";
import { Effect, Option } from "effect";
import { HarnessPipeline, RegistrationHarness } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { TextParseDriver, type ToolCallSpec } from "@reactive-agents/tools";
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { executeNativeToolCall } from "../../../src/kernel/capabilities/act/tool-execution.js";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { makeKernelInput } from "../../../src/testing/kernel-fixtures.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import type { StepId } from "../../../src/types/step.js";

const BANNER = "bun test v1.3.10 (abc123)\n";
const RESULTS = "\nsum.test.ts:\n(pass) sum > adds [0.40ms]\n\n 3 pass\n 0 fail\n 3 expect() calls\nRan 3 tests across 1 file. [12.00ms]\n";

function shellTools(result: Record<string, unknown>): ToolServiceInstance {
  return {
    execute: () => Effect.succeed({ success: true, result }),
    getTool: () => Effect.succeed({ parameters: [{ name: "command", type: "string", required: true }] }),
    listTools: () => Effect.succeed([]),
  };
}

const shellResult = (stdout: string, stderr: string, exitCode: number) => ({
  executed: true,
  output: stdout,
  stderr,
  exitCode,
  truncated: false,
  stderrTruncated: false,
});

const observe = (result: Record<string, unknown>) =>
  Effect.runPromise(
    executeNativeToolCall(
      shellTools(result),
      { id: "c1", name: "shell-execute", arguments: { command: "bun test" } },
      "agent",
      "session",
    ),
  );

describe("shell-execute observation keeps stderr on success", () => {
  it("exit 0 with stdout and stderr: the pass summary and exit code reach the observation", async () => {
    const { content } = await observe(shellResult(BANNER, RESULTS, 0));
    expect(content).toContain("bun test v1.3.10");
    expect(content).toContain("3 pass");
    expect(content).toContain("[exit code 0]");
  });

  it("exit 0 with empty stderr: the observation is stdout alone (no growth)", async () => {
    const { content } = await observe(shellResult("hello\n", "", 0));
    expect(content).toBe("hello\n");
  });

  it("non-zero exit with stderr: stderr and the exit code are shown", async () => {
    const { content } = await observe(shellResult(BANNER, "1 fail\n", 1));
    expect(content).toContain("[stderr]\n1 fail");
    expect(content).toContain("[exit code 1]");
  });

  it("non-zero exit with empty stderr: stdout and the exit code are shown", async () => {
    const { content } = await observe(shellResult("2 files differ\n", "", 1));
    expect(content).toBe("2 files differ\n\n\n[exit code 1]");
  });

  it("stderr only: stderr and the exit code are shown", async () => {
    const { content } = await observe(shellResult("", RESULTS, 0));
    expect(content).toContain("3 pass");
    expect(content).toContain("[exit code 0]");
  });

  it("the untruncated fullStderr is preferred over the capped stderr", async () => {
    const { content } = await observe({ ...shellResult(BANNER, "cap", 0), fullStderr: RESULTS, stderrTruncated: true });
    expect(content).toContain("3 pass");
  });
});

// ── through the real act path (scripted test provider) ────────────────────────

function context(): KernelContext {
  const profile = CONTEXT_PROFILES["mid"];
  return {
    input: {
      ...makeKernelInput({ task: "Run the tests with bun test and report whether they pass.", requiredTools: [], requiredToolQuantities: {} }),
      availableToolSchemas: [{ name: "shell-execute", description: "run a shell command", parameters: [] }],
      harnessPipeline: new HarnessPipeline(new RegistrationHarness()._collected),
    } as KernelContext["input"],
    profile,
    compression: { budget: profile.toolResultMaxChars ?? 800, previewItems: 3, autoStore: true, codeTransform: true },
    toolService: Option.some(shellTools(shellResult(BANNER, RESULTS, 0))),
    hooks: noopHooks,
    toolCallingDriver: new TextParseDriver(),
  };
}

function stateWith(pending: readonly ToolCallSpec[]): KernelState {
  const thought = { id: "t-1" as StepId, type: "thought" as const, content: "run the tests", timestamp: new Date() };
  return {
    ...initialKernelState({ maxIterations: 6, strategy: "react-kernel", kernelType: "react", taskId: "shell-stderr" }),
    status: "acting",
    steps: [thought],
    meta: { pendingNativeToolCalls: [...pending], lastThought: "run the tests", lastThinking: null },
  };
}

describe("act path: the model-visible tool message after a passing bun test", () => {
  it("carries the pass summary and exit code 0", async () => {
    const call: ToolCallSpec = { id: "c1", name: "shell-execute", arguments: { command: "bun test" } };
    const next = await Effect.runPromise(
      handleActing(stateWith([call]), context()).pipe(Effect.provide(TestLLMServiceLayer())),
    );
    const toolMessage = next.messages.find((m) => m.role === "tool_result" && m.toolCallId === "c1");
    expect(toolMessage).toBeDefined();
    const text = typeof toolMessage!.content === "string" ? toolMessage!.content : JSON.stringify(toolMessage!.content);
    expect(text).toContain("3 pass");
    expect(text).toContain("[exit code 0]");
  });
});
