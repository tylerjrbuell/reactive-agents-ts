// Run: bun test packages/reasoning/tests/kernel/seam-open-work.test.ts --timeout 20000
//
// The ONE open-work predicate (loop/open-work.ts): the exit gate's answer turn
// (`answerOnly`) and the budget answer turn / lean final turn
// (`toolWorkSettled`) both read it, and the gate's outstanding list carries its
// blocking items. Forced-finish census 2026-12-01
// (wiki/Experiments/2026-12-01-forced-finish-census.md): with a floor-only
// contract (69 of 80 answer-turn runs) `answerOnly` was trivially true, so
// tools were withheld while todo rows were open (18 runs ended success with
// work left), while a requested Notion create had not run (01M8QX2AECZ0V4WW7K6A5YNHNW,
// 01M8QWXED494HFJ79WQFB7EPB8), or mid-way through a series of writes (runtime
// low-delta-guard-misfire).
//
// Pins (zero-token, the census traces' shapes):
//   (a) floor-only contract + an open todo row: no answer turn (tools kept),
//       the row is named to the model, a second guard stop is not success.
//       Todo rows ADVISE (core checklist law, checklist-terminal.ts: rows
//       never decide done-ness): the model's own answer is not denied over one;
//   (b) a requested Notion create, only reads succeeded: open (tools kept);
//       the request names `notion-create-pages` (verb group + object word),
//       so its missing receipt is evidence and blocks (A/B 2026-12-01 F4;
//       before, heuristic: it advised only);
//   (h) the csf-update shape: `create-pages` succeeded in place of the named
//       `update-page`: open (evidence), the model's exit is not accepted,
//       closed once `update-page` succeeds;
//   (c) the low-delta misfire shape, 3 of 5 writes, open todo rows: not an
//       answer turn, the gate's guidance names the remaining rows, a second
//       stop hands off (not success); the runtime task text ("perform the
//       multi-step write work") with a refused 4th write is open too (a series
//       of declared writes, no change verb), and that item blocks (evidence);
//   (d) "Find the release date", a refused write tool, no open rows: nothing
//       open, the run ends done;
//   (e) write landed, todo closed, a read slipped on the answer turn: re-asked
//       once, then done;
//   (f) a write that failed and never succeeded later is open (evidence); one
//       that succeeded on retry is not;
//   (g) one predicate: `toolWorkSettled` agrees with `answerOnly`.
//
// RED-ON-CUT (2026-12-01, each shown then restored): `answerOnly` = no
// non-heuristic contract item (the pre-predicate rule) in exit-gate.ts: (a),
// (b), (c), (c-runtime) fail; the todo loop cut in open-work.ts: (a), (c), (g)
// fail; the failure loop cut: (f) fails; the `series` term cut: (c-runtime) fails;
// the named-write anchor cut (`named` always empty, 2026-12-01 F4): (b), (h) fail.
import { describe, expect, it } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { EventBusLive, harnessSynthesisDeliverable, modelSynthesisDeliverable } from "@reactive-agents/core";
import { LLMService, TestLLMService, type LLMErrors, type StreamEvent, type TestTurn } from "@reactive-agents/llm-provider";
import { handleThinking } from "../../src/kernel/capabilities/reason/think.js";
import { answerTurnPending } from "../../src/kernel/capabilities/reason/answer-turn.js";
import { proposeExit, type ExitProposer } from "../../src/kernel/loop/exit-gate.js";
import { openWork } from "../../src/kernel/loop/open-work.js";
import { toolWorkSettled } from "../../src/kernel/loop/budget-answer-turn.js";
import { recordChecklistItems } from "../../src/kernel/ledger/emit.js";
import { provideTestEnvelope } from "../../src/kernel/envelope/run-envelope.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeKernelContext, makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { KernelInput, KernelMessage, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

type Schema = NonNullable<KernelInput["availableToolSchemas"]>[number];

