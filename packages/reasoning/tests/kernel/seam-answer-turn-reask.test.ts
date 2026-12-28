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
import { openWork } from "../../src/kernel/loop/open-work.js";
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
  makeKernelInput({ task, availableToolSchemas: [...schemas], allToolSchemas: [...schemas], harness: { budgetAnswerTurn: true } });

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

/** The predicate's refused-answer-turn items (the owed calls an answer turn made that never ran). */
const refusedAnswerTurnWork = (s: KernelState, input: KernelInput): readonly string[] =>
  openWork(s, input, "").filter((w) => w.source === "refused-answer-turn").map((w) => w.text);

const refusals = (s: KernelState) => s.steps.filter((x) => x.type === "observation" && x.content === WITHHELD_CALL_REFUSAL).length;

/** Gate → answer turn → the model's tool call on it (refused). */
async function slipOnce(state: KernelState, input: KernelInput, turn: TestTurn = SLIP, guard: ExitProposer = "stall_deliverable") {
  const gated = await propose(state, input, guard);
  expect(gated.decision).toBe("deny-once");
  expect(answerTurnPending(gated.state)).toBe(true);
  const answered = await think(gated.state, turn, input);
  expect(answered.seen.tools).toBe(0);
  return answered.state;
}

/** Slip once, then the guard fires again: the re-ask (asserted), then the model's text reply on it. */
async function reaskThenReply(state: KernelState, input: KernelInput, reply: string, turn: TestTurn = SLIP, guard: ExitProposer = "stall_deliverable") {
  return reaskThenReplyFrom(await slipOnce(state, input, turn, guard), input, reply, guard);
}

/** From a once-slipped state: the guard fires again (re-ask asserted), then the model's text reply on it. */
async function reaskThenReplyFrom(slipped: KernelState, input: KernelInput, reply: string, guard: ExitProposer = "stall_deliverable") {
  expect(refusals(slipped)).toBe(1);
  expect(answerTurnReaskDue(slipped.steps)).toBe(true);
  const reask = await propose(slipped, input, guard);
  expect(reask.decision).toBe("deny-once"); // before the fix: "handoff", run failed
  expect(answerTurnPending(reask.state)).toBe(true);
  const final = await think(reask.state, { text: reply }, input);
  expect(final.seen.tools).toBe(0);
  expect(final.seen.wire).toContain(ANSWER_TURN_REASK_INSTRUCTION);
  return final.state;
}

