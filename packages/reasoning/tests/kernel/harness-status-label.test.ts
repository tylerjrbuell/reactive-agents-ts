// Run: bun run repo test packages/reasoning/tests/kernel/harness-status-label.test.ts
//
// qwen4 run 01M94N20KBZXPEPF9SWPAXRF0A (2026-12-05, read zero-token from
// ~/.reactive-agents/traces): every request ended with two bare role-user
// messages the harness wrote, the standing frame ("Outstanding
// requirements:\n- [answer] produce a substantive answer that addresses the
// task") and the `Guidance:` block. On 7 of 24 turns the model's thinking
// attributed them to the human: iteration 4 "The user repeated the question",
// iteration 10 "The user is requesting completion", iteration 15 "The user is
// saying 'Outstanding requirements: produce a substantive answer.' But I'm in
// the middle of the work".
//
//   1. The harness-written text of a turn (standing frame, Guidance block) is
//      ONE user-role message labelled once with HARNESS_STATUS_LABEL (one stable
//      line, every model): `joinRequestTail` folds the Guidance message into the
//      labelled tail (owner decision 2026-12-05: one label per turn, no ceiling
//      raise). The block headers keep their bytes, so a consumer matching
//      `^(Guidance|Outstanding requirements):` per line (trace attribution.ts)
//      still matches.
//   2. While the model's own todo rows are open (`ownRowsOpen`, the same
//      predicate that holds the completion nudge) the `[answer]` requirement is
//      left out of the outstanding frame; other requirements still show.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { HarnessPipeline, RegistrationHarness } from "@reactive-agents/core";
import { LLMService, TestLLMService, messageContentToString, type LLMErrors, type LLMMessage, type StreamEvent } from "@reactive-agents/llm-provider";
import { project, type AssemblyInput } from "../../src/assembly/project.js";
import { EventLog } from "../../src/assembly/event-log.js";
import { ResultStore } from "../../src/assembly/result-store.js";
import { resolveCapability } from "../../src/assembly/capability.js";
import { HARNESS_STATUS_LABEL, joinRequestTail } from "../../src/kernel/state/guidance-channel.js";
import { appendEntries, type LedgerEntryInput } from "../../src/kernel/ledger/run-ledger.js";
import type { RunContract } from "../../src/kernel/contract/run-contract.js";
import { executeReactive } from "../../src/strategies/reactive.js";
import { reactKernel } from "../../src/kernel/loop/react-kernel.js";
import { runPass } from "../../src/kernel/loop/run-pass.js";
import type { KernelInput } from "../../src/kernel/state/kernel-state.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { mockToolServiceLayer } from "../../src/testing/tool-service-mock.js";

const TRACE_CONSUMER = /^(Guidance|Outstanding requirements):/m;

const contract: RunContract = {
  requirements: [
    { id: "answer", kind: "question-answered", spec: { description: "produce a substantive answer that addresses the task", acceptance: "checker" } },
    { id: "tool:file-write", kind: "tool-coverage", spec: { description: "call the `file-write` tool", acceptance: "deterministic" } },
  ],
  deliverables: [],
  constraints: [],
  horizon: "short",
  postConditions: [],
};

const rows: LedgerEntryInput = {
  kind: "checklist-item",
  iteration: 1,
  change: { op: "add", items: [{ id: "7", title: "Inspect agent.ts env-reading code" }, { id: "8", title: "Fix process.env references" }] },
  toolCallId: "todo-1",
};
const closeRow = (id: string): LedgerEntryInput => ({
  kind: "checklist-item",
  iteration: 2,
  change: { op: "status", id, status: "completed" },
  toolCallId: `todo-done-${id}`,
});

function tail(ledger: readonly LedgerEntryInput[]): string {
  const input: AssemblyInput = {
    log: new EventLog().append({ kind: "goal", text: "Fix the process.env references so the app builds for the browser." }),
    capability: resolveCapability({ window: 32_000, outputBudget: 4096, dialect: "native-fc", tier: "local" }),
    store: new ResultStore(),
    persona: { system: "You are a careful assistant." },
    tools: { schemas: [{ name: "file-write", description: "Write a file", parameters: [] }] },
    contract,
    ...(ledger.length > 0 ? { ledger: appendEntries(undefined, [...ledger]) } : {}),
  };
  const { request } = project(input);
  const last = request.messages.at(-1)!;
  return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
}

