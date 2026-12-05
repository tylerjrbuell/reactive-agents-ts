// Run: bun test packages/reasoning/tests/kernel/exit-gate-false-outstanding.test.ts --timeout 20000
//
// Trace 01M917YZBDMSW0KR3WE1QF2RVB (task "Now look up BONK and add it to the
// database"): the row was added at the 3rd model call by `create-pages`, then
// the model's correct answer was denied by the exit gate because the request's
// object word ("database") named `create-database`, "a different write tool
// succeeded". Three fixes, each pinned here:
//   (1) a write of the request's own verb group closes the requested change
//       (a write of another group still does not);
//   (2) a harness-made observation (`evidence-grounding-guard`) never counts as
//       an unfinished tool call: the producer tags it `GUARD_OBSERVATION_TAG`;
//   (3) recovery alternates are the same change kind as the failed tool (never
//       a delete for a create); an owed tool that failed twice with different
//       arguments stops being demanded.
//   (4) (trace 01M929DR, 2026-12-05) a word after "to"/"into"/"in" names where
//       the change lands: the named write is the one whose schema keys target
//       it, never the tool that creates it; "a different write tool succeeded"
//       only when a write ran.
//
// RED-ON-CUT (2026-12-04, each shown then restored): `madeKindOfChange` forced
// false in open-work.ts: (1) fails; the tag removed in iterate-early-stop-seam.ts:
// (2) producer fails; the verb-group clause cut in tool-substitution.ts: (3a)
// fails; `owedCallRetriedWithChangedArgs` forced false: (3b) fails.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { EventBusLive, modelSynthesisDeliverable } from "@reactive-agents/core";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import { openWork } from "../../src/kernel/loop/open-work.js";
import { owedTools } from "../../src/kernel/capabilities/comprehend/owed-tools.js";
import { requestedWriteTools } from "../../src/kernel/capabilities/comprehend/requested-write.js";
import { handleDispatcherEarlyStop } from "../../src/kernel/loop/iterate-early-stop-seam.js";
import { canSubstitute } from "../../src/kernel/loop/runner-helpers/tool-substitution.js";
import { GUARD_OBSERVATION_TAG } from "../../src/kernel/state/kernel-constants.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { KernelInput, KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

type Schema = NonNullable<KernelInput["availableToolSchemas"]>[number];

const read = (name: string): Schema => ({ name, description: name, parameters: [], mutatesExternalState: false, effect: "read" });
const mcp = (name: string): Schema => ({ name, description: name, parameters: [{ name: "x", type: "string", description: "x", required: true }] });

const PRICE = read("crypto-price");
const SEARCH = read("web-search");
const NS_SEARCH = read("notion/notion-search");
// The recorded MCP schema's `parent` (traces 01M917YZ, 01M929DR): a page, a
// database or a data source, as a verbatim JSON Schema `anyOf`.
const CREATE_PAGES: Schema = {
  name: "notion/notion-create-pages",
  description: "Creates one or more Notion pages with the specified properties and content.",
  parameters: [
    { name: "pages", type: "array", description: "the pages", required: true },
    {
      name: "parent",
      type: "object",
      description: "where the pages go",
      required: false,
      jsonSchema: {
        anyOf: [
          { type: "object", properties: { page_id: { type: "string" } }, required: ["page_id"] },
          { type: "object", properties: { database_id: { type: "string" } }, required: ["database_id"] },
          { type: "object", properties: { data_source_id: { type: "string" } }, required: ["data_source_id"] },
        ],
      },
    },
  ],
};
const CREATE_DB = mcp("notion/notion-create-database");
const UPDATE_PAGE = mcp("notion/notion-update-page");
const DELETE_PAGES = mcp("notion/notion-delete-pages");
// Undeclared effect: a read by its verb, and a tool whose name has no verb.
const NS_FETCH = mcp("notion/notion-fetch");
const TICKER = mcp("coin-ticker");
const SCHEMAS = [PRICE, SEARCH, NS_SEARCH, CREATE_PAGES, CREATE_DB, UPDATE_PAGE, DELETE_PAGES, NS_FETCH, TICKER];

const TASK = "Now look up BONK and add it to the database";
const input = (task = TASK): KernelInput => makeKernelInput({ task, availableToolSchemas: [...SCHEMAS], allToolSchemas: [...SCHEMAS] });

interface Call { readonly tool: string; readonly args?: Record<string, unknown>; readonly ok?: boolean }

