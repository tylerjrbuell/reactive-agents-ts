/**
 * step-projection.test.ts — the dual-emit derivation (Wave C / task C1).
 *
 * The RunLedger is GROWN FROM steps[]: every step writer's new steps derive the
 * matching ledger entry. This pins the step-type → ledger-kind mapping used by
 * the `transitionState` chokepoint so the "steps ≡ legacy AND ledger has
 * corresponding entries" property holds structurally.
 */
import { describe, expect, it } from "bun:test";
import { ulid } from "ulid";
import type { ReasoningStep } from "../../types/index.js";
import type { StepId } from "../../types/step.js";
import { entriesOfKind } from "./run-ledger.js";
import { projectStepsToLedger } from "./step-projection.js";
import { GUARD_OBSERVATION_TAG, TOOL_GATE_ACTOR } from "../state/kernel-constants.js";
import { makeObservationResult } from "../utils/observation-helpers.js";

function step(
  type: ReasoningStep["type"],
  content: string,
  metadata?: ReasoningStep["metadata"],
): ReasoningStep {
  return {
    id: ulid() as StepId,
    type,
    content,
    timestamp: new Date(),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

describe("step-projection — steps[] → ledger dual-emit", () => {
  it("maps action → tool-invocation with toolName/args/ids", () => {
    const s = step("action", 'web-search({"q":"x"})', {
      toolCall: { id: "call_1", name: "web-search", arguments: { q: "x" } },
      toolCallId: "call_1",
    });
    const ledger = projectStepsToLedger([], [s], 2);
    const inv = entriesOfKind(ledger, "tool-invocation");
    expect(inv.length).toBe(1);
    expect(inv[0]?.toolName).toBe("web-search");
    expect(inv[0]?.args).toEqual({ q: "x" });
    expect(inv[0]?.toolCallId).toBe("call_1");
    expect(inv[0]?.stepId).toBe(s.id);
    expect(inv[0]?.iteration).toBe(2);
  });

  it("falls back to parsing the tool name from action content", () => {
    const ledger = projectStepsToLedger([], [step("action", "http-get({...})")], 0);
    expect(entriesOfKind(ledger, "tool-invocation")[0]?.toolName).toBe("http-get");
  });

  it("maps observation → tool-result carrying success/preview/refs", () => {
    const s = step("observation", "the result body", {
      observationResult: {
        success: true,
        toolName: "web-search",
        displayText: "the result body",
        category: "web-search",
        resultKind: "data",
        preserveOnCompaction: false,
        trustLevel: "untrusted",
      },
      storedKey: "_tool_result_1",
      extractedFact: "key fact",
    });
    const ledger = projectStepsToLedger([], [s], 1);
    const res = entriesOfKind(ledger, "tool-result");
    expect(res.length).toBe(1);
    expect(res[0]?.success).toBe(true);
    expect(res[0]?.toolName).toBe("web-search");
    expect(res[0]?.preview).toContain("the result body");
    expect(res[0]?.storedKey).toBe("_tool_result_1");
    expect(res[0]?.extractedFact).toBe("key fact");
  });

  it("emits a per-step verdict when an observation carries verification (audit 01)", () => {
    const s = step("observation", "answer", {
      verification: { verified: false, summary: "ungrounded figure" },
    });
    const ledger = projectStepsToLedger([], [s], 4);
    const verdicts = entriesOfKind(ledger, "verdict");
    expect(verdicts.length).toBe(1);
    expect(verdicts[0]?.verified).toBe(false);
    expect(verdicts[0]?.gate).toBe("per-step");
    expect(verdicts[0]?.reason).toBe("ungrounded figure");
    // the observation ALSO produced its tool-result entry
    expect(entriesOfKind(ledger, "tool-result").length).toBe(1);
  });

  it("maps harness_signal → harness-signal", () => {
    const ledger = projectStepsToLedger([], [step("harness_signal", "⚠️ redirect")], 3);
    const sig = entriesOfKind(ledger, "harness-signal");
    expect(sig.length).toBe(1);
    expect(sig[0]?.signal).toBe("⚠️ redirect");
  });

  it("skips thought/plan/reflection/critique (ledger is the high-value subset)", () => {
    const ledger = projectStepsToLedger(
      [],
      [step("thought", "t"), step("plan", "p"), step("reflection", "r"), step("critique", "c")],
      0,
    );
    expect(ledger.length).toBe(0);
  });

  it("continues seq numbering from the base ledger", () => {
    const base = projectStepsToLedger([], [step("harness_signal", "a")], 0);
    const grown = projectStepsToLedger(base, [step("harness_signal", "b")], 1);
    expect(grown.map((e) => e.seq)).toEqual([0, 1]);
  });

  // A successful call that returned nothing is not evidence for an answer. The
  // tool-result entry is the one place that records it, so the receipt can tell.
  describe("a successful tool result with no content is marked empty", () => {
    const observed = (content: string, success = true, extra: ReasoningStep["metadata"] = {}) =>
      entriesOfKind(
        projectStepsToLedger(
          [],
          [
            step("observation", content, {
              toolCallId: "c1",
              observationResult: makeObservationResult("order-lookup", success, content),
              ...extra,
            }),
          ],
          0,
        ),
        "tool-result",
      )[0];

    it.each(["", "  \n\t "])("blank content %j", (content) => {
      expect(observed(content)?.empty).toBe(true);
    });

    it.each(["null", "[]", "{}", "no matches", "(no output)\n\n[exit code 0]"])(
      "%j is an answer from the tool: the field is absent",
      (content) => {
        const entry = observed(content);
        expect(entry?.success).toBe(true);
        expect(entry !== undefined && "empty" in entry).toBe(false);
      },
    );

    it("absent on an image-only result, whose text view is blank", () => {
      const entry = observed("", true, {
        contentParts: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }],
      });
      expect(entry !== undefined && "empty" in entry).toBe(false);
    });

    it("absent on a failed call, a guard reply and a tool-gate refusal", () => {
      const refusal = {
        intervention: {
          actor: TOOL_GATE_ACTOR,
          authorityClass: "deterministic" as const,
          evidence: "e",
          whatChanged: "refused",
          iter: 0,
        },
      };
      for (const entry of [
        observed("", false),
        observed("", true, { frameworkInstrumentation: GUARD_OBSERVATION_TAG }),
        observed("", true, refusal),
      ]) {
        expect(entry !== undefined && "empty" in entry).toBe(false);
      }
    });
  });

  // ── Wave C.2: a sub-agent's ledger merges through the observation step ──────
  //
  // A spawn-agent observation carries the child's stamped ledger on
  // `metadata.subAgentLedger`. Its entries must merge into the parent's ledger
  // right after the spawn call's own tool-result, seq re-based, with the child's
  // `sub-agent:<name>` provenance intact — so the child's work becomes queryable
  // facts of the PARENT run instead of dying as a summary string.
  describe("sub-agent ledger merge", () => {
    // A child ledger as it crosses: already stamped `sub-agent:worker`, seq'd
    // from 0 (what `mergePassLedger(undefined, …, "sub-agent:worker")` produces).
    const childLedger = [
      { kind: "tool-invocation" as const, seq: 0, iteration: 0, toolName: "file-read", pass: "sub-agent:worker" as const },
      { kind: "tool-result" as const, seq: 1, iteration: 0, toolName: "file-read", success: true, preview: "…", pass: "sub-agent:worker" as const },
    ];

    it("merges the child's entries after the spawn call's tool-result, seq re-based", () => {
      const obs = step("observation", "delegated", {
        toolUsed: "spawn-agent",
        subAgentLedger: childLedger,
      } as ReasoningStep["metadata"]);
      const ledger = projectStepsToLedger([], [obs], 4);

      // The spawn call's own tool-result first, then the two child entries.
      expect(ledger.map((e) => e.kind)).toEqual(["tool-result", "tool-invocation", "tool-result"]);
      // Dense, monotonic in the PARENT's index — the child's own 0,1 are gone.
      expect(ledger.map((e) => e.seq)).toEqual([0, 1, 2]);
      // The child's provenance rode through untouched; the parent's own entry is unstamped.
      expect(ledger[0]?.pass).toBeUndefined();
      expect(ledger[1]?.pass).toBe("sub-agent:worker");
      expect(ledger[2]?.pass).toBe("sub-agent:worker");
    });

    it("re-bases onto a non-empty parent ledger without colliding seqs", () => {
      const parent = projectStepsToLedger([], [step("harness_signal", "start")], 0);
      const obs = step("observation", "delegated", {
        toolUsed: "spawn-agent",
        subAgentLedger: childLedger,
      } as ReasoningStep["metadata"]);
      const grown = projectStepsToLedger(parent, [obs], 1);
      expect(grown.map((e) => e.seq)).toEqual([0, 1, 2, 3]);
    });

    it("is a no-op when the observation carries no sub-agent ledger", () => {
      const obs = step("observation", "ordinary", {
        toolUsed: "http-get",
      } as ReasoningStep["metadata"]);
      const ledger = projectStepsToLedger([], [obs], 0);
      expect(ledger.map((e) => e.kind)).toEqual(["tool-result"]);
    });
  });
});