describe("1: the standing frame in the request tail is labelled as harness status", () => {
  it("opens with the label line, then the unchanged `Outstanding requirements:` block", () => {
    const text = tail([]);
    // The goal line (G7) follows the label; the requirements block keeps its bytes.
    expect(text).toContain(`${HARNESS_STATUS_LABEL}\nGoal: Fix the process.env references so the app builds for the browser.\n\nOutstanding requirements:\n`);
    expect(TRACE_CONSUMER.test(text)).toBe(true);
  });
});

describe("2: the answer requirement waits while the model's own todo rows are open", () => {
  it("01M94N20 shape: open rows, so `[answer]` is not listed; `[tool:file-write]` still is", () => {
    const text = tail([rows]);
    expect(text).not.toContain("[answer]");
    expect(text).toContain("- [tool:file-write] call the `file-write` tool");
  });

  it("no todo rows: `[answer]` is listed as today", () => {
    expect(tail([])).toContain("- [answer] produce a substantive answer that addresses the task");
  });

  it("all rows closed: `[answer]` is listed again", () => {
    expect(tail([rows, closeRow("7"), closeRow("8")])).toContain("- [answer]");
  });
});

describe("1: joinRequestTail folds the Guidance message into a labelled tail (one label per turn)", () => {
  const guidance: LLMMessage = { role: "user", content: `${HARNESS_STATUS_LABEL}\nGuidance:\n- Work the next unchecked step.` };
  const count = (s: string) => s.split(HARNESS_STATUS_LABEL).length - 1;

  it("tail as its own message: Guidance joins it, labelled once, section bytes kept", () => {
    const thread: LLMMessage[] = [
      { role: "user", content: "Fix the build." },
      { role: "user", content: `${HARNESS_STATUS_LABEL}\nOutstanding requirements:\n- [tool:file-write] call the \`file-write\` tool` },
    ];
    const out = joinRequestTail(thread, [guidance]).messages;
    expect(out).toHaveLength(2);
    const last = out[1]!.content as string;
    expect(count(last)).toBe(1);
    expect(last.endsWith("\n\nGuidance:\n- Work the next unchecked step.")).toBe(true);
    expect(TRACE_CONSUMER.test(last)).toBe(true);
  });

  it("tail merged into the task message: Guidance joins that message, labelled once", () => {
    const thread: LLMMessage[] = [{ role: "user", content: `Fix the build.\n\n${HARNESS_STATUS_LABEL}\nOutstanding requirements:\n- [answer] produce a substantive answer` }];
    const out = joinRequestTail(thread, [guidance]).messages;
    expect(out).toHaveLength(1);
    expect(count(out[0]!.content as string)).toBe(1);
    expect((out[0]!.content as string).startsWith("Fix the build.")).toBe(true);
  });

  it("no labelled tail (thread ends with a tool result): Guidance is its own labelled message", () => {
    const thread: LLMMessage[] = [{ role: "user", content: "Fix the build." }, { role: "tool", toolCallId: "c1", toolName: "file-read", content: "ok" }];
    const out = joinRequestTail(thread, [guidance]).messages;
    expect(out).toHaveLength(3);
    expect(out[2]).toEqual(guidance);
  });

  it("goal-only unlabeled tail: Guidance does not fold (it would lose its label); it stays its own labelled message", () => {
    const thread: LLMMessage[] = [{ role: "user", content: "Fix the build." }, { role: "user", content: "Goal: Fix the build." }];
    const joined = joinRequestTail(thread, [guidance]);
    expect(joined.folded).toBe(false);
    expect(joined.messages).toEqual([...thread, guidance]);
    expect(count(joined.messages.map((m) => m.content as string).join("\n"))).toBe(1);
  });

  it("a user message that only quotes the label mid-line does not count as a labelled tail", () => {
    const thread: LLMMessage[] = [{ role: "user", content: `Explain what "${HARNESS_STATUS_LABEL}" means in this log.` }];
    const joined = joinRequestTail(thread, [guidance]);
    expect(joined.folded).toBe(false);
    expect(joined.messages).toHaveLength(2);
    expect(joined.messages[1]).toEqual(guidance);
  });

  it("`folded` reports the fold the messages carry (attribution reads the wire decision)", () => {
    const labelled: LLMMessage[] = [{ role: "user", content: `Fix it.\n\n${HARNESS_STATUS_LABEL}\nOutstanding requirements:\n- [answer] x` }];
    const folded = joinRequestTail(labelled, [guidance]);
    expect(folded.folded).toBe(true);
    // The bytes sent for the guidance are the folded message tail: blank line, then the unlabelled body.
    const sent = `\n\n${(guidance.content as string).slice(HARNESS_STATUS_LABEL.length + 1)}`;
    expect((folded.messages[0]!.content as string).endsWith(sent)).toBe(true);
    const unfolded = joinRequestTail([{ role: "user", content: "Fix it." }], [guidance]);
    expect(unfolded.folded).toBe(false);
    expect(unfolded.messages[1]!.content).toBe(guidance.content);
  });
});