/** One action + observation pair per call, linked by call id (as the kernel records them). */
function ranCalls(calls: readonly Call[], extra: readonly ReasoningStep[] = []): KernelState {
  const steps: ReasoningStep[] = [];
  calls.forEach((c, i) => {
    steps.push(
      makeStep("action", `${c.tool}()`, { toolUsed: c.tool, toolCall: { id: `c${i}`, name: c.tool, arguments: c.args ?? {} } }),
      makeStep("observation", c.ok === false ? "invalid schema" : "ok", {
        toolCallId: `c${i}`,
        observationResult: makeObservationResult(c.tool, c.ok !== false, c.ok === false ? "invalid schema" : "ok"),
      }),
    );
  });
  return makeKernelState({ steps: [...steps, ...extra], toolsUsed: new Set(calls.map((c) => c.tool)), iteration: 4, llmCalls: 4 });
}

/** The adaptive harness ON: the run carries a compiled plan (`state.meta.harnessPlan`). */
const adaptive = (s: KernelState): KernelState => ({
  ...s,
  meta: {
    ...s.meta,
    harnessPlan: { strategy: "reactive", budget: { budgetClass: "standard", maxIterations: 10 }, guard: { scaffoldingLevel: 1 }, toolSurface: "focused", memoryPosture: "off", source: "compiled", rationale: "test" },
  },
});
const NOT_DONE ="I could not create it: the tool rejected two different schemas. Nothing was created.";
const evidenceOf = (s: KernelState, i: KernelInput, output = "Done.") => openWork(s, i, output).filter((w) => w.basis === "evidence").map((w) => w.text);

const proposeModel = (state: KernelState, i: KernelInput, text: string) =>
  Effect.runPromise(
    proposeExit({
      state,
      proposal: { proposedBy: "model", kind: "soft", reason: "end_turn", deliverable: modelSynthesisDeliverable({ type: "thought", content: text, iteration: state.iteration }) },
      input: i,
      maxIterations: 10,
      taskId: "t",
    }).pipe(Effect.provide(EventBusLive)),
  );

const FIRST_THREE: readonly Call[] = [
  { tool: "crypto-price", args: { coins: ["bonk"] } },
  { tool: "web-search", args: { query: "bonk" } },
  { tool: CREATE_PAGES.name, args: { pages: [{ title: "BONK" }] } },
];

