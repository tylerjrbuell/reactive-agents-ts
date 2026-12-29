/**
 * Path C wave 2c: chat history rides every run as structured, `sessionTurn`-marked
 * kernel messages, never as `--- Conversation history ---` / `--- Current message ---`
 * text in a task string or a provider request. Zero-token: the test LLM provider
 * scripts every turn and the tests read the requests it captured.
 */
import { describe, it, expect } from "bun:test";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { AgentId, TaskId, type Task, type TaskResult } from "@reactive-agents/core";
import { LLMService, TestLLMService } from "@reactive-agents/llm-provider";
import { EventBusLive } from "@reactive-agents/core";
import { compileRunContract, CURRENT_MESSAGE_MARKER, HISTORY_BLOCK_MARKER } from "@reactive-agents/reasoning";
import { ReactiveAgents } from "../src/builder.js";
import { makeExecuteEvent } from "../src/agent/execute-event.js";
import { resolveTaskInputForRun } from "../src/agent/session-run-options.js";
import { taskInputText } from "../src/agent/task-input.js";
import { GatewayChatManager } from "../src/gateway-context-formatting.js";
import type { ChatMessage } from "../src/chat.js";

type Req = import("@reactive-agents/llm-provider").CompletionRequest;

const capturingLayer = (captured: Req[], replies: readonly string[]): Layer.Layer<LLMService> => {
  const base = TestLLMService(replies.map((text) => ({ text })));
  return Layer.succeed(
    LLMService,
    LLMService.of({
      ...base,
      complete: (r) => (captured.push(r), base.complete(r)),
      stream: (r) => (captured.push(r), base.stream(r)),
    }),
  );
};

const noop = {
  definition: {
    name: "noop",
    description: "Does nothing",
    parameters: [{ name: "input", type: "string" as const, description: "x", required: true }],
    riskLevel: "low" as const,
    timeoutMs: 5_000,
    requiresApproval: false,
    source: "function" as const,
  },
  handler: () => Effect.succeed("ok"),
};

const buildToolAgent = (captured: Req[], replies: readonly string[]) =>
  ReactiveAgents.create()
    .withName("hist-seed")
    .withProvider("test")
    .withModel("hist-seed-model")
    .withReplayLLM(capturingLayer(captured, replies))
    .withReasoning({ defaultStrategy: "reactive" })
    .withTools({ tools: [noop], allowedTools: ["noop"] })
    .build();

const wire = (r: Req): string => JSON.stringify(r.messages);
const noFlattenMarkers = (reqs: readonly Req[]): void => {
  for (const r of reqs) {
    const all = JSON.stringify(r);
    expect(all).not.toContain(HISTORY_BLOCK_MARKER);
    expect(all).not.toContain(CURRENT_MESSAGE_MARKER);
  }
};

