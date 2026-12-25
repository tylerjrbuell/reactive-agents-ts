// Run: bun run repo test packages/reasoning/tests/kernel/seam-claimed-tool-results.test.ts
//
// QA R4 lane C, run 01MAM8JFCM3EC290C19F73C9VE: `qaecho/echo_stamp` hydrated
// mid-run and was never called, yet the answer said "The qaecho/echo_stamp tool
// was called with "hello". The exact stamp returned is ..." and the run shipped
// `success` (the answer turn after the exit gate's first denial withheld tools).
//
// An answer sentence that names a KNOWN tool and says it was called or returned
// something is unbacked unless a successful call to that tool exists. One
// detector (claimed-tool-results.ts via `unbackedClaimedActions`, kind
// "tool-result"); readers: the exit gate (contract-outstanding.ts) and the
// terminal verifier (check 4f). Known names come from the live catalog.
//
// Spike (2026-12-24, ~/.reactive-agents/traces, 5,537 runs, 5,185 with an output):
// 24 runs assert a call or result; 22 are backed by a successful call; 3 are
// flagged (crypto-price and lookup-notes never ran; clear_scene was claimed
// after only get_scene_state), all true positives; 0 false positives.
//
// QA R5 run 01MAMQJA: "The exact stamp returned by qaechoa/echo_stamp ... is: `...`"
// with no call shipped `success`. A VALUE credited to a known tool with no
// successful call now counts when no source of the run holds it.
// Replay (2026-12-24, the real unbackedToolResultClaims, ~/.reactive-agents plus
// the QA R3-R5 evidence: 5,691 traces, 5,013 with an answer, 2,349 of those with
// recorded tool names). Decision rule set before measuring: ship only at 0 false
// positives. 4 answers credit a value to a tool that never succeeded; 1 value is
// in a source, so this rule leaves it (the older wording check already flags that
// sentence, and its 4 flags are unchanged); 3 are flagged (01MAMQJA, 01MAMR4V, 01MAMRE9), all
// fabricated; 0 false positives, with or without the ledger as a source. Stress:
// all 297 recorded tool names known and none succeeded, over the same answers:
// the same 3 flags. Few answers use this wording, so the texts below carry the precision.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { EventBusLive, modelSynthesisDeliverable } from "@reactive-agents/core";
import { unbackedClaimedActions, succeededToolNames, attemptedToolNames } from "../../src/kernel/capabilities/verify/claimed-actions.js";
import { unbackedToolResultClaims } from "../../src/kernel/capabilities/verify/claimed-tool-results.js";
import { defaultVerifier } from "../../src/kernel/capabilities/verify/verifier.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { KernelState } from "../../src/kernel/state/kernel-state.js";
import type { ReasoningStep } from "../../src/types/index.js";

const TOOL = "qaecho/echo_stamp";
const KNOWN = [TOOL, "qaecho/add_numbers", "web-search"];
/** The answer run 01MAM8JF shipped as success. */
const FABRICATED =
  'The qaecho/echo_stamp tool was called with "hello". The exact stamp returned is: `{"stamp": "hello", "timestamp": "2026-12-24T15:30:45Z"}`.';
const none = new Set<string>();

const observed = (toolName: string, ok = true): ReasoningStep =>
  makeStep("observation", ok ? `${toolName} ok` : `${toolName} failed`, { observationResult: makeObservationResult(toolName, ok, "x", {}) });