describe("seam-answer-turn-reask: a tool call on the answer turn is re-asked once", () => {
  it("(a) write landed, the refused call was a declared read: the re-asked text reply ends the run as the answer", async () => {
    const input = inputWith([UPDATE, LIST_READ]);
    const final = await reaskThenReply(renamed(), input, ANSWER);
    expect(final.status).toBe("done");
    expect(String(final.output ?? "")).toContain("Crypto Market Trends Report");
  }, 20000);

  it("(a2) write landed, the refused call is undeclared: re-asked once keeping refused-answer-turn in outstanding; second slip hands off naming the refused call", async () => {
    const input = inputWith([UPDATE, LIST]);
    const slipped = await slipOnce(renamed(), input);
    expect(refusedAnswerTurnWork(slipped, input)).toHaveLength(1);
    const reask = await propose(slipped, input);
    expect(reask.decision).toBe("deny-once");
    expect(answerTurnPending(reask.state)).toBe(true);
    expect(reask.state.steps.at(-1)?.metadata?.exitGate?.outstanding.join("\n")).toContain(`\`${LIST.name}\``);
    const slipped2 = await think(reask.state, SLIP, input);
    const end = await propose(slipped2.state, input);
    expect(end.decision).toBe("handoff");
    expect(end.state.status).not.toBe("done");
    expect(end.state.error ?? "").toContain(`\`${LIST.name}\``);
  }, 20000);

  it("(d) the runtime shape: progressing writes, the answer turn's file-write refused, re-asked once but never false success, second slip hands off", async () => {
    const input = inputWith([WRITE], "Write alpha.md, beta.md, gamma.md, delta.md and epsilon.md, one file per step.");
    const start = landed(
      ["alpha", "beta", "gamma"].map((k) => ({ tool: WRITE.name, args: { path: `./${k}.md`, content: k }, result: `Wrote ./${k}.md` })),
    );
    const writeSlip: TestTurn = { toolCalls: [{ name: WRITE.name, args: { path: "./delta.md", content: "delta" } }] };
    const slipped = await slipOnce(start, input, writeSlip, "low_delta_guard");
    // First slip gets ONE plain-text re-ask with file-write still blocking in outstanding; replying "Done." never succeeds.
    const reask = await propose(slipped, input, "low_delta_guard");
    expect(reask.decision).toBe("deny-once");
    expect(answerTurnPending(reask.state)).toBe(true);
    const doneReply = await think(reask.state, { text: "Done." }, input);
    expect(doneReply.state.status).not.toBe("done");
    // A second slip hands off as failed naming the refused write.
    const slipped2 = await think(reask.state, writeSlip, input);
    const end = await propose(slipped2.state, input, "low_delta_guard");
    expect(end.decision).toBe("handoff");
    expect(end.state.status).toBe("failed");
    expect(end.state.error ?? "").toContain("`file-write` call made on the answer turn did not run");
  }, 20000);

  it("(d-ran) the refused write ran later: it is no longer outstanding", async () => {
    const input = inputWith([WRITE], "write the files");
    const start = landed([{ tool: WRITE.name, args: { path: "./a.md", content: "a" }, result: "Wrote ./a.md" }]);
    const slipped = await slipOnce(start, input, { toolCalls: [{ name: WRITE.name, args: { path: "./b.md", content: "b" } }] });
    const later = {
      ...slipped,
      steps: [
        ...slipped.steps,
        makeStep("action", "file-write", { toolUsed: WRITE.name } as never),
        makeStep("observation", "Wrote ./b.md", { observationResult: { success: true, toolName: WRITE.name } } as never),
      ],
    };
    expect(refusedAnswerTurnWork(slipped, input)).toHaveLength(1);
    expect(refusedAnswerTurnWork(later, input)).toEqual([]);
  }, 20000);

  it("(q) a question, not a change request ('Find the release date'): a refused write is not outstanding, the re-asked answer ends done", async () => {
    const WRITE_TOOL: Schema = { name: "write-tool", description: "write notes", parameters: [{ name: "q", type: "string", description: "q", required: true }] };
    const READ_TOOL: Schema = { ...WRITE_TOOL, name: "read-tool", description: "read the source" };
    const input = inputWith([READ_TOOL, WRITE_TOOL], "Find the release date");
    const start = landed([{ tool: READ_TOOL.name, args: { q: "a" }, result: "The release ships 2026-03-01 per the changelog." }]);
    const writeSlip: TestTurn = { toolCalls: [{ name: WRITE_TOOL.name, args: { q: "one" } }] };
    const slipped = await slipOnce(start, input, writeSlip);
    expect(refusedAnswerTurnWork(slipped, input)).toEqual([]);
    const final = await reaskThenReplyFrom(slipped, input, "The release date is 2026-03-01, per the changelog the read-tool returned. Nothing else was needed for this question.");
    expect(final.status).toBe("done");
  }, 20000);

  it("(n) a Notion-style 'create a page' task: a refused undeclared list call stays outstanding", async () => {
    const CREATE: Schema = { name: "notion-create-pages", description: "create pages", parameters: [{ name: "title", type: "string", description: "title", required: true }] };
    const input = inputWith([CREATE, LIST], "Create a page in Notion called 'Crypto Market Trends Report' with the latest prices.");
    const start = landed([{ tool: CREATE.name, args: { title: "Crypto Market Trends Report" }, result: "Created page 9b1c." }]);
    const slipped = await slipOnce(start, input);
    expect(refusedAnswerTurnWork(slipped, input)).toEqual([
      `the \`${LIST.name}\` call made on the answer turn did not run (tools were withheld), so its action is not done`,
    ]);
    // A declared read is never outstanding, even on a change request.
    expect(refusedAnswerTurnWork(slipped, inputWith([CREATE, LIST_READ], input.task))).toEqual([]);
  }, 20000);

  it("(b) control: a second slip falls back to the existing terminal decision (handoff, failed, nothing invented)", async () => {
    const input = inputWith([UPDATE, LIST_READ]);
    const first = await slipOnce(renamed(), input);
    const second = await slipOnce(first, input);
    expect(refusals(second)).toBe(2);
    expect(answerTurnReaskDue(second.steps)).toBe(false);
    const end = await propose(second, input);
    expect(end.decision).toBe("handoff");
    expect(end.state.status).toBe("failed");
    // The harness never writes the answer: no output, the error names what is outstanding.
    expect(String(end.state.output ?? "")).toBe("");
    expect(end.state.error ?? "").toContain("Outstanding");
  }, 20000);

  it("(c) control: no material (nothing gathered, no draft): the slip is not re-asked, the guard's failure stands", async () => {
    // A question: with nothing gathered, a rename request would be open work (tools kept, no answer turn).
    const input = inputWith([UPDATE, LIST_READ], "What is the Notion page 3f2a called?");
    const first = await slipOnce(makeKernelState({ iteration: 2, llmCalls: 2 }), input);
    const end = await propose(first, input);
    expect(end.decision).toBe("accept");
  }, 20000);

  it("answerTurnReaskDue: only the answer turn's own refused reply counts as a slip", () => {
    const gate = (answerTurnAt?: number) =>
      makeStep("harness_signal", "gate", {
        exitGate: { proposedBy: "stall_deliverable", gateDecision: "deny-once", reason: "r", outstanding: ["write the final answer"], ...(answerTurnAt === undefined ? {} : { answerTurnAt }) },
      });
    const reply = makeStep("thought", "calling a tool");
    const refusal = makeStep("observation", WITHHELD_CALL_REFUSAL, { frameworkInstrumentation: GUARD_OBSERVATION_TAG });
    expect(answerTurnReaskDue([gate(3), reply, refusal])).toBe(true);
    // A deny-once that was not an answer turn: no slip.
    expect(answerTurnReaskDue([gate(), reply, refusal])).toBe(false);
    // The answer turn was answered; a later refusal (another withheld turn) is not its slip.
    expect(answerTurnReaskDue([gate(3), makeStep("thought", "the answer"), makeStep("action", "x"), reply, refusal])).toBe(false);
  });
});
