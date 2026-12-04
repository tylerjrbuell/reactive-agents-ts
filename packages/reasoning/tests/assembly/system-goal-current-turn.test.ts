import { describe, it, expect } from "bun:test";
import { fromKernelState } from "../../src/assembly/from-kernel-state.js";
import { project } from "../../src/assembly/project.js";
import type { KernelState } from "../../src/kernel/state/kernel-state.js";

const HISTORY = "User: earlier question about tulips\nAssistant: tulips are bulbs";
const TURN = "what about daffodils?";
const TASK = `${HISTORY}\n--- Current message ---\n${TURN}`;
const PROFILE = { maxTokens: 32_768, tier: "mid" } as never;

function state(task: string, iteration = 0): KernelState {
  return {
    taskId: "sg-task", strategy: "reactive", kernelType: "react", steps: [], toolsUsed: new Set(),
    scratchpad: new Map(), iteration, tokens: 0, inputTokens: 0, outputTokens: 0, cost: 0,
    status: "thinking", output: null, error: null, llmCalls: 0, meta: {}, controllerDecisionLog: [],
    messages: [{ role: "user", content: task }],
  } as KernelState;
}

const render = (task: string, currentTurnText?: string, posture?: "plan", iteration = 0) =>
  project(
    fromKernelState(state(task, iteration), PROFILE, { system: "You are an agent." }, { schemas: [] }, task,
      undefined, "native-fc", undefined, undefined, posture, currentTurnText),
  ).request;

const firstUser = (r: ReturnType<typeof render>): string => {
  const m = r.messages.find((x) => x.role === "user");
  return typeof m?.content === "string" ? m.content : JSON.stringify(m?.content);
};

describe("system prompt Goal carries only the current turn", () => {
  it("history task + currentTurnText: prompt has the turn not the history; first user message has both", () => {
    const r = render(TASK, TURN);
    expect(r.systemPrompt).toContain(`Goal: ${TURN}`);
    expect(r.systemPrompt).not.toContain("tulips");
    expect(firstUser(r)).toContain("tulips");
    expect(firstUser(r)).toContain(TURN);
  });

  it("no currentTurnText: byte-equal to baseline (full goal)", () => {
    const r = render(TASK);
    expect(r.systemPrompt).toContain(`Goal: ${TASK}`);
    const blank = render(TASK, "   ");
    expect(blank.systemPrompt).toBe(r.systemPrompt);
  });

  it("currentTurnText not contained in task: full goal fallback", () => {
    const r = render(TASK, "something unrelated");
    expect(r.systemPrompt).toBe(render(TASK).systemPrompt);
  });

  it("plan posture still frames the current-turn goal", () => {
    const r = render(TASK, TURN, "plan");
    expect(r.systemPrompt).toBe(render(TASK, undefined, "plan").systemPrompt.replace(TASK, TURN));
    expect(r.systemPrompt).not.toContain("tulips");
  });

  it("system prompt byte-equal across two iterations (cache prefix stable)", () => {
    expect(render(TASK, TURN, undefined, 0).systemPrompt).toBe(render(TASK, TURN, undefined, 1).systemPrompt);
  });
});