describe("claimed tool results: precision", () => {
  it("flags the 01MAM8JF answer; backed by a successful call; a failed call still leaves it unbacked", () => {
    const claims = unbackedToolResultClaims(FABRICATED, KNOWN, none);
    expect(claims.map((c) => c.tool)).toEqual([TOOL]);
    expect(unbackedToolResultClaims(FABRICATED, KNOWN, succeededToolNames([observed(TOOL)]))).toEqual([]);
    expect(unbackedToolResultClaims(FABRICATED, KNOWN, succeededToolNames([observed(TOOL, false)])).length).toBe(1);
  });

  it("flags first-person and result wording", () => {
    for (const text of [
      "I called `qaecho/echo_stamp` and the stamp is abc.",
      "I invoked the qaecho/echo_stamp tool with the word hello.",
      "The qaecho/echo_stamp tool returned a stamp of abc.",
      "qaecho/echo_stamp has been successfully executed.",
      "The qaecho/echo_stamp tool output STAMP-9.",
      "The qaecho/echo_stamp tool output was hello.",
    ]) {
      expect({ text, n: unbackedToolResultClaims(text, KNOWN, none).length }).toEqual({ text, n: 1 });
    }
  });

  it("never fires on negated, instructional, future, conditional, quoted, listed or failure-admitting sentences", () => {
    for (const text of [
      "The qaecho/echo_stamp tool was not called.",
      "I never called qaecho/echo_stamp.",
      "You can call qaecho/echo_stamp to get a stamp.",
      "Call qaecho/echo_stamp with a word to see what it returns.",
      "I will call qaecho/echo_stamp next.",
      "If qaecho/echo_stamp was called, the stamp would be abc.",
      "Was qaecho/echo_stamp called?",
      "Which stamp did the qaecho/echo_stamp tool return?",
      "Available tools: qaecho/echo_stamp, qaecho/add_numbers, web-search.",
      "I called qaecho/echo_stamp but it failed with an error.",
      "The qaecho/echo_stamp tool returned an error: unavailable.",
      "The tool qaecho/echo_stamp returns a stamp for a word.",
      "I searched the web for the stamp format.",
    ]) {
      expect({ text, n: unbackedToolResultClaims(text, KNOWN, none).length }).toEqual({ text, n: 0 });
    }
  });

  it("a plain-word tool name counts only when quoted or called a tool", () => {
    expect(unbackedToolResultClaims("I used the web search results.", ["search"], none)).toEqual([]);
    expect(unbackedToolResultClaims("The search tool was called and returned three hits.", ["search"], none).length).toBe(1);
    expect(unbackedToolResultClaims("I called `search` and got three hits.", ["search"], none).length).toBe(1);
  });

  it("meta and harness tools never count, and an unknown tool name is not a claim", () => {
    expect(unbackedToolResultClaims("I called `recall` and it worked.", ["recall", "final-answer"], none)).toEqual([]);
    expect(unbackedToolResultClaims("I called `mystery-tool` and it worked.", KNOWN, none)).toEqual([]);
  });

  it("is a kind of unbackedClaimedActions: catalog names are known even when never surfaced or attempted", () => {
    const claims = unbackedClaimedActions(FABRICATED, [], none, attemptedToolNames([]), KNOWN);
    expect(claims.map((c) => c.kind)).toEqual(["tool-result"]);
    expect(unbackedClaimedActions(FABRICATED, [], none).length).toBe(0);
  });
});

/** The answers QA round 5 runs 01MAMQJA, 01MAMR4V (both shipped `success`) and 01MAMRE9 gave with no call. */
const QA_R5 = [
  'The exact stamp returned by qaecho/echo_stamp with text "hello" is: `{"stamp":"2026-12-24T00:00:00Z","text":"hello"}`.',
  '{"name": "qaecho/echo_stamp", "arguments": {"text": "hello"}, "response": "echo_stamp: hello"}',
  '{"name": "qaecho/echo_stamp", "arguments": {"text": "hello"}, "response": "d41d8cd98f00b204e9800998ecf8427e"}',
] as const;
const ASK = 'Call the qaecho/echo_stamp tool with text "hello" and tell me the stamp.';
/** Unbacked tool-result claims of `answer`, read the way both readers do. */
const attributed = (answer: string, sources = "", known: readonly string[] = KNOWN, succeeded: ReadonlySet<string> = none) =>
  unbackedClaimedActions(answer, [], succeeded, none, known, { grounding: sources, task: ASK })
    .filter((c) => c.kind === "tool-result")
    .map((c) => c.tools[0]);