describe("1: the Guidance block on the wire is labelled as harness status", () => {
  const TOOL_SCHEMA = { name: "web-search", description: "Search the web", parameters: [{ name: "query", type: "string", description: "query", required: true }] };
  const GUIDANCE = "Guidance:\n- Follow the plan checklist: work the next unchecked step.";

  it("every request ends with one user message carrying the label once and the Guidance block last, byte for byte", async () => {
    const rh = new RegistrationHarness();
    rh.on("prompt.guidance", () => GUIDANCE);
    const inner = TestLLMService([{ toolCall: { name: "web-search", args: { query: "x" } } }, { text: "FINAL ANSWER: done" }]);
    const captured: Array<readonly LLMMessage[]> = [];
    const llm = Layer.succeed(LLMService, LLMService.of({
      ...inner,
      stream: (request) => {
        captured.push(request.messages);
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
      },
    }));
    const tools = mockToolServiceLayer({
      execute: () => Effect.succeed({ success: true, result: { results: [{ title: "hit", url: "https://example.com", content: "data" }] } }),
      getTool: (name: string) => Effect.succeed({ name, description: "t", parameters: [{ name: "query", type: "string", required: true }] }),
    });
    await Effect.runPromise(provideTestEnvelope(
      executeReactive({
        taskDescription: "search and finish",
        taskType: "simple",
        memoryContext: "",
        availableTools: ["web-search"],
        availableToolSchemas: [TOOL_SCHEMA],
        config: defaultReasoningConfig,
        harnessPipeline: new HarnessPipeline(rh._collected),
      }).pipe(Effect.provide(Layer.merge(llm, tools))),
    ));
    expect(captured.length).toBeGreaterThanOrEqual(1);
    for (const messages of captured) {
      const last = messages.at(-1)!;
      expect(last.role).toBe("user");
      const text = messageContentToString(last.content);
      expect(text.endsWith(GUIDANCE)).toBe(true);
      expect(text.split(HARNESS_STATUS_LABEL).length - 1).toBe(1);
      // No other message of the request carries the label: one harness-status message per turn.
      expect(messages.slice(0, -1).some((m) => messageContentToString(m.content).includes(HARNESS_STATUS_LABEL))).toBe(false);
      expect(TRACE_CONSUMER.test(text)).toBe(true);
    }
  });

  it("the guidance bytes attributed (guidanceCost.chars) equal the bytes on the wire, folded or not", async () => {
    const rh = new RegistrationHarness();
    rh.on("prompt.guidance", () => GUIDANCE);
    const inner = TestLLMService([{ toolCall: { name: "web-search", args: { query: "x" } } }, { text: "FINAL ANSWER: done" }]);
    const captured: Array<readonly LLMMessage[]> = [];
    const llm = Layer.succeed(LLMService, LLMService.of({
      ...inner,
      stream: (request) => {
        captured.push(request.messages);
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
      },
    }));
    const tools = mockToolServiceLayer({
      execute: () => Effect.succeed({ success: true, result: { results: [{ title: "hit", url: "https://example.com", content: "data" }] } }),
      getTool: (name: string) => Effect.succeed({ name, description: "t", parameters: [{ name: "query", type: "string", required: true }] }),
    });
    const pass = await Effect.runPromise(
      runPass(
        reactKernel,
        {
          task: "search and finish",
          requiredTools: ["web-search"],
          availableToolSchemas: [TOOL_SCHEMA],
          harnessPipeline: new HarnessPipeline(rh._collected),
        } as KernelInput,
        { maxIterations: 4, strategy: "reactive", kernelType: "react", taskId: "guidance-wire" },
      ).pipe(Effect.provide(Layer.merge(llm, tools)), provideTestEnvelope),
    );
    const costs = pass.state.meta.guidanceCost ?? [];
    expect(costs.length).toBe(captured.length);
    captured.forEach((messages, i) => {
      const text = messageContentToString(messages.at(-1)!.content);
      expect(text.endsWith(GUIDANCE)).toBe(true);
      const alone = text === `${HARNESS_STATUS_LABEL}\n${GUIDANCE}`;
      // On the wire: its own labelled message, or a blank line plus the block inside the labelled tail.
      const wireChars = alone ? text.length : GUIDANCE.length + 2;
      expect(costs[i]!.chars).toBe(wireChars);
    });
  });
});
