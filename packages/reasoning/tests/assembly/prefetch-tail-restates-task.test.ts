// Run: bun run repo test packages/reasoning/tests/assembly/prefetch-tail-restates-task.test.ts
//
// QA cycle 3: after input prefetch (the harness reads a task-named file before
// the first model call) the thread is [user task, assistant tool_use, tool
// result]. The request tail then stood alone as a bare final user turn
// ("[Harness status; not the user]\nOutstanding requirements: ..."), and a 9B
// model answered "No task was provided - only a harness status block". While no
// model-authored action exists yet, the tail rides in a user turn that restates
// the task first. Every other thread keeps the standalone tail byte for byte.
import { describe, expect, it } from "bun:test";
import { messageContentToString } from "@reactive-agents/llm-provider";
import { fromKernelState } from "../../src/assembly/from-kernel-state.js";
import { project } from "../../src/assembly/project.js";
import { CONTEXT_PROFILES } from "../../src/context/context-profile.js";
import { HARNESS_STATUS_LABEL, endsWithHarnessStatus } from "../../src/kernel/state/guidance-channel.js";
import type { KernelState } from "../../src/kernel/state/kernel-state.js";
import type { RunContract } from "../../src/kernel/contract/run-contract.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";

const TASK = "Read config.json and report the version field.";

const contract: RunContract = {
  requirements: [
    { id: "tool:file-write", kind: "tool-coverage", spec: { description: "call the `file-write` tool", acceptance: "deterministic" } },
    { id: "answer", kind: "question-answered", spec: { description: "produce a substantive answer that addresses the task", acceptance: "checker" } },
  ],
  deliverables: [],
  constraints: [],
  horizon: "short",
  postConditions: [],
};

const callArgs = { path: "config.json" };

function stateWith(initiator: "harness" | undefined): KernelState {
  const action = makeStep("action", `file-read(${JSON.stringify(callArgs)})`, {
    toolCall: { id: "c1", name: "file-read", arguments: callArgs },
    toolUsed: "file-read",
    ...(initiator !== undefined ? { initiator } : {}),
  });
  return {
    taskId: "prefetch-tail",
    strategy: "reactive",
    kernelType: "react",
    steps: [action],
    toolsUsed: new Set(["file-read"]),
    scratchpad: new Map<string, string>(),
    iteration: initiator === "harness" ? 0 : 1,
    tokens: 0,
    cost: 0,
    status: "thinking",
    output: null,
    error: null,
    llmCalls: 0,
    meta: { runContract: contract },
    controllerDecisionLog: [],
    messages: [
      { role: "user", content: TASK },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "file-read", arguments: callArgs }] },
      { role: "tool_result", toolCallId: "c1", toolName: "file-read", content: '     1\t{\n     2\t  "version": "1.2.3"\n     3\t}' },
    ],
  };
}

function lastTurn(state: KernelState): { role: string; text: string; count: number } {
  const input = fromKernelState(state, CONTEXT_PROFILES.local, { system: "You are careful." }, { schemas: [] }, TASK);
  const { request } = project(input);
  const last = request.messages.at(-1)!;
  return { role: last.role, text: messageContentToString(last.content), count: request.messages.length };
}

describe("the request tail after input prefetch", () => {
  it("places the concise prefetched marker in the final user turn ahead of the labelled harness status without duplicating the task", () => {
    const { role, text } = lastTurn(stateWith("harness"));
    expect(role).toBe("user");
    expect(text.startsWith(`[Prefetched inputs above; answer the user's request]\n\n${HARNESS_STATUS_LABEL}\nOutstanding requirements:`)).toBe(true);
    expect(text).not.toContain(TASK);
    expect(text.split(HARNESS_STATUS_LABEL).length - 1).toBe(1);
  });

  it("still ends with a labelled request tail, so guidance folds into it", () => {
    const input = fromKernelState(stateWith("harness"), CONTEXT_PROFILES.local, { system: "s" }, { schemas: [] }, TASK);
    expect(endsWithHarnessStatus(project(input).request.messages as never)).toBe(true);
  });

  it("a model-authored tool call (same thread shape) keeps the standalone tail", () => {
    const { role, text, count } = lastTurn(stateWith(undefined));
    expect(role).toBe("user");
    // G7: a model-authored thread carries the turn goal first in the tail; only
    // the prefetch (restateTask) tail leaves it out, its marker covers the task.
    expect(text.startsWith(`${HARNESS_STATUS_LABEL}\nGoal: ${TASK}\n`)).toBe(true);
    expect(text).toContain("Outstanding requirements:");
    expect(count).toBe(4);
  });
});