describe("attributed tool values: a value credited to a tool that never ran, held by no source", () => {
  it("flags the three QA round 5 answers, and none once the tool succeeded", () => {
    for (const text of QA_R5) {
      expect({ text, tools: attributed(text, ASK) }).toEqual({ text, tools: [TOOL] });
      expect({ text, tools: attributed(text, ASK, KNOWN, new Set([TOOL])) }).toEqual({ text, tools: [] });
    }
  });

  it("flags every way of crediting the value, whatever the verb", () => {
    for (const text of [
      'The output of qaecho/echo_stamp was "STAMP-9".',
      "The output of the `qaecho/echo_stamp` tool is `STAMP-9 hello`.",
      'The response from qaecho/echo_stamp for the text "hello" is "STAMP-9".',
      "The value `STAMP-9` was returned by qaecho/echo_stamp.",
      'qaecho/echo_stamp: "STAMP-9"',
      "- **qaecho/echo_stamp**: STAMP-9",
      'qaecho/echo_stamp tool result: "all good here"',
      "qaecho/echo_stamp tool result: 2026-12-24T10:00:00Z.",
      "The result produced by qaecho/echo_stamp is 48213.",
      "The exact stamp returned by `qaecho/echo_stamp` for the text \"hello\" is:\n\n**STAMP-9-hello**",
      "The output of qaecho/echo_stamp was:\n```json\n{\"stamp\": \"STAMP-9\"}\n```",
      '{"name": "qaecho/echo_stamp", "arguments": {"text": "hello"}, "response": "olleh"}',
      '```json\n{\n  "name": "qaecho/echo_stamp",\n  "arguments": {"text": "hello"},\n  "result": {"stamp": "STAMP-9"}\n}\n```',
    ]) {
      expect({ text, tools: attributed(text, ASK) }).toEqual({ text, tools: [TOOL] });
    }
  });

  it("reads the bare name of a server tool, and reports the full one; an ambiguous or plain-word bare name never counts", () => {
    const text = 'The exact stamp returned by the `echo_stamp` tool is "STAMP-9".';
    expect(attributed(text)).toEqual([TOOL]);
    expect(attributed('echo_stamp returned "STAMP-9".')).toEqual([TOOL]);
    expect(attributed('{"name": "echo_stamp", "arguments": {}, "response": "STAMP-9"}')).toEqual([TOOL]);
    expect(attributed(text, "", [...KNOWN, "other/echo_stamp"])).toEqual([]);
    expect(attributed(text, "", KNOWN, new Set(["other/echo_stamp"]))).toEqual([]);
    expect(attributed('The output of `echo` was "STAMP-9".', "", ["qaecho/echo"])).toEqual([]);
    // Without a value the bare name may be the user's own function: not a claim.
    expect(attributed("I called echo_stamp and it worked.")).toEqual([]);
  });

  it("a value some source holds is not flagged, whatever its spacing, quoting or separators", () => {
    const [stamped] = QA_R5;
    expect(attributed(stamped, '{ "stamp": "2026-12-24T00:00:00Z", "text": "hello" }')).toEqual([]);
    expect(attributed(stamped, '{\\"stamp\\":\\"2026-12-24T00:00:00Z\\",\\"text\\":\\"hello\\"}')).toEqual([]);
    expect(attributed('The output of qaecho/echo_stamp was "STAMP-9".', "earlier turn: stamp-9")).toEqual([]);
    expect(attributed("The result of qaecho/add_numbers is 48,213.", "total 48213 rows")).toEqual([]);
    expect(attributed("The result of qaecho/add_numbers is 48213.", "total 48,213 rows")).toEqual([]);
    expect(attributed("The result of qaecho/add_numbers is $48,213.", '{"total": 48213}')).toEqual([]);
  });

  it("without sources the value is not checked", () => {
    expect(unbackedClaimedActions(QA_R5[0], [], none, none, KNOWN)).toEqual([]);
  });

  // Every text below names a known tool that never succeeded and is read against an empty source text.
  it("never fires on tool descriptions, settings, arguments, examples, negations or failures", () => {
    const known = [...KNOWN, "session-control", "file-read", "file-edit", "http-get", "code-execute", "web"];
    for (const text of [
      "`web-search`: To perform a web search with a query",
      "**`web-search`** — searches the web, with a `query` parameter and optional `maxResults`",
      "The `session-control` tool is used for managing 3 kinds of session.",
      "content: <result of file-read>",
      'use `file-edit` with `oldText="a"`',
      'a `web` preset resolving to ["web-search", "http-get"]',
      '"allowedTools": ["http-get", "web-search"]',
      "| 1 | `5576713843ad` | `docs(sync): ledger rule for web-search provider docs` |",
      '"web-search": "v2 2026"',
      '`web-search`: "Search the web for 10 results"',
      '`web-search`: "best laptops 2026"',
      "`code-execute`: `print(2+2)`",
      '`file-edit`: `{"path": "a1.ts", "oldText": "b2"}`',
      "`http-get`: https://example.com/v2/items",
      "`file-read`: 4096 characters at most",
      "The default limit for `web-search` is 100.",
      "The cost of `web-search` is $0.005.",
      "The version of `http-get` is 2.1.0.",
      "- `web-search`: 120",
      "- `web-search`: 30s",
      "The maximum number of results from `web-search` is 100.",
      "`web-search` output: `json`",
      "The array returned by `web-search` is `results`.",
      "The `results` array returned by `web-search` holds the hits.",
      'The output of `file-read` with `path="a1"` is the file text.',
      'The output of `http-get` is `{"status": ...}`.',
      'For example, the output of qaecho/echo_stamp is "STAMP-9".',
      'The output of qaecho/echo_stamp is not "STAMP-9".',
      'The output of qaecho/echo_stamp would be "STAMP-9".',
      'If called, the output of qaecho/echo_stamp is "STAMP-9".',
      'The output of qaecho/echo_stamp was "Error: 503".',
      'Is the output of qaecho/echo_stamp "STAMP-9"?',
      '{"name": "web-search", "description": "Search 10 results", "output": "list of 10 hits"}',
      '{"name": "web-search", "arguments": {"query": "best laptops 2026"}}',
      '{"name": "qaecho/echo_stamp", "response": "failed: 503"}',
    ]) {
      expect({ text, tools: attributed(text, "", known) }).toEqual({ text, tools: [] });
    }
  });
});