const SEARCH: Schema = {
  name: "web-search",
  description: "search the web",
  parameters: [{ name: "query", type: "string", description: "query", required: true }],
  mutatesExternalState: false,
  effect: "read",
};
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
/** An unannotated MCP create tool (effect undeclared). */
const CREATE: Schema = { name: "notion-create-pages", description: "create Notion pages", parameters: [{ name: "title", type: "string", description: "title", required: true }] };
const NOTION_SEARCH: Schema = { name: "notion-search", description: "search Notion", parameters: [], mutatesExternalState: false, effect: "read" };

const inputWith = (schemas: readonly Schema[], task: string) =>
  makeKernelInput({ task, availableToolSchemas: [...schemas], allToolSchemas: [...schemas], harness: { budgetAnswerTurn: true } });

type Call = { readonly tool: string; readonly args: Record<string, unknown>; readonly result: string; readonly ok?: boolean };

/** Calls that ran: one assistant call + result per entry (steps and messages). */
function ran(calls: readonly Call[], todo: readonly { id: string; title: string; done?: boolean }[] = []) {
  const messages: KernelMessage[] = [];
  const steps: ReasoningStep[] = [];
  calls.forEach((c, i) => {
    const ok = c.ok !== false;
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: c.tool, arguments: c.args }] });
    messages.push({ role: "tool_result", toolCallId: `c${i}`, toolName: c.tool, content: c.result, ...(ok ? {} : { isError: true }) });
    steps.push(
      makeStep("action", `${c.tool}(${JSON.stringify(c.args)})`, { toolUsed: c.tool } as never),
      makeStep("observation", c.result, { observationResult: { success: ok, toolName: c.tool } } as never),
    );
  });
  const ledger = recordChecklistItems(undefined, [
    ...(todo.length > 0 ? [{ iteration: 1, change: { op: "add" as const, items: todo.map(({ id, title }) => ({ id, title })) } }] : []),
    ...todo.filter((t) => t.done === true).map((t) => ({ iteration: 2, change: { op: "status" as const, id: t.id, status: "completed" as const } })),
  ]);
  return makeKernelState({ messages, steps, ledger, toolsUsed: new Set(calls.map((c) => c.tool)), iteration: 6, llmCalls: 6 });
}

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

const proposeModel = (state: KernelState, input: KernelInput, text: string) =>
  Effect.runPromise(
    proposeExit({
      state,
      proposal: { proposedBy: "model", kind: "soft", reason: "end_turn", deliverable: modelSynthesisDeliverable({ type: "thought", content: text, iteration: state.iteration }) },
      input,
      maxIterations: 17,
      taskId: "t",
    }).pipe(Effect.provide(EventBusLive)),
  );

const lastGate = (s: KernelState) => s.steps.flatMap((x) => (x.metadata?.exitGate ? [x.metadata.exitGate] : [])).at(-1);

/** One real think call (the scripted reply); returns the next state and the tool count on the wire. */
async function think(state: KernelState, turn: TestTurn, input: KernelInput) {
  const seen = { tools: -1 };
  const inner = TestLLMService([turn]);
  const llm = Layer.succeed(
    LLMService,
    LLMService.of({
      ...inner,
      stream: (request) => {
        seen.tools = request.tools?.length ?? 0;
        return inner.stream(request) as Effect.Effect<Stream.Stream<StreamEvent, LLMErrors>, LLMErrors>;
      },
    }),
  );
  const next = await Effect.runPromise(provideTestEnvelope(handleThinking(state, makeKernelContext({ input })).pipe(Effect.provide(llm))));
  return { state: next, seen };
}

const FOUND = "Bitcoin trades at $97,120 and Ethereum at $3,410 per the market search; both rose about 2% today.";