describe("exit gate: no false outstanding work", () => {
  // Peer review of d341690b6 (2026-12-04): closing a request on a same-verb-group
  // write is a false completion. The recorded trace 01M917YZ (a correct
  // `create-pages` row, request names the database) cannot pass without also
  // letting the two negatives below pass: its arguments name `data_source`, not
  // `database`, and no name list or server alias is allowed. So the closure is
  // reverted and the trace stays an expected block.
  it("(1) a same-verb-group write on a DIFFERENT object does not close the request: create-database vs create-pages", async () => {
    const i = input("Create the database called Coins");
    const state = ranCalls([{ tool: CREATE_PAGES.name, args: { pages: [{ title: "Coins" }] } }]);
    expect(evidenceOf(state, i).join("\n")).toContain("`notion/notion-create-database`");
    const gate = await proposeModel(state, i, "I created the Coins database.");
    expect(gate.decision).not.toBe("accept");
  }, 20000);

  it("(1) add a comment vs create-issue: the issue write does not close the comment request", () => {
    const COMMENT = mcp("gh/create-comment");
    const ISSUE = mcp("gh/create-issue");
    const schemas = [COMMENT, ISSUE];
    const i = makeKernelInput({ task: "Add a comment to issue 12", availableToolSchemas: [...schemas], allToolSchemas: [...schemas] });
    const state = ranCalls([{ tool: ISSUE.name, args: { title: "x" } }]);
    expect(evidenceOf(state, i).join("\n")).toContain("`gh/create-comment`");
    const done = ranCalls([{ tool: COMMENT.name, args: { issue: 12 } }]);
    expect(evidenceOf(done, i)).toEqual([]);
  });

  // Trace 01M929DR ("Now add bonk to the report and database"): the request
  // named `create-database` from the word "database", the owed pin shipped it
  // alone, and the model searched with discover-tools 7 times until the loop
  // guard stopped the run. A word after "to"/"into"/"in"/"on" names WHERE the
  // change lands, not the thing made: the write that targets it is the one whose
  // schema keys name it (`parent.database_id`), never the tool that creates it.
  // This also settles the replay 01M917YZ the peer review left blocked.
  it("(4) 'add X to the database' names the write whose schema targets the database, not create-database", () => {
    const i = input("Now add bonk to the report and database");
    const owed = owedTools(i).writes.map((t) => t.name);
    expect(owed).toEqual([CREATE_PAGES.name]);
    expect(evidenceOf(ranCalls([]), i).join("\n")).toContain("`notion/notion-create-pages`");
    expect(evidenceOf(ranCalls([]), i).join("\n")).not.toContain("create-database");
  });

  it("(4) the recorded replay 01M917YZ closes: create-pages into the database is the change asked for", () => {
    expect(evidenceOf(ranCalls(FIRST_THREE), input())).toEqual([]);
    // Without the write, it is still demanded.
    expect(evidenceOf(ranCalls(FIRST_THREE.slice(0, 2)), input()).join("\n")).toContain("`notion/notion-create-pages`");
  });

  it("(4) a NEW destination is the thing made: 'save the summary in a new page' still names create-page", () => {
    const pageParent = { name: "parent", type: "object", description: "parent", required: false, jsonSchema: { properties: { page_id: { type: "string" } } } };
    const CREATE_PAGE: Schema = { name: "docs/create-page", description: "Create a page.", parameters: [pageParent] };
    const COMMENT: Schema = { name: "docs/create-comment", description: "Comment on a page.", parameters: [pageParent] };
    expect(requestedWriteTools("Save the summary in a new page", [CREATE_PAGE, COMMENT]).map((t) => t.name)).toEqual([CREATE_PAGE.name]);
    // An existing destination still splits: the comment lands on the page.
    expect(requestedWriteTools("Add the summary to the page", [CREATE_PAGE, COMMENT]).map((t) => t.name)).toEqual([COMMENT.name]);
  });

  it("(4) 'in' destination: 'add a row in the database' names the create that targets a database", () => {
    expect(requestedWriteTools("Add a row in the database", SCHEMAS).map((t) => t.name)).toEqual([CREATE_PAGES.name]);
  });

  it("(4) 'on' destination: 'add a comment on issue 12' names create-comment, not create-issue", () => {
    const COMMENT = mcp("gh/create-comment");
    const ISSUE = mcp("gh/create-issue");
    expect(requestedWriteTools("Add a comment on issue 12", [COMMENT, ISSUE]).map((t) => t.name)).toEqual([COMMENT.name]);
  });

  it("(4) 'send a message to the channel': the sender whose parameters target a channel is owed; the gate blocks until it succeeds", () => {
    const SEND: Schema = {
      name: "chat/send-message",
      description: "Send a message.",
      parameters: [
        { name: "channel", type: "string", description: "channel id", required: true },
        { name: "text", type: "string", description: "body", required: true },
      ],
    };
    const schemas = [SEND, NS_FETCH];
    const i = makeKernelInput({ task: "Send a message to the channel", availableToolSchemas: [...schemas], allToolSchemas: [...schemas] });
    expect(owedTools(i).writes.map((t) => t.name)).toEqual([SEND.name]);
    expect(evidenceOf(ranCalls([{ tool: NS_FETCH.name }]), i).join("\n")).toContain("`chat/send-message`");
    expect(evidenceOf(ranCalls([{ tool: SEND.name }]), i)).toEqual([]);
  });

  it("(4) 'a different write tool succeeded' is said only when a write tool ran", () => {
    const i = input("Create the database called Coins");
    // Reads by verb (`fetch`) and a tool of unknown effect, none declared: no write ran.
    const reads = ranCalls([{ tool: NS_FETCH.name }, { tool: TICKER.name }]);
    const text = evidenceOf(reads, i).join("\n");
    expect(text).toContain("`notion/notion-create-database`");
    expect(text).not.toContain("a different write tool succeeded");
    const wrote = ranCalls([{ tool: CREATE_PAGES.name }]);
    expect(evidenceOf(wrote, i).join("\n")).toContain("a different write tool succeeded");
  });

  it("(1) a write of ANOTHER verb group does not close it: a delete ran, the add did not", () => {
    const state = ranCalls([{ tool: "crypto-price" }, { tool: DELETE_PAGES.name }]);
    expect(evidenceOf(state, input()).join("\n")).toContain("a different write tool succeeded");
  });

  it("(1) update is still not create: 'create a page instead of updating one' stays open", () => {
    const state = ranCalls([{ tool: CREATE_PAGES.name }]);
    expect(evidenceOf(state, input("Find the page 'Portfolio Q4' and update that page with the prices")).join("\n")).toContain(
      "`notion/notion-update-page`",
    );
  });

  it("(2) a harness-made evidence-grounding-guard observation is not an unfinished action", () => {
    const grounding = (extra: Record<string, unknown>) =>
      makeStep("observation", "expanded evidence", { ...extra, observationResult: makeObservationResult("evidence-grounding-guard", false, "expanded evidence") });
    const untagged = ranCalls(FIRST_THREE, [grounding({})]);
    expect(openWork(untagged, input(), "Done.").map((w) => w.text).join("\n")).toContain("evidence-grounding-guard");
    const tagged = ranCalls(FIRST_THREE, [grounding({ frameworkInstrumentation: GUARD_OBSERVATION_TAG })]);
    expect(openWork(tagged, input(), "Done.").map((w) => w.text).join("\n")).not.toContain("evidence-grounding-guard");
  });

  it("(2) the producer tags the observation it records", async () => {
    const stored = makeStep("observation", "preview", { storedKey: "_tool_result_1", observationResult: makeObservationResult("web-search", true, "preview") });
    const state = makeKernelState({ steps: [stored], scratchpad: new Map([["_tool_result_1", "full stored content of the search"]]), iteration: 3 });
    const { state: next, signal } = await Effect.runPromise(
      handleDispatcherEarlyStop({ state, input: input(), effectiveInput: input() }).pipe(Effect.provide(EventBusLive)),
    );
    expect(signal).toBe("continue");
    const guard = next.steps.find((s) => s.metadata?.observationResult?.toolName === "evidence-grounding-guard");
    expect(guard?.metadata?.frameworkInstrumentation).toBe(GUARD_OBSERVATION_TAG);
  });

  it("(3a) a failed create is never recovered by an update or a delete; a create alternate stays", () => {
    expect(canSubstitute(CREATE_DB.name, DELETE_PAGES.name)).toBe(false);
    expect(canSubstitute(CREATE_DB.name, UPDATE_PAGE.name)).toBe(false);
    expect(canSubstitute(DELETE_PAGES.name, CREATE_PAGES.name)).toBe(false);
    expect(canSubstitute(CREATE_DB.name, CREATE_PAGES.name)).toBe(true);
    // reads keep their domain rule
    expect(canSubstitute("notion/notion-search", "notion/notion-list")).toBe(true);
  });

  it("(3a) two write tools with no recognizable verb group never substitute", () => {
    expect(canSubstitute("srv/put-thing", "srv/put-other")).toBe(false);
    expect(canSubstitute("srv/put-thing", "srv/put-thing")).toBe(false);
  });

  it("(3b) the retry relaxation is opt-in: off by default, two failed attempts with different arguments still block", () => {
    const i = input("Create the database called Coins");
    const twice = ranCalls([
      { tool: CREATE_DB.name, args: { schema: "a" }, ok: false },
      { tool: CREATE_DB.name, args: { schema: "b" }, ok: false },
    ]);
    expect(evidenceOf(twice, i).join("\n")).toContain("`notion/notion-create-database`");
    expect(openWork(twice, i, "Done.").filter((w) => w.advisoryBecause === "owed-call-retried")).toEqual([]);
  });

  it("(3b) with the adaptive harness ON: an owed tool that failed twice with different arguments is not demanded; one failure still is", async () => {
    const i = input("Create the database called Coins");
    const once = adaptive(ranCalls([{ tool: CREATE_DB.name, args: { schema: "a" }, ok: false }]));
    expect(evidenceOf(once, i, NOT_DONE).join("\n")).toContain("`notion/notion-create-database`");
    const twice = adaptive(ranCalls([
      { tool: CREATE_DB.name, args: { schema: "a" }, ok: false },
      { tool: CREATE_DB.name, args: { schema: "b" }, ok: false },
    ]));
    expect(evidenceOf(twice, i, NOT_DONE)).toEqual([]);
    const advisory = openWork(twice, i, NOT_DONE).filter((w) => w.advisoryBecause === "owed-call-retried");
    expect(advisory.length).toBeGreaterThan(0);
    // The same arguments twice is a repeat, not a corrected attempt: still demanded.
    const repeat = adaptive(ranCalls([
      { tool: CREATE_DB.name, args: { schema: "a" }, ok: false },
      { tool: CREATE_DB.name, args: { schema: "a" }, ok: false },
    ]));
    expect(evidenceOf(repeat, i, NOT_DONE).join("\n")).toContain("`notion/notion-create-database`");
    // An honest answer that says it was not done is accepted.
    const gate = await proposeModel(twice, i, "I could not create the database: the tool rejected two different schemas. Nothing was created.");
    expect(gate.decision).toBe("accept");
  }, 20000);

  it("(3b) with the adaptive harness ON, a vague or claiming answer is still denied by the claimed-action check", async () => {
    const i = input("Create the database called Coins");
    const twice = adaptive(ranCalls([
      { tool: CREATE_DB.name, args: { schema: "a" }, ok: false },
      { tool: CREATE_DB.name, args: { schema: "b" }, ok: false },
    ]));
    for (const text of ["Done.", "I created the Coins database."]) {
      const gate = await proposeModel(twice, i, text);
      expect(gate.decision).not.toBe("accept");
    }
  }, 20000);
});
