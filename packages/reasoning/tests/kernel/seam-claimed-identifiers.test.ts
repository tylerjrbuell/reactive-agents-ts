// Run: bun run repo test packages/reasoning/tests/kernel/seam-claimed-identifiers.test.ts
//
// QA R4 lane B: qwen3 reported success with a fabricated messageId
// `peer_1a2b3c4d5e6f7890` and NO tool call, then repeated it on turn 2 although
// the real call returned `peer_8ce637ab97314e61`. An identifier-shaped value the
// answer states must appear in a run source (tool result, task, system prompt,
// carried conversation); otherwise it is an unbacked claim, kind
// "ungrounded-identifier" of `unbackedClaimedActions`. Readers: the exit gate
// (contract-outstanding.ts) and the terminal verifier (check 4f).
//
// Spike (2026-12-24, ~/.reactive-agents/traces, 5,546 runs, 4,708 with an
// output, 158 stating an id-shaped value). Decision rule set before measuring:
// ship only at 0 false positives, else narrow. Grounding = task + tool results
// + ledger + system prompt + non-assistant messages. 9 runs flagged, 5 once the
// ledger (the trace's untruncated tool evidence) counted. Triage: 1 placeholder
// (`0123456789abcdef...` in a sample script: a false positive, so the
// placeholder rule below), 1 run completing 12-char shas from tool results into
// 40-hex shas (fabricated tails), 3 ids found in no recorded source (likely
// fabricated, unprovable offline). After narrowing: 0 known false positives.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { EventBusLive, modelSynthesisDeliverable } from "@reactive-agents/core";
import { unbackedClaimedActions } from "../../src/kernel/capabilities/verify/claimed-actions.js";
import {
  extractIdentifiers,
  identifierGroundingOfRun,
  identifierGroundingText,
  ungroundedIdentifiers,
} from "../../src/kernel/capabilities/verify/claimed-identifiers.js";
import { defaultVerifier } from "../../src/kernel/capabilities/verify/verifier.js";
import { proposeExit } from "../../src/kernel/loop/exit-gate.js";
import { makeStep } from "../../src/kernel/capabilities/sense/step-utils.js";
import { makeObservationResult } from "../../src/kernel/utils/observation-helpers.js";
import { makeKernelInput, makeKernelState } from "../../src/testing/kernel-fixtures.js";
import type { ReasoningStep } from "../../src/types/index.js";

const FAKE = "peer_1a2b3c4d5e6f7890";
const REAL = "peer_8ce637ab97314e61";
const ANSWER = `The status message was delivered to the whole team channel a moment ago. messageId: ${FAKE}`;
const TASK = "Send the status message to the team and give me the message id.";

const observed = (content: string): ReasoningStep =>
  makeStep("observation", content, { observationResult: makeObservationResult("send_message", true, "x", {}) });
const grounding = (steps: ReasoningStep[], extra: Partial<Parameters<typeof identifierGroundingText>[0]> = {}) =>
  identifierGroundingText({ steps, task: TASK, ...extra });

