import { describe, it, expect } from "bun:test";
import { fromKernelState } from "../../src/assembly/from-kernel-state.js";
import { project } from "../../src/assembly/project.js";
import { HARNESS_STATUS_LABEL, endsWithHarnessStatus, isRequestTailText } from "../../src/kernel/state/guidance-channel.js";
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

// G7: the `Goal:` line rides in the trailing request-only message, never in the
// system prompt (a chat turn changes it, which would break the byte prefix).
const tail = (r: ReturnType<typeof render>): string => {
  const m = r.messages.at(-1);
  return typeof m?.content === "string" ? m.content : JSON.stringify(m?.content);
};

describe("goal-only request tail rides unlabeled", () => {
  it("only the Goal line: no harness-status label, recognised as the request tail by the shared predicate", () => {
    const text = tail(render(TASK, TURN));
    expect(text).toBe(`Goal: ${TURN}`);
    expect(text).not.toContain(HARNESS_STATUS_LABEL);
    expect(isRequestTailText(text)).toBe(true);
    expect(endsWithHarnessStatus([{ role: "user", content: text }])).toBe(true);
  });

  it("a labelled tail (frame section, remaining step or meter, pinned in resource-meter.test.ts) is still recognised", () => {
    expect(isRequestTailText(`${HARNESS_STATUS_LABEL}\nGoal: x\nRemaining steps: a`)).toBe(true);
    expect(isRequestTailText("Fix the build.")).toBe(false);
  });
});

describe("request-tail Goal carries only the current turn", () => {
  it("history task + currentTurnText: tail has the turn not the history; first user message has both", () => {
    const r = render(TASK, TURN);
    expect(tail(r)).toContain(`Goal: ${TURN}`);
    expect(tail(r)).not.toContain("tulips");
    expect(r.systemPrompt).not.toContain("Goal:");
    expect(firstUser(r)).toContain("tulips");
    expect(firstUser(r)).toContain(TURN);
  });

  it("no currentTurnText: Turn 0 omits redundant Goal: when messages[0] already has exact task; Turn 1+ retains Goal: in tail", () => {
    const turn0 = render(TASK, undefined, undefined, 0);
    expect(turn0.messages).toHaveLength(1);
    expect(firstUser(turn0)).toBe(TASK);
    const blankTurn0 = render(TASK, "   ", undefined, 0);
    expect(blankTurn0.messages).toEqual(turn0.messages);

    const turn1 = render(TASK, undefined, undefined, 1);
    expect(tail(turn1)).toContain(`Goal: ${TASK}`);
    const blankTurn1 = render(TASK, "   ", undefined, 1);
    expect(tail(blankTurn1)).toBe(tail(turn1));
  });

  it("currentTurnText not contained in task: full goal fallback (Turn 0 deduped, Turn 1 in tail)", () => {
    const r0 = render(TASK, "something unrelated", undefined, 0);
    expect(r0.messages).toEqual(render(TASK, undefined, undefined, 0).messages);
    const r1 = render(TASK, "something unrelated", undefined, 1);
    expect(tail(r1)).toBe(tail(render(TASK, undefined, undefined, 1)));
  });

  it("plan posture still frames the current-turn goal", () => {
    const r = render(TASK, TURN, "plan");
    expect(tail(r)).toBe(tail(render(TASK, undefined, "plan", 1)).replace(TASK, TURN));
    expect(tail(r)).not.toContain("tulips");
  });

  it("system prompt byte-equal across two iterations (cache prefix stable)", () => {
    expect(render(TASK, TURN, undefined, 0).systemPrompt).toBe(render(TASK, TURN, undefined, 1).systemPrompt);
  });
});