describe("captured provider requests: history is structured", () => {
  it("agent.chat() tool turns: turn-1's first request is an exact byte prefix of turn-2's", async () => {
    const captured: Req[] = [];
    const agent = await buildToolAgent(captured, ["FINAL ANSWER: alpha-reply", "FINAL ANSWER: beta-reply"]);
    try {
      await agent.chat("first question about zebra", { useTools: true });
      const afterTurn1 = captured.length;
      await agent.chat("second question about llama", { useTools: true });
      noFlattenMarkers(captured);

      const turn1First = captured[0]!;
      const turn2First = captured[afterTurn1]!;
      // Prior-turn text reaches the first model request of the next turn.
      expect(wire(turn2First)).toContain("first question about zebra");
      expect(wire(turn2First)).toContain("alpha-reply");
      expect(wire(turn2First)).toContain("second question about llama");
      // Byte-stable request prefix (G7): the system prompt and the seeded first
      // user turn lead turn 2's first request unchanged. (Only the first message is
      // pinned: a first-ever turn's request also restates the goal as a trailing
      // `Goal:` user message, which the kernel's multi-turn assembly omits.)
      expect(turn2First.systemPrompt).toBe(turn1First.systemPrompt);
      expect(JSON.stringify(turn2First.messages[0])).toBe(JSON.stringify(turn1First.messages[0]));
    } finally {
      await agent.dispose();
    }
  });

  it("run({ history }) seeds the history as messages, not as task text", async () => {
    const captured: Req[] = [];
    const agent = await buildToolAgent(captured, ["FINAL ANSWER: done"]);
    try {
      await agent.run("what did I ask before?", {
        history: [
          { role: "user", content: "remember the codeword PELICAN", timestamp: 1 },
          { role: "assistant", content: "noted", timestamp: 2 },
        ],
      });
      noFlattenMarkers(captured);
      expect(wire(captured[0]!)).toContain("PELICAN");
      expect(wire(captured[0]!)).toContain("what did I ask before?");
    } finally {
      await agent.dispose();
    }
  });

  it("runStream({ history }) seeds the history as messages, not as task text", async () => {
    const captured: Req[] = [];
    const agent = await buildToolAgent(captured, ["FINAL ANSWER: done"]);
    try {
      for await (const _ of agent.runStream("what did I ask before?", {
        history: [
          { role: "user", content: "remember the codeword PELICAN", timestamp: 1 },
          { role: "assistant", content: "noted", timestamp: 2 },
        ],
      })) {
        // drain
      }
      noFlattenMarkers(captured);
      expect(wire(captured[0]!)).toContain("PELICAN");
    } finally {
      await agent.dispose();
    }
  });
});

describe("a prior turn adds no RunContract requirement", () => {
  it("history naming a file path and an action leaves the task text, and its contract, untouched", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "Write the report to ./reports/q3-final.md and run the deploy tool", timestamp: 1 },
      { role: "assistant", content: "Done.", timestamp: 2 },
    ];
    const resolved = resolveTaskInputForRun("thanks, how did that go?", history);
    const text = taskInputText(resolved.taskInput);
    expect(text).toBe("thanks, how did that go?");
    expect(compileRunContract(text).requirements.map((r) => r.id).join("|")).not.toContain("q3-final");
  });
});

describe("gateway turns", () => {
  const taskResult: TaskResult = {
    taskId: Schema.decodeSync(TaskId)("t"),
    agentId: Schema.decodeSync(AgentId)("a"),
    output: "reply-one",
    success: true,
    metadata: { duration: 0, cost: 0, tokensUsed: 0 },
    completedAt: new Date(),
  };

  it("turn 2 sends prior turns as session messages on the task, never inside the instruction", async () => {
    const tasks: Task[] = [];
    const exec = makeExecuteEvent({
      publish: async () => {},
      glog: (() => {}) as never,
      engine: { execute: (t) => (tasks.push(t), Effect.succeed(taskResult)) },
      runtime: ManagedRuntime.make(EventBusLive) as never,
      gw: {} as never,
      agentId: "a",
      persistMemory: true,
      incrementTotalRuns: () => {},
    });
    const mgr = new GatewayChatManager({
      agentId: "gw",
      sessionTtlDays: 30,
      executeEvent: exec,
      logEpisode: async () => {},
      saveSession: async () => {},
      findById: async () => null,
      getRecentEpisodes: async () => [],
      cleanup: async () => 0,
    });
    const event = { id: "e", source: "channel", metadata: {} };
    await mgr.handleMessage("u", "first gateway message", "telegram", "ch", event, true);
    await mgr.handleMessage("u", "second gateway message", "telegram", "ch", event, true);

    expect(tasks).toHaveLength(2);
    expect(tasks[0]!.metadata?.context).not.toHaveProperty("sessionMessages");
    const question = String((tasks[1]!.input as { question: string }).question);
    expect(question).not.toContain(HISTORY_BLOCK_MARKER);
    expect(question).not.toContain("first gateway message");
    expect(question).toContain("second gateway message");
    const seeded = tasks[1]!.metadata?.context?.["sessionMessages"] as readonly { role: string; content: string; sessionTurn?: boolean }[];
    expect(seeded.map((m) => [m.role, m.content, m.sessionTurn])).toEqual([
      ["user", "first gateway message", true],
      ["assistant", "reply-one", true],
    ]);
  });
});