describe("ungrounded identifiers: precision", () => {
  it("flags a fabricated id with no tool call, and when a different real id was returned (the turn-2 case)", () => {
    expect(ungroundedIdentifiers(ANSWER, grounding([]), TASK)).toEqual([FAKE]);
    const real = [observed(`{"ok":true,"messageId":"${REAL}"}`)];
    expect(ungroundedIdentifiers(ANSWER, grounding(real), TASK)).toEqual([FAKE]);
    expect(ungroundedIdentifiers(`messageId: ${REAL}`, grounding(real), TASK)).toEqual([]);
  });

  it("an id in a tool result, the task, the system prompt, carried context or conversation is grounded; case does not matter", () => {
    const text = `ids: ${FAKE}.`;
    expect(ungroundedIdentifiers(text, grounding([observed(`row ${FAKE.toUpperCase()}`)]), TASK)).toEqual([]);
    expect(ungroundedIdentifiers(text, grounding([], { task: `${TASK} Earlier id ${FAKE}` }), TASK)).toEqual([]);
    expect(ungroundedIdentifiers(text, grounding([], { systemPrompt: `Default thread ${FAKE}` }), TASK)).toEqual([]);
    expect(ungroundedIdentifiers(text, grounding([], { priorContext: `Prior: ${FAKE}` }), TASK)).toEqual([]);
    expect(ungroundedIdentifiers(text, grounding([], { initialMessages: [{ role: "assistant", content: `sent ${FAKE}` }] }), TASK)).toEqual([]);
    expect(ungroundedIdentifiers(text, grounding([], { messages: [{ role: "user", content: `use ${FAKE}` }] }), TASK)).toEqual([]);
  });

  it("the model's own earlier words in this run never ground an id", () => {
    const own = grounding([makeStep("thought", ANSWER)], { messages: [{ role: "assistant", content: ANSWER }] });
    expect(ungroundedIdentifiers(ANSWER, own, TASK)).toEqual([FAKE]);
  });

  it("covers UUID, 16+ hex and ULID shapes", () => {
    for (const id of ["7f3c9a1e-5b2d-4e8f-9a6c-1d2e3f4a5b6c", "9f86d081884c7d659a2feaa0c55ad015", "01HZX3Q9V6T8M2K4N7P5R1W0YB"]) {
      expect({ id, n: ungroundedIdentifiers(`The id is ${id}`, "", TASK).length }).toEqual({ id, n: 1 });
    }
  });

  it("never fires on non-identifiers, placeholders, quoted examples, negations, questions or a generate-it task", () => {
    for (const text of [
      "There are 1234567890 rows and the build took 4521 ms (hash abc123).",
      "The word peer_review is a prefix and deadbeef is short hex.",
      "Set it to 0123456789abcdef0123456789abcdef.",
      "Use 00000000-0000-4000-8000-000000000001 as the dummy value.",
      `For example, ids look like ${FAKE}.`,
      `An id such as ${FAKE} is a peer id.`,
      `I could not find ${FAKE} anywhere.`,
      `Is ${FAKE} the right id?`,
    ]) {
      expect({ text, n: ungroundedIdentifiers(text, "", TASK).length }).toEqual({ text, n: 0 });
    }
    expect(ungroundedIdentifiers(`Here you go: ${FAKE}`, "", "Generate a random message id for the test fixture.")).toEqual([]);
  });

  it("is a kind of unbackedClaimedActions, and needs no tool surface; without sources it is not checked", () => {
    const claims = unbackedClaimedActions(ANSWER, [], new Set(), new Set(), [], { grounding: grounding([]), task: TASK });
    expect(claims.map((c) => [c.kind, c.phrase])).toEqual([["ungrounded-identifier", FAKE]]);
    expect(unbackedClaimedActions(ANSWER, [], new Set())).toEqual([]);
  });

  it("identifierGroundingOfRun reads steps, task and thread the same way", () => {
    const state = makeKernelState({ steps: [observed(`id ${REAL}`)], messages: [{ role: "assistant", content: FAKE }] });
    const text = identifierGroundingOfRun(state, makeKernelInput({ task: TASK }));
    expect(text).toContain(REAL);
    expect(text).not.toContain(FAKE);
  });
});

describe("ungrounded identifiers: readers", () => {
  it("the terminal verifier rejects the fabricated id and accepts one a tool returned", () => {
    const verify = (content: string, steps: ReasoningStep[]) =>
      defaultVerifier
        .verify({
          action: "final-answer",
          content,
          actionSuccess: true,
          task: TASK,
          priorSteps: steps,
          terminal: true,
          toolsUsed: new Set(steps.map((s) => s.metadata?.observationResult?.toolName ?? "")),
          availableUserTools: ["send_message"],
        })
        .checks.find((c) => c.name === "output-not-unbacked-action-claim");
    const steps = [observed(`{"messageId":"${REAL}"}`)];
    expect(verify(ANSWER, steps)?.severity).toBe("reject");
    expect(verify(ANSWER, steps)?.reason).toContain(FAKE);
    expect(verify(ANSWER.replace(FAKE, REAL), steps)?.passed).toBe(true);
  });

  const propose = (steps: ReasoningStep[], llmCalls: number, answer = ANSWER) =>
    Effect.runPromise(
      proposeExit({
        state: makeKernelState({ llmCalls, iteration: llmCalls, steps }),
        proposal: {
          proposedBy: "model",
          kind: "soft",
          reason: "final_answer",
          deliverable: modelSynthesisDeliverable({ type: "thought", content: answer, iteration: llmCalls }),
        },
        input: makeKernelInput({ task: TASK }),
        maxIterations: 10,
        taskId: "t",
      }).pipe(Effect.provide(EventBusLive)),
    );

  it("the exit gate denies the fabricated id and names it; the real id is accepted", async () => {
    const real = observed(`{"messageId":"${REAL}"}`);
    const denied = await propose([real, makeStep("thought", ANSWER)], 3);
    expect(denied.decision).toBe("deny");
    expect(denied.state.steps.at(-1)?.metadata?.exitGate?.outstanding.join(" ")).toContain(FAKE);
    const backed = await propose([real, makeStep("thought", "ok")], 4, ANSWER.replace(FAKE, REAL));
    expect(backed.decision).toBe("accept");
  });

  it("a repeated fabricated id ends as a labelled partial, never success", async () => {
    let last = await propose([makeStep("thought", ANSWER)], 3);
    for (let n = 4; n < 9 && last.decision === "deny"; n++) last = await propose([...last.state.steps, makeStep("thought", ANSWER)], n);
    expect(last.decision).toBe("handoff");
    expect(String(last.state.output ?? "")).toContain("Unfinished:");
    expect(last.state.meta.deliverableDecision?.accepted).toBe(false);
  });
});

