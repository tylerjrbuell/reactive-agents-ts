// Run: bun test packages/reasoning/tests/kernel/seam-answer-turn-reask-at-cap.test.ts --timeout 20000
//
// The re-ask of an answer turn that slipped into a tool call must be reachable
// when the slip spent the run's LAST think call. Cortex child runs (mimo-v2.6,
// trace 01M9DWREG652KW2P1MECQPFWBX): 14 web-search calls over 7 iterations of
// maxIterations 8; iteration 7 was the reserved budget answer turn, the model
// called web-search anyway, the call was refused (iteration bumped to 8) and the
// run ended max_iterations with output "": the re-ask path
// (ANSWER_TURN_REASK_INSTRUCTION) was unreachable because no think call was left.
//
// Pins (scripted provider, whole kernel run through the reactive strategy):
//   (a) the budget's answer turn slips, then the one extra re-ask think call
//       (tools withheld, ANSWER_TURN_REASK_INSTRUCTION on the wire) answers: the
//       model's text is the output;
//   (b) both the answer turn and the re-ask slip: exactly one extra call, never
//       a third; the run ends unfinished with the gathered evidence attached;
//   (c) control: the first answer turn answers: no extra think call.
//
// RED-ON-CUT: make `withinLoopBound` (loop/budget-answer-turn.ts) return only
// the plain `iteration < max && llmCalls < max` test (the pre-fix runner bound):
// (a) and (b) fail (4 calls, empty output). The count bound in (b) is held by
// `answerTurnReaskDue` (a second slip is no longer "due"); the `<= maxIterations`
// counter guards are defence in depth and have no test that goes red without them.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { LLMService, TestLLMService, type LLMErrors, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider";
import { executeReactive } from "../../src/strategies/reactive.js";
import { defaultReasoningConfig } from "../../src/types/config.js";
import { succeedingToolLayer } from "../../src/testing/tool-service-mock.js";
import { buildRunEnvelope, provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { ANSWER_TURN_REASK_INSTRUCTION } from "../../src/kernel/capabilities/reason/unresolved-tool-call.js";

const TASK = "Look up the regional sales figures and tell me which region grew fastest.";
const EVIDENCE = "north=+14%; south=+9%; west=+6%";
const ANSWER = "The north region grew fastest last quarter, at 14%, ahead of the south (9%) and the west (6%).";
const PARAMS = [{ name: "q", type: "string", required: true }];
const schema = (name: string) => ({ name, description: `gather ${name} data`, parameters: PARAMS });
const NAMES = ["gather_north", "gather_south", "gather_west", "gather_east", "gather_misc"];
const SLIP: TestTurn = { toolCall: { id: "slip", name: "gather_east", args: { q: "late" } } };

const BUDGET_4 = {
  ...defaultReasoningConfig,
  strategies: {
    ...defaultReasoningConfig.strategies,
    reactive: { ...defaultReasoningConfig.strategies.reactive, maxIterations: 4, maxIterationsExplicit: true },
  },
};

/** Tool-offered calls gather; each tools-withheld call plays `withheld[i]`. Usage grows so the low-delta guard stays quiet. */
function scripted(withheld: readonly TestTurn[]) {
  const tools = TestLLMService(NAMES.map((name, i): TestTurn => ({ toolCall: { id: `g-${i}`, name, args: { q: `q${i}` } } })));
  const answers = TestLLMService([...withheld]);
  const offered: number[] = [];
  const wire: string[] = [];
  const grow = (stream: Stream.Stream<StreamEvent, LLMErrors>, call: number) =>
    Stream.map(stream, (ev): StreamEvent =>
      ev.type === "usage"
        ? { type: "usage", usage: { inputTokens: 1000 * call, outputTokens: 50, totalTokens: 1000 * call + 50, estimatedCost: 0 } }
        : ev,
    );
  const layer = Layer.succeed(
    LLMService,
    LLMService.of({
      ...tools,
      complete: (req) => answers.complete(req),
      stream: (req) => {
        const n = req.tools?.length ?? 0;
        offered.push(n);
        wire.push((req.systemPrompt ?? "") + JSON.stringify(req.messages));
        return (n === 0 ? answers.stream(req) : tools.stream(req)).pipe(Effect.map((s) => grow(s, offered.length)));
      },
    }),
  );
  return { offered, wire, layer };
}

const run = (withheld: readonly TestTurn[]) => {
  const llm = scripted(withheld);
  const schemas = NAMES.map(schema);
  return Effect.runPromise(
    provideTestEnvelope(
      executeReactive({
        taskDescription: TASK,
        taskType: "research",
        memoryContext: "",
        availableTools: schemas.map((s) => s.name),
        availableToolSchemas: schemas,
        config: BUDGET_4,
      } as never).pipe(Effect.provide(Layer.merge(llm.layer, succeedingToolLayer({ finding: EVIDENCE }, PARAMS)))),
      buildRunEnvelope({ harness: { budgetAnswerTurn: true } }),
    ),
  ).then((result) => ({ result, offered: llm.offered, wire: llm.wire }));
};

describe("seam-answer-turn-reask-at-cap: a slip on the budget's last think call is re-asked once", () => {
  it("(a) slip, then the one extra re-ask call answers in plain text", async () => {
    const { result, offered, wire } = await run([SLIP, { text: ANSWER }]);
    expect(offered).toEqual([offered[0]!, offered[1]!, offered[2]!, 0, 0]);
    expect(offered.slice(0, 3).every((n) => n > 0)).toBe(true);
    expect(wire[4]).toContain(ANSWER_TURN_REASK_INSTRUCTION);
    expect(wire[3]).not.toContain(ANSWER_TURN_REASK_INSTRUCTION);
    expect(String(result.output ?? "")).toContain(ANSWER);
    expect(["completed", "partial"]).toContain(result.status);
  }, 20000);

  it("(b) slip twice: exactly one extra call, the run ends unfinished with the evidence", async () => {
    const { result, offered } = await run([SLIP, SLIP, { text: ANSWER }]);
    expect(offered.length).toBe(5);
    expect(offered.slice(3)).toEqual([0, 0]);
    expect(result.status).toBe("failed");
    expect(String(result.output ?? "")).not.toContain(ANSWER);
    const extensions = (result.metadata as { extensions?: { unfinishedEvidence?: readonly { content: string }[] } }).extensions;
    expect(JSON.stringify(extensions?.unfinishedEvidence ?? result.metadata)).toContain(EVIDENCE);
  }, 20000);

  it("(c) control: the first answer turn answers, no extra think call", async () => {
    const { result, offered } = await run([{ text: ANSWER }]);
    expect(offered.length).toBe(4);
    expect(offered.at(-1)).toBe(0);
    expect(String(result.output ?? "")).toContain(ANSWER);
  }, 20000);
});
