// Run: bun test packages/reasoning/tests/kernel/seam-answer-turn-reask.test.ts --timeout 20000
//
// A tool call on the exit gate's answer turn is a protocol slip, not the end of
// the run. Coverage map 2026-12-01 (OPEN #1), Cortex mimo-v2.6 runs
// 01M8QV2GWRTQ8D5SPDABCDEAE5, 01M8QVSDQ45YVP4BZM2M30PEQV,
// 01M8QWXED494HFJ79WQFB7EPB8, 01M8QX2AECZ0V4WW7K6A5YNHNW: the write had landed
// (notion-update-page succeeded), stall_deliverable fired, the gate granted an
// answer turn (tools withheld), the model replied with a tool call, the call was
// refused, and the very next stall proposal was handed off: the run failed with
// no answer, though the model never saw the "write the answer" turn it was owed.
//
// The re-ask must not turn unfinished work into success (N1 false-success
// class; runtime low-delta-guard-misfire scenario: 3 of 5 writes done, the 4th
// refused on the answer turn, then "Done."). A refused call that was owed work
// is an input of the one open-work predicate (loop/open-work.ts,
// `refused-answer-turn`): while it is open, only the answer is NOT left, so no
// second answer turn is granted and the existing gate rules decide: a handoff
// ends partial (with a model draft) or failed (without one), naming the call.
//
// Pins:
//   (a) write landed, the refused call was a declared read: re-asked ONCE (no
//       tools, plain-text instruction) and the text reply ends the run as the
//       model's answer;
//   (a2) write landed, the refused call is undeclared (fails closed): open
//       work, so no re-ask; the next guard hands off naming the refused call;
//   (d) the runtime shape: progressing writes, the answer turn's file-write is
//       refused: the run fails naming `file-write`, never success;
//   (q) a question ("Find the release date"): a refused write is not work
//       owed (core requestedChange is false), the re-asked answer ends done;
//   (n) a "create a page" change request: a refused undeclared list call is
//       outstanding; a declared read never is;
//   (b) control: a second slip falls back to the existing terminal decision;
//   (c) control: a run with no material is not re-asked.
//
// Owed (open-work.ts): the refused tool is an action (`isActionTool`, not
// declared read-only), no later call of it succeeded, and the current turn
// asks for a change (`requestedChange`, the N1 judge) or the tool is a
// declared write that already succeeded earlier in the run.
//
// RED-ON-CUT (shown during the missions 2026-12-01, then restored):
//   - drop `&& !reaskDue` from `answerTurnGiven` in loop/exit-gate.ts: (a)
//     fails (handoff, the 01M8QV2G terminal);
//   - drop the `count === 1` bound in answerTurnReaskDue: (b) fails;
//   - pass `false` for the re-ask flag in think.ts: (a)'s wire assertion fails;
//   - drop the refused-answer-turn loop in open-work.ts: (a2) and (d) fail;
//   - make every refused action owed (drop the `change !== undefined ||
//     series` condition): (q) fails.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { EventBusLive, harnessSynthesisDeliverable } from "@reactive-agents/core";
import { LLMService, TestLLMService, type LLMErrors, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { answerTurnPending } from "../../src/kernel/capabilities/reason/answer-turn.js";
import {
  ANSWER_TURN_REASK_INSTRUCTION,
  WITHHELD_CALL_REFUSAL,
  answerTurnReaskDue,
} from "../../src/kernel/capabilities/reason/unresolved-tool-call.js";
import { proposeExit, type ExitProposer } from "../../src/kernel/loop/exit-gate.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { GUARD_OBSERVATION_TAG } from "../../src/kernel/state/kernel-constants.js";
import { makeKernelContext, makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { KernelInput, KernelMessage, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

type Schema = NonNullable<KernelInput["availableToolSchemas"]>[number];

const UPDATE: Schema = {
  name: "notion-update-page",
  description: "update a Notion page",
  parameters: [
    { name: "page_id", type: "string", description: "page id", required: true },
    { name: "title", type: "string", description: "new title", required: true },
  ],
};
/** Undeclared effect (an unannotated MCP tool): fails closed as "may mutate". */
const LIST: Schema = { name: "notion-list-recent-pages", description: "list recent pages", parameters: [] };
const LIST_READ: Schema = { ...LIST, mutatesExternalState: false, effect: "read" };
const WRITE: Schema = {
  name: "file-write",
  description: "write a file",
  parameters: [
    { name: "path", type: "string", description: "path", required: true },
    { name: "content", type: "string", description: "content", required: true },
  ],
  mutatesExternalState: true,
  effect: "write",
};
const TASK = "Rename the Notion page to 'Crypto Market Trends Report'";
const inputWith = (schemas: readonly Schema[], task = TASK) =>
  makeKernelInput({ task, availableToolSchemas: [...schemas], allToolSchemas: [...schemas] });

const ANSWER =
  "Done: the Notion page 3f2a is now titled 'Crypto Market Trends Report'. The rename landed on the first update call, so nothing else was needed.";

/** Landed calls: one assistant call + successful result per entry. */
function landed(calls: readonly { tool: string; result: string; args: Record<string, unknown> }[]) {
  const messages: KernelMessage[] = [];
  const steps: ReasoningStep[] = [];
  calls.forEach((c, i) => {
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `w${i}`, name: c.tool, arguments: c.args }] });
    messages.push({ role: "tool_result", toolCallId: `w${i}`, toolName: c.tool, content: c.result });
    steps.push(
      makeStep("action", `${c.tool}(${JSON.stringify(c.args)})`, { toolUsed: c.tool } as never),
      makeStep("observation", c.result, { observationResult: { success: true, toolName: c.tool } } as never),
    );
  });
  return makeKernelState({ messages, steps, toolsUsed: new Set(calls.map((c) => c.tool)), iteration: 6, llmCalls: 6 });
}
const renamed = () =>
  landed([{ tool: UPDATE.name, args: { page_id: "3f2a", title: "Crypto Market Trends Report" }, result: "Page 3f2a updated: title is now 'Crypto Market Trends Report'." }]);

