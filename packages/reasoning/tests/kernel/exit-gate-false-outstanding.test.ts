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
const CREATE_PAGES = mcp("notion/notion-create-pages");
const CREATE_DB = mcp("notion/notion-create-database");
const UPDATE_PAGE = mcp("notion/notion-update-page");
const DELETE_PAGES = mcp("notion/notion-delete-pages");
const SCHEMAS = [PRICE, SEARCH, NS_SEARCH, CREATE_PAGES, CREATE_DB, UPDATE_PAGE, DELETE_PAGES];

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

  it("(1) the recorded replay stays an expected block: create-pages does not close a request that names create-database", () => {
    const state = ranCalls(FIRST_THREE);
    expect(evidenceOf(state, input()).join("\n")).toContain("`notion/notion-create-database`");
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