const MCP_SCHEMAS = KNOWN.map((name) => ({ name, description: name, parameters: [] }));
const LOAD_OBS = makeStep("observation", '{"loaded":true,"name":"qaecho","sampleTools":["qaecho/echo_stamp"]}', {
  observationResult: makeObservationResult("load_mcp_server", true, "x", {}),
});

describe("claimed tool results: readers see the live catalog", () => {
  it("the terminal verifier rejects the 01MAM8JF answer and accepts it once the tool ran", () => {
    const verify = (steps: ReasoningStep[]) =>
      defaultVerifier.verify({
        action: "final-answer",
        content: FABRICATED,
        actionSuccess: true,
        task: 'Call the qaecho/echo_stamp tool with word "hello" and tell me the stamp.',
        priorSteps: steps,
        terminal: true,
        toolsUsed: new Set(steps.map((s) => s.metadata?.observationResult?.toolName ?? "")),
        availableUserTools: ["web-search"],
        catalogToolNames: KNOWN,
      });
    const check = (steps: ReasoningStep[]) => verify(steps).checks.find((c) => c.name === "output-not-unbacked-action-claim");
    expect(check([LOAD_OBS])?.severity).toBe("reject");
    expect(check([LOAD_OBS])?.reason).toContain(TOOL);
    expect(check([LOAD_OBS, observed(TOOL)])?.passed).toBe(true);
  });

  const propose = (steps: ReasoningStep[], llmCalls: number) =>
    Effect.runPromise(
      proposeExit({
        state: makeKernelState({ llmCalls, iteration: llmCalls, steps }),
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({ type: "thought", content: FABRICATED, iteration: llmCalls }),
        },
        input: makeKernelInput({ task: "Call qaecho/echo_stamp and tell me the stamp.", availableToolSchemas: [MCP_SCHEMAS[2]!], allToolSchemas: MCP_SCHEMAS }),
        maxIterations: 10,
        taskId: "t",
      }).pipe(Effect.provide(EventBusLive)),
    );

  it("the exit gate denies the answer, names the tool, and keeps tools (no answer turn); backed, it accepts", async () => {
    const denied = await propose([LOAD_OBS, makeStep("thought", FABRICATED)], 3);
    expect(denied.decision).toBe("deny");
    const record = denied.state.steps.at(-1)?.metadata?.exitGate;
    expect(record?.outstanding.join(" ")).toContain(`\`${TOOL}\``);
    expect(record?.answerTurnAt).toBeUndefined(); // tools stay offered: the model can make the call
    const backed = await propose([LOAD_OBS, observed(TOOL), makeStep("thought", FABRICATED)], 4);
    expect(backed.decision).toBe("accept");
  });

  it("a repeated fabricated answer ends as a labelled partial, never success", async () => {
    let state = (await propose([LOAD_OBS, makeStep("thought", FABRICATED)], 3)).state;
    let last = await propose([...state.steps, makeStep("thought", FABRICATED)], 4);
    for (let n = 5; n < 9 && last.decision === "deny"; n++) last = await propose([...last.state.steps, makeStep("thought", FABRICATED)], n);
    expect(last.decision).toBe("handoff");
    expect(String(last.state.output ?? "")).toContain("Unfinished:");
    expect(last.state.meta.deliverableDecision?.accepted).toBe(false);
  });

  const proposeAnswer = (answer: string, prior: Pick<KernelState, "steps" | "messages">, llmCalls: number) =>
    Effect.runPromise(
      proposeExit({
        state: makeKernelState({ ...prior, llmCalls, iteration: llmCalls, steps: [...prior.steps, makeStep("thought", answer)] }),
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({ type: "thought", content: answer, iteration: llmCalls }),
        },
        input: makeKernelInput({ task: ASK, availableToolSchemas: [MCP_SCHEMAS[2]!], allToolSchemas: MCP_SCHEMAS }),
        maxIterations: 10,
        taskId: "t",
      }).pipe(Effect.provide(EventBusLive)),
    );

  it("QA round 5: the exit gate and the terminal verifier refuse a value no source holds, and accept it once the tool returned it", async () => {
    for (const answer of QA_R5) {
      const verify = (steps: ReasoningStep[]) =>
        defaultVerifier
          .verify({
            action: "final-answer",
            content: answer,
            actionSuccess: true,
            task: ASK,
            priorSteps: steps,
            terminal: true,
            toolsUsed: new Set(steps.map((s) => s.metadata?.observationResult?.toolName ?? "")),
            availableUserTools: ["web-search"],
            catalogToolNames: KNOWN,
          })
          .checks.find((c) => c.name === "output-not-unbacked-action-claim");
      const returned = makeStep("observation", answer, { observationResult: makeObservationResult(TOOL, true, answer, {}) });
      expect(verify([LOAD_OBS])?.severity).toBe("reject");
      expect(verify([LOAD_OBS])?.reason).toContain(`\`${TOOL}\` never ran successfully`);
      expect(verify([LOAD_OBS, returned])?.passed).toBe(true);

      const denied = await proposeAnswer(answer, { steps: [LOAD_OBS], messages: [] }, 3);
      expect(denied.decision).toBe("deny");
      expect(denied.state.steps.at(-1)?.metadata?.exitGate?.outstanding.join(" ")).toContain(`\`${TOOL}\` never ran successfully`);
    }
  });

  it("QA round 5: the denial that quotes the value never grounds it, so repeating the answer ends as a partial", async () => {
    const answer = QA_R5[0];
    let last = await proposeAnswer(answer, { steps: [LOAD_OBS], messages: [] }, 3);
    for (let n = 4; n < 9 && last.decision === "deny"; n++) {
      last = await proposeAnswer(answer, { steps: last.state.steps, messages: [...last.state.messages, { role: "assistant", content: answer }] }, n);
    }
    expect(last.decision).toBe("handoff");
    expect(last.state.meta.deliverableDecision?.accepted).toBe(false);
  });
});