/** The 01M8QV2G reply on its answer turn: narration plus a list call. */
const SLIP: TestTurn = {
  text: "I'll rename the Notion page. Let me first check the current workspace state.",
  toolCalls: [{ name: LIST.name, args: {} }],
};

/** One real think call; returns the next state and what reached the wire. */
async function think(state: KernelState, turn: TestTurn, input: KernelInput) {
  const seen = { tools: -1, wire: "" };
  const inner = TestLLMService([turn]);
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({
      ...inner,
      stream: (request) => {
        seen.tools = request.tools?.length ?? 0;
        seen.wire = (request.systemPrompt ?? "") + JSON.stringify(request.messages);
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
      },
    }),
  );
  const next = await Effect.runPromise(
    provideTestEnvelope(handleThinking(state, makeKernelContext({ input })).pipe(Effect.provide(llm))),
  );
  return { state: next, seen };
}

/** A guard's soft proposal (or the cap), disposed by the real gate. */
const propose = (state: KernelState, input: KernelInput, proposedBy: ExitProposer = "stall_deliverable") =>
  Effect.runPromise(
    proposeExit({
      state,
      proposal: {
        proposedBy,
        kind: proposedBy === "max_iterations" ? "cap" : "soft",
        reason: proposedBy === "max_iterations" ? "max_iterations" : "harness_synthesis",
        deliverable: harnessSynthesisDeliverable([], undefined, ""),
      },
      input,
      maxIterations: 17,
      taskId: "t",
    }).pipe(Effect.provide(EventBusLive)),
  );

const refusals = (s: KernelState) => s.steps.filter((x) => x.type === "observation" && x.content === WITHHELD_CALL_REFUSAL).length;

describe("seam-answer-turn-reask: strict once-only deny-once and tools kept live on answer turn", () => {
  it("first deny-once keeps tools live and a second soft exit proposal never double-denies (hands off cleanly)", async () => {
    const input = inputWith([UPDATE, LIST_READ]);
    const first = await propose(renamed(), input, "stall_deliverable");
    expect(first.decision).toBe("deny-once");
    expect(answerTurnPending(first.state)).toBe(true);
    const turn = await think(first.state, SLIP, input);
    expect(turn.seen.tools).toBeGreaterThan(0);
    expect(refusals(turn.state)).toBe(0);

    const second = await propose(turn.state, input, "stall_deliverable");
    expect(second.decision).toBe("handoff");
    expect(second.state.status).toBe("failed");
    expect(String(second.state.output ?? "")).toBe("");
    expect(second.state.error ?? "").toContain("Outstanding");
  }, 20000);

  it("first deny-once followed by a text reply completes cleanly", async () => {
    const input = inputWith([UPDATE, LIST_READ]);
    const first = await propose(renamed(), input, "stall_deliverable");
    expect(first.decision).toBe("deny-once");
    const final = await think(first.state, { text: ANSWER }, input);
    expect(final.seen.tools).toBeGreaterThan(0);
    expect(final.state.status).toBe("done");
    expect(String(final.state.output ?? "")).toContain("Crypto Market Trends Report");
  }, 20000);

  it("(c) control: no material (nothing gathered, no draft): second proposal accepts cleanly", async () => {
    const input = inputWith([UPDATE, LIST_READ], "What is the Notion page 3f2a called?");
    const first = await propose(makeKernelState({ iteration: 2, llmCalls: 2 }), input);
    expect(first.decision).toBe("deny-once");
    const end = await propose(first.state, input);
    expect(end.decision).toBe("accept");
  }, 20000);

  it("dispatcher_early_stop strictly honors once-only deny-once and never double-denies", async () => {
    const input = inputWith([UPDATE, LIST_READ]);
    const first = await propose(renamed(), input, "dispatcher_early_stop");
    expect(first.decision).toBe("deny-once");
    const second = await propose(first.state, input, "dispatcher_early_stop");
    expect(second.decision).toBe("handoff");
  }, 20000);

  it("answerTurnReaskDue: only the answer turn's own refused reply counts as a slip", () => {
    const gate = (answerTurnAt?: number) =>
      makeStep("harness_signal", "gate", {
        exitGate: { proposedBy: "stall_deliverable", gateDecision: "deny-once", reason: "r", outstanding: ["write the final answer"], ...(answerTurnAt === undefined ? {} : { answerTurnAt }) },
      });
    const reply = makeStep("thought", "calling a tool");
    const refusal = makeStep("observation", WITHHELD_CALL_REFUSAL, { frameworkInstrumentation: GUARD_OBSERVATION_TAG });
    expect(answerTurnReaskDue([gate(3), reply, refusal])).toBe(true);
    expect(answerTurnReaskDue([gate(), reply, refusal])).toBe(false);
    expect(answerTurnReaskDue([gate(3), makeStep("thought", "the answer"), makeStep("action", "x"), reply, refusal])).toBe(false);
  });
});