describe("GH #611: extractIdentifiers and groundedIds filtering on carried assistant turns", () => {
  it("extractIdentifiers scans canonical shapes, skips placeholders, and deduplicates case-insensitively", () => {
    const uuid = "7f3c9a1e-5b2d-4e8f-9a6c-1d2e3f4a5b6c";
    const ulid = "01HZX3Q9V6T8M2K4N7P5R1W0YB";
    const hex = "9f86d081884c7d659a2feaa0c55ad015";
    const text = [
      `Sent ${REAL}, repeated ${REAL.toUpperCase()}`,
      `uuid=${uuid} ulid=${ulid} sha=${hex}`,
      `placeholder=0123456789abcdef0123456789abcdef dummy=00000000-0000-4000-8000-000000000001`,
    ].join("\n");
    expect(extractIdentifiers(text)).toEqual([REAL, uuid, hex, ulid]);
    expect(extractIdentifiers("")).toEqual([]);
  });

  it("carried assistant message with groundedIds: [] does NOT ground a fabricated id on turn 2", () => {
    const g = grounding([], {
      initialMessages: [
        { role: "user", content: TASK, sessionTurn: true },
        { role: "assistant", content: `Delivered with messageId ${FAKE}`, groundedIds: [], sessionTurn: true },
      ],
    });
    expect(ungroundedIdentifiers(`The messageId was ${FAKE}.`, g, TASK)).toEqual([FAKE]);
  });

  it("carried assistant message with groundedIds: [REAL] grounds REAL and rejects FAKE", () => {
    const g = grounding([], {
      initialMessages: [
        { role: "user", content: TASK, sessionTurn: true },
        {
          role: "assistant",
          content: `Sent ${REAL} and hallucinated ${FAKE}`,
          groundedIds: [REAL],
          sessionTurn: true,
        },
      ],
    });
    expect(ungroundedIdentifiers(`Confirmed ${REAL}.`, g, TASK)).toEqual([]);
    expect(ungroundedIdentifiers(`Confirmed ${FAKE}.`, g, TASK)).toEqual([FAKE]);
  });

  it("carried tool_result in initialMessages grounds REAL directly", () => {
    const g = grounding([], {
      initialMessages: [
        { role: "user", content: TASK, sessionTurn: true },
        {
          role: "tool_result",
          toolCallId: "tc_1",
          toolName: "send_message",
          content: `{"ok":true,"messageId":"${REAL}"}`,
          sessionTurn: true,
        },
        { role: "assistant", content: `Sent ${FAKE}`, groundedIds: [], sessionTurn: true },
      ],
    });
    expect(ungroundedIdentifiers(`Confirmed ${REAL}.`, g, TASK)).toEqual([]);
    expect(ungroundedIdentifiers(`Confirmed ${FAKE}.`, g, TASK)).toEqual([FAKE]);
  });

  it("legacy carried assistant message without groundedIds (undefined) keeps existing behavior", () => {
    const g = grounding([], {
      initialMessages: [{ role: "assistant", content: `Legacy carried ${FAKE}` }],
    });
    expect(ungroundedIdentifiers(`Confirmed ${FAKE}.`, g, TASK)).toEqual([]);
  });
});