describe("seam-open-work: one predicate decides whether only the answer is left", () => {
  it("(a) floor-only contract + an open todo row: no answer-only finish (tools kept, the row named); the row advises, never blocks", async () => {
    const input = inputWith([SEARCH], "Give me today's crypto prices for BTC and ETH.");
    const state = ran([{ tool: SEARCH.name, args: { query: "btc eth price" }, result: FOUND }], [
      { id: "t1", title: "Search BTC and ETH prices", done: true },
      { id: "t2", title: "Cross-check prices against a second exchange" },
    ]);
    expect(openWork(state, input, "").map((w) => w.source)).toEqual(["todo"]);
    const gated = await propose(state, input);
    expect(gated.decision).toBe("deny-once");
    expect(answerTurnPending(gated.state)).toBe(false); // tools kept: before, the answer turn withheld them
    expect(lastGate(gated.state)?.answerTurnAt).toBeUndefined();
    expect(lastGate(gated.state)?.advisory?.join("\n")).toContain('todo row [t2] "Cross-check prices against a second exchange" is still open');
    expect(lastGate(gated.state)?.outstanding.join("\n")).not.toContain("[t2]");
    // Todo rows are advisory (core checklist law; checklist-terminal.ts): a second guard stop hands
    // off unfinished (not success), but the model's own answer is not denied over the row.
    const end = await propose(gated.state, input);
    expect(end.decision).toBe("handoff");
    expect(end.state.status).toBe("failed");
    const claimed = await proposeModel(gated.state, input, `Done. ${FOUND}`);
    expect(claimed.decision).toBe("accept");
  }, 20000);

  it("(b) a requested Notion create with only reads succeeded: open (tools kept); the named write tool's missing receipt blocks", async () => {
    const task = "Research today's crypto market, then create a new Notion page with the markdown report in it.";
    const input = inputWith([NOTION_SEARCH, CREATE], task);
    const state = ran([{ tool: NOTION_SEARCH.name, args: {}, result: "Found 3 pages in the workspace: Home, Reports, Archive." }]);
    const work = openWork(state, input, "");
    expect(work.length).toBeGreaterThan(0);
    expect(work.every((w) => w.source === "requested-action")).toBe(true);
    // "create a new Notion page" names `notion-create-pages` (verb group + object word): its receipt is
    // the anchor, so the item is evidence and blocks (A/B 2026-12-01 F4); the tool-name item stays advisory.
    const named = work.filter((w) => w.basis === "evidence");
    expect(named.map((w) => w.text).join("\n")).toContain("with `notion-create-pages`: it has not succeeded yet");
    expect(toolWorkSettled(state, input)).toBeUndefined();
    const gated = await propose(state, input);
    expect(gated.decision).toBe("deny-once");
    expect(lastGate(gated.state)?.answerTurnAt).toBeUndefined();
    expect(lastGate(gated.state)?.outstanding.join("\n")).toContain("`notion-create-pages`");
    // Once the create landed, nothing is open.
    const created = ran([
      { tool: NOTION_SEARCH.name, args: {}, result: "Found 3 pages in the workspace: Home, Reports, Archive." },
      { tool: CREATE.name, args: { title: "Crypto report" }, result: "Created page 9b1c." },
    ]);
    expect(openWork(created, input, "")).toEqual([]);
  }, 20000);

  it("(c) the low-delta misfire shape, 3 of 5 writes, open todo rows: no answer turn, the remaining rows are named, the next stop is not success", async () => {
    const input = inputWith([WRITE], "Write the five step files alpha.md to epsilon.md, one file per step.");
    const keys = ["alpha", "beta", "gamma", "delta", "epsilon"];
    const state = ran(
      keys.slice(0, 3).map((k) => ({ tool: WRITE.name, args: { path: `./${k}.md`, content: k }, result: `Wrote ./${k}.md` })),
      keys.map((k, i) => ({ id: `s${i + 1}`, title: `Write ${k}.md`, done: i < 3 })),
    );
    const gated = await propose(state, input, "low_delta_guard");
    expect(gated.decision).toBe("deny-once");
    expect(answerTurnPending(gated.state)).toBe(false);
    const named = lastGate(gated.state)?.advisory?.join("\n") ?? "";
    expect(named).toContain("[s4]");
    expect(named).toContain("[s5]");
    expect(named).not.toContain("[s3]");
    // The guidance the model reads on the (tools-kept) turn names the rows.
    expect(gated.state.pendingGuidance?.qualityGateHint ?? "").toContain("[s4]");
    const end = await propose(gated.state, input, "low_delta_guard");
    expect(end.decision).toBe("handoff");
    expect(end.state.status).toBe("failed");
  }, 20000);

  it("(c-runtime) the runtime task text, no todo rows: a refused 4th write after three landed ones is open", async () => {
    const input = inputWith([WRITE], "TERSE_TRIGGER: perform the multi-step write work, one file per step.");
    const state = ran(["alpha", "beta", "gamma"].map((k) => ({ tool: WRITE.name, args: { path: `./${k}.md`, content: k }, result: `Wrote ./${k}.md` })));
    expect(openWork(state, input, "")).toEqual([]); // nothing open yet: the answer turn is granted
    const gated = await propose(state, input, "low_delta_guard");
    expect(answerTurnPending(gated.state)).toBe(true);
    const writeSlip: TestTurn = { toolCalls: [{ name: WRITE.name, args: { path: "./delta.md", content: "delta" } }] };
    const slipped = await think(gated.state, writeSlip, input);
    expect(slipped.seen.tools).toBe(0);
    expect(openWork(slipped.state, input, "").map((w) => w.source)).toEqual(["refused-answer-turn"]);
    // First slip gets ONE plain-text re-ask while refused-answer-turn stays blocking in outstanding;
    // "Done." is still denied (never false success) and a second slip hands off failed.
    const reask = await propose(slipped.state, input, "low_delta_guard");
    expect(reask.decision).toBe("deny-once");
    const claimed = await proposeModel(reask.state, input, "Done.");
    expect(claimed.decision).toBe("deny");
    const slipped2 = await think(reask.state, writeSlip, input);
    const end = await propose(slipped2.state, input, "low_delta_guard");
    expect(end.decision).toBe("handoff");
    expect(end.state.status).toBe("failed");
  }, 20000);

  it("(d) 'Find the release date', a refused write tool, no open rows: nothing open, ends done", async () => {
    const READ_TOOL: Schema = { name: "read-tool", description: "read the source", parameters: [{ name: "q", type: "string", description: "q", required: true }] };
    const WRITE_TOOL: Schema = { ...READ_TOOL, name: "write-tool", description: "write notes" };
    const input = inputWith([READ_TOOL, WRITE_TOOL], "Find the release date");
    const state = ran([{ tool: READ_TOOL.name, args: { q: "a" }, result: "The release ships 2026-03-01 per the changelog." }]);
    const gated = await propose(state, input);
    expect(answerTurnPending(gated.state)).toBe(true);
    const slipped = await think(gated.state, { toolCalls: [{ name: WRITE_TOOL.name, args: { q: "one" } }] }, input);
    expect(openWork(slipped.state, input, "")).toEqual([]);
    const reask = await propose(slipped.state, input);
    expect(reask.decision).toBe("deny-once");
    expect(answerTurnPending(reask.state)).toBe(true);
    const final = await think(reask.state, { text: "The release date is 2026-03-01, per the changelog the read-tool returned. Nothing else was needed." }, input);
    expect(final.state.status).toBe("done");
  }, 20000);

  it("(e) write landed, todo closed, a read slipped on the answer turn: re-asked once, then done", async () => {
    const UPDATE: Schema = {
      name: "notion-update-page",
      description: "update a Notion page",
      parameters: [{ name: "title", type: "string", description: "new title", required: true }],
      mutatesExternalState: true,
      effect: "write",
    };
    const input = inputWith([UPDATE, NOTION_SEARCH], "Rename the Notion page to 'Crypto Market Trends Report'");
    const state = ran(
      [{ tool: UPDATE.name, args: { title: "Crypto Market Trends Report" }, result: "Page 3f2a updated: title is now 'Crypto Market Trends Report'." }],
      [{ id: "t1", title: "Rename the page", done: true }],
    );
    expect(openWork(state, input, "")).toEqual([]);
    const gated = await propose(state, input);
    expect(answerTurnPending(gated.state)).toBe(true);
    const slipped = await think(gated.state, { toolCalls: [{ name: NOTION_SEARCH.name, args: {} }] }, input);
    expect(openWork(slipped.state, input, "")).toEqual([]);
    const reask = await propose(slipped.state, input);
    expect(reask.decision).toBe("deny-once");
    const final = await think(
      reask.state,
      { text: "Done: the Notion page 3f2a is now titled 'Crypto Market Trends Report'. The rename landed on the first update call, so nothing else was needed." },
      input,
    );
    expect(final.seen.tools).toBe(0);
    expect(final.state.status).toBe("done");
  }, 20000);

  it("(f) a write that failed and never succeeded later is open (evidence); a retried one is not", () => {
    const input = inputWith([WRITE], "Write the report to ./out/report.md.");
    const failed = ran([{ tool: WRITE.name, args: { path: "./out/report.md", content: "r" }, result: "EACCES: permission denied", ok: false }]);
    expect(openWork(failed, input, "").filter((w) => w.source === "failed-write")).toEqual([
      { text: "the `file-write` call failed and no later `file-write` call succeeded, so its action is not done", source: "failed-write", basis: "evidence" },
    ]);
    const retried = ran([
      { tool: WRITE.name, args: { path: "./out/report.md", content: "r" }, result: "EACCES: permission denied", ok: false },
      { tool: WRITE.name, args: { path: "./out/report.md", content: "r" }, result: "Wrote ./out/report.md" },
    ]);
    expect(openWork(retried, input, "")).toEqual([]);
    // A failed read is never owed work.
    const q = inputWith([SEARCH], "What is the BTC price?");
    expect(openWork(ran([{ tool: SEARCH.name, args: { query: "btc" }, result: "timeout", ok: false }]), q, "")).toEqual([]);
  });

  it("(h) csf-update shape: a different write succeeded, the named write never ran: open (evidence), the model's 'done' is not accepted", async () => {
    // A/B 2026-12-01 F4: gpt-4o-mini called `notion-create-pages` with a page title as parent id instead
    // of `notion-update-page`, and the run ended success (9 of 10 false successes).
    const UPDATE: Schema = { name: "notion/notion-update-page", description: "update a Notion page", parameters: [{ name: "page_id", type: "string", description: "id", required: true }] };
    const NS_CREATE: Schema = { ...CREATE, name: "notion/notion-create-pages" };
    const task = "Get the current prices of SOL and ADA, find the Notion page titled 'Portfolio Q4', and update that page by adding a line with both prices.";
    const input = inputWith([NOTION_SEARCH, NS_CREATE, UPDATE], task);
    const substituted = ran([{ tool: NS_CREATE.name, args: { parent: { page_id: "Portfolio Q4" } }, result: "Created page 5c1e." }]);
    const items = openWork(substituted, input, "Done: added the prices.").filter((w) => w.basis === "evidence");
    expect(items.map((w) => w.text)).toEqual([
      'make the requested change ("update that page by adding a line with both prices") with `notion/notion-update-page`: it has not succeeded yet; a different write tool succeeded, which is not the change asked for',
    ]);
    const claimed = await proposeModel(substituted, input, "Done: I added both prices to Portfolio Q4.");
    expect(claimed.decision).not.toBe("accept");
    expect(lastGate(claimed.state)?.outstanding.join("\n")).toContain("`notion/notion-update-page`");
    // The named write landing closes it.
    const updated = ran([
      { tool: NS_CREATE.name, args: { parent: { page_id: "Portfolio Q4" } }, result: "Created page 5c1e." },
      { tool: UPDATE.name, args: { page_id: "1f0c" }, result: "Updated page 1f0c." },
    ]);
    expect(openWork(updated, input, "").filter((w) => w.basis === "evidence")).toEqual([]);
  }, 20000);

  it("(g) one predicate: toolWorkSettled holds exactly when nothing is open", () => {
    const input = inputWith([SEARCH], "Give me today's crypto prices for BTC and ETH.");
    const open = ran([{ tool: SEARCH.name, args: { query: "btc" }, result: FOUND }], [{ id: "t1", title: "Cross-check prices on a second exchange" }]);
    const closed = ran([{ tool: SEARCH.name, args: { query: "btc" }, result: FOUND }], [{ id: "t1", title: "Cross-check prices on a second exchange", done: true }]);
    expect(toolWorkSettled(open, input)).toBeUndefined();
    expect(toolWorkSettled(closed, input)).toBeDefined();
  });
});
