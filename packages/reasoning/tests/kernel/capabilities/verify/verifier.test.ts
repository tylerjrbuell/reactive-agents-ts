// Run: bun test packages/reasoning/tests/kernel/capabilities/verify/verifier.test.ts --timeout 15000
//
// Unit tests for the Verifier service (Sprint 3.2). Pins the contract
// by which every effector output flows through verify(). Future sprints
// (Arbitrator in S3.3, Reflection in S3.4) consume the VerificationResult
// — these tests ensure that consumption is on a stable surface.

import { describe, it, expect } from "bun:test";
import {
  defaultVerifier,
  contextFromObservation,
  humanizeVerifierFailure,
  terminalVerdictLogMessage,
  type VerificationContext,
  type VerificationResult,
  type Verifier,
} from "../../../../src/kernel/capabilities/verify/verifier.js";
import type { ReasoningStep } from "../../../../src/types/index.js";
import type { ObservationResult } from "../../../../src/types/observation.js";
import { makeObservationResult } from "../../../../src/kernel/utils/observation-helpers.js";

const baseCtx: VerificationContext = {
  action: "web-search",
  content: "result content",
  actionSuccess: true,
  task: "find the answer",
  priorSteps: [],
};

describe("defaultVerifier — basic contract", () => {
  it("returns verified=true when action succeeds with content", () => {
    const r = defaultVerifier.verify(baseCtx);
    expect(r.verified).toBe(true);
    expect(r.action).toBe("web-search");
    expect(r.checks.length).toBeGreaterThanOrEqual(2);
  });

  it("returns verified=false when actionSuccess is false", () => {
    const r = defaultVerifier.verify({ ...baseCtx, actionSuccess: false });
    expect(r.verified).toBe(false);
    const failed = r.checks.find((c) => c.name === "action-success");
    expect(failed?.passed).toBe(false);
    expect(failed?.reason).toContain("success=false");
  });

  it("flags empty content as failed non-empty-content check", () => {
    const r = defaultVerifier.verify({ ...baseCtx, content: "" });
    expect(r.verified).toBe(false);
    const empty = r.checks.find((c) => c.name === "non-empty-content");
    expect(empty?.passed).toBe(false);
  });

  it("flags whitespace-only content as empty (trim semantics)", () => {
    const r = defaultVerifier.verify({ ...baseCtx, content: "   \n\t  " });
    expect(r.verified).toBe(false);
    expect(r.checks.find((c) => c.name === "non-empty-content")?.passed).toBe(false);
  });

  it("preserves the action in result.action for trace correlation", () => {
    const r = defaultVerifier.verify({ ...baseCtx, action: "custom-tool" });
    expect(r.action).toBe("custom-tool");
  });

  it("summary names the failed check when verification fails", () => {
    const r = defaultVerifier.verify({ ...baseCtx, actionSuccess: false });
    expect(r.summary).toContain("action-success");
  });

  it("summary reports check count when all passed", () => {
    const r = defaultVerifier.verify(baseCtx);
    expect(r.summary).toMatch(/\d+ checks? passed/);
  });
});

describe("defaultVerifier — non-terminal vs terminal checks", () => {
  it("non-terminal actions only run action-success + non-empty-content", () => {
    const r = defaultVerifier.verify({ ...baseCtx, terminal: false });
    const names = r.checks.map((c) => c.name);
    expect(names).toContain("action-success");
    expect(names).toContain("non-empty-content");
    expect(names).not.toContain("required-tools-satisfied");
    expect(names).not.toContain("completion-claim");
    expect(names).not.toContain("evidence-grounded");
  });

  it("does NOT add required-tools-satisfied — that check moved to runner §8 for delegation awareness", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      requiredTools: ["web-search"],
      toolsUsed: new Set(["web-search"]),
    });
    // The verifier's flat requiredTools.filter check lacked sub-agent-delegation
    // awareness (where a child kernel's tool call satisfies the parent's
    // requirement). That logic now lives in runner.ts post-loop check.
    // The verifier focuses on output-quality signals (agent-took-action,
    // scaffold-leak, completion-claim).
    expect(r.checks.find((c) => c.name === "required-tools-satisfied")).toBeUndefined();
  });

  it("a todo-only run is not grounded work: agent-took-action rejects", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      requiredTools: ["web-search"],
      toolsUsed: new Set(["todo"]),
    });
    const check = r.checks.find((c) => c.name === "agent-took-action");
    expect(check?.passed).toBe(false);
  });

  it("terminal actions skip required-tools check when no requiredTools given", () => {
    const r = defaultVerifier.verify({ ...baseCtx, terminal: true });
    expect(r.checks.find((c) => c.name === "required-tools-satisfied")).toBeUndefined();
  });

  it("terminal actions add completion-claim as informational (always passes)", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      content: "SATISFIED: the task is complete",
    });
    const check = r.checks.find((c) => c.name === "completion-claim");
    expect(check?.passed).toBe(true);
    expect(check?.reason).toBeUndefined();
  });

  it("terminal actions note absence of completion-claim as informational only", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      content: "Here is the answer.",
    });
    const check = r.checks.find((c) => c.name === "completion-claim");
    expect(check?.passed).toBe(true); // informational, never fails
    expect(check?.reason).toContain("informational");
  });

  it("terminal actions skip evidence-grounded when no priorSteps", () => {
    const r = defaultVerifier.verify({ ...baseCtx, terminal: true });
    expect(r.checks.find((c) => c.name === "evidence-grounded")).toBeUndefined();
  });

  it("terminal-only checks short-circuit when action-success failed", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      actionSuccess: false,
      requiredTools: ["web-search"],
    });
    // Only action-success + non-empty-content should run; terminal checks
    // short-circuit because action itself failed.
    expect(r.checks.find((c) => c.name === "required-tools-satisfied")).toBeUndefined();
    expect(r.checks.find((c) => c.name === "completion-claim")).toBeUndefined();
  });
});

describe("defaultVerifier — evidence grounding (terminal)", () => {
  // Build a step with rich tool-result evidence ($1,234.56 explicitly visible)
  const withEvidence = (text: string): ReasoningStep => ({
    id: "s1" as ReasoningStep["id"],
    type: "observation",
    content: text,
    timestamp: new Date(),
    metadata: {
      observationResult: {
        success: true,
        toolName: "web-search",
        displayText: text,
        category: "web-search",
        resultKind: "data",
        preserveOnCompaction: false,
        trustLevel: "untrusted",
      } as ObservationResult,
    },
  });

  it("passes evidence-grounded when output's amounts appear in tool evidence (grounding enabled)", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      grounding: { mode: "warn" },
      content: "The price is $1,234.56 today.",
      priorSteps: [withEvidence("Search results: BTC trades at $1234.56 USD")],
    });
    expect(r.checks.find((c) => c.name === "evidence-grounded")?.passed).toBe(true);
  });

  it("flags evidence-grounded when output cites amounts not in evidence (grounding enabled)", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      grounding: { mode: "warn" },
      content: "The price is $9,999.99 today.",
      priorSteps: [withEvidence("Search results: BTC trades at $1,234.56 USD")],
    });
    const check = r.checks.find((c) => c.name === "evidence-grounded");
    expect(check?.passed).toBe(false);
    expect(check?.reason).toContain("9,999.99");
  });

  it("skips evidence-grounded by default (grounding off) even with evidence + ungrounded figure", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      content: "The price is $9,999.99 today.",
      priorSteps: [withEvidence("Search results: BTC trades at $1,234.56 USD")],
    });
    expect(r.checks.find((c) => c.name === "evidence-grounded")).toBeUndefined();
  });
});

describe("defaultVerifier — output-not-harness-parrot (terminal)", () => {
  const harnessSignal = (text: string): ReasoningStep => ({
    id: "hs1" as ReasoningStep["id"],
    type: "harness_signal",
    content: text,
    timestamp: new Date(),
  });
  const thought = (text: string): ReasoningStep => ({
    id: "t1" as ReasoningStep["id"],
    type: "thought",
    content: text,
    timestamp: new Date(),
  });

  it("rejects output that begins with the harness '⚠️ ' prefix", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      content: "⚠️ Recovery required: prior tool path failed (file-read). Try an alternate path now: web-search. Do not finalize yet. (1/2)",
      priorSteps: [harnessSignal("⚠️ Recovery required: prior tool path failed (file-read). Try an alternate path now: web-search. Do not finalize yet. (1/2)")],
    });
    const check = r.checks.find((c) => c.name === "output-not-harness-parrot");
    expect(check?.passed).toBe(false);
    expect(r.verified).toBe(false);
  });

  it("rejects output that echoes a recent harness_signal verbatim (no prefix)", () => {
    const sig = "Loop detected but required tool quota is still missing: read-file. Call the missing required tool(s) now instead of finalizing.";
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      content: sig,
      priorSteps: [harnessSignal(`⚠️ ${sig}`)],
    });
    const check = r.checks.find((c) => c.name === "output-not-harness-parrot");
    expect(check?.passed).toBe(false);
  });

  it("passes a real answer that does not match any recent harness_signal", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      content: "The TV ELEC-4K-TV-001 went out of stock after order 3 on day 2, costing roughly $4,200 in lost revenue. Recommend pre-buying inventory ahead of promotional periods.",
      priorSteps: [harnessSignal("⚠️ Required tools not yet used: read-file. (Redirect 1/3)"), thought("Looking at the data...")],
    });
    const check = r.checks.find((c) => c.name === "output-not-harness-parrot");
    expect(check?.passed).toBe(true);
    expect(r.verified).toBe(true);
  });

  it("passes when there are no recent harness_signal steps", () => {
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      content: "Plain answer with no harness echo.",
      priorSteps: [thought("My reasoning here.")],
    });
    expect(r.checks.find((c) => c.name === "output-not-harness-parrot")?.passed).toBe(true);
  });

  it("only looks back at the last 10 steps for harness signals", () => {
    const oldSig = harnessSignal("⚠️ Old recovery message that should not match");
    const filler = Array.from({ length: 11 }, (_, i) => thought(`filler thought ${i}`));
    const r = defaultVerifier.verify({
      ...baseCtx,
      terminal: true,
      content: "Old recovery message that should not match",
      priorSteps: [oldSig, ...filler],
    });
    expect(r.checks.find((c) => c.name === "output-not-harness-parrot")?.passed).toBe(true);
  });
});

describe("contextFromObservation helper", () => {
  const obs: ObservationResult = {
    success: true,
    toolName: "web-search",
    displayText: "result text",
    category: "web-search",
    resultKind: "data",
    preserveOnCompaction: false,
    trustLevel: "untrusted",
  };

  it("lifts an ObservationResult into a VerificationContext (defaults to non-terminal)", () => {
    const ctx = contextFromObservation({
      observation: obs,
      task: "test",
      priorSteps: [],
    });
    expect(ctx.action).toBe("web-search");
    expect(ctx.content).toBe("result text");
    expect(ctx.actionSuccess).toBe(true);
    expect(ctx.terminal).toBe(false);
  });

  it("opt-in to terminal verification preserves the flag", () => {
    const ctx = contextFromObservation({
      observation: obs,
      task: "test",
      priorSteps: [],
      terminal: true,
    });
    expect(ctx.terminal).toBe(true);
  });

  it("forwards requiredTools + toolsUsed for terminal verification", () => {
    const ctx = contextFromObservation({
      observation: obs,
      task: "test",
      priorSteps: [],
      requiredTools: ["web-search"],
      toolsUsed: new Set(["web-search"]),
    });
    expect(ctx.requiredTools).toEqual(["web-search"]);
    expect(ctx.toolsUsed?.has("web-search")).toBe(true);
  });
});

// ─── GH #121 / I5 — Multi-severity verifier ─────────────────────────────────
describe("defaultVerifier — multi-severity (GH #121)", () => {
  const harnessSignal = (text: string): ReasoningStep => ({
    id: "hs1" as ReasoningStep["id"],
    type: "harness_signal",
    content: text,
    timestamp: new Date(),
  });

  describe("severity field on every check", () => {
    it("attaches severity to action-success (pass on success)", () => {
      const r = defaultVerifier.verify(baseCtx);
      const check = r.checks.find((c) => c.name === "action-success");
      expect(check?.severity).toBe("pass");
    });

    it("attaches severity=reject to action-success on failure", () => {
      const r = defaultVerifier.verify({ ...baseCtx, actionSuccess: false });
      const check = r.checks.find((c) => c.name === "action-success");
      expect(check?.severity).toBe("reject");
    });

    it("attaches severity=reject to non-empty-content on empty output", () => {
      const r = defaultVerifier.verify({ ...baseCtx, content: "" });
      const check = r.checks.find((c) => c.name === "non-empty-content");
      expect(check?.severity).toBe("reject");
    });
  });

  describe("F4 success metric (1): M2 producer-leak outputs emit severity=reject", () => {
    it("rationale XML leak → output-not-harness-parrot severity=reject", () => {
      // Direct reproduction of cogito:14b ToT/Reflexion M2a/b/c outputs per
      // wiki/Research/Harness-Reports/cross-strategy-matrix-analysis-2026-05-23.md §M2.
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: `<rationale call="1">{"why":"direct calculation of multiplication","what":"compute 17*23"}</rationale>`,
        priorSteps: [],
      });
      const check = r.checks.find((c) => c.name === "output-not-harness-parrot");
      expect(check?.passed).toBe(false);
      expect(check?.severity).toBe("reject");
      expect(r.severity).toBe("reject");
      expect(r.verified).toBe(false);
      expect(r.softFail).toBe(false);
    });

    it("[CRITIQUE] marker leak → severity=reject", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: `[CRITIQUE 1] NEUTRAL: the prior step is fine`,
        priorSteps: [],
      });
      const check = r.checks.find((c) => c.name === "output-not-harness-parrot");
      expect(check?.severity).toBe("reject");
      expect(r.severity).toBe("reject");
    });

    it("[find result —] preview wrapper leak → severity=reject", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: `[find result — 5 items] foo: bar baz: qux`,
        priorSteps: [],
      });
      const check = r.checks.find((c) => c.name === "output-not-harness-parrot");
      expect(check?.severity).toBe("reject");
    });

    it("harness signal '⚠️ ' prefix → severity=reject", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: "⚠️ Recovery required: try web-search.",
        priorSteps: [harnessSignal("⚠️ Recovery required: try web-search.")],
      });
      expect(r.severity).toBe("reject");
    });
  });

  describe("F4 success metric (2): shallow give-up answers escalate", () => {
    it("'no 7th result' + unused tools → severity=escalate (output-not-shallow-giveup)", () => {
      // Direct reproduction of F4 from sweep-2026-05-23-qwen3-14b.md:
      // Agent called `find` (wrong tool), saw 5 entries in preview, answered
      // "no 7th result available." Task included `recall` tool unused.
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: "The search results only contain 5 entries. There is no 7th result available.",
        priorSteps: [],
        availableUserTools: ["web-search", "recall"],
        toolsUsed: new Set(["find"]),
      });
      const check = r.checks.find((c) => c.name === "output-not-shallow-giveup");
      expect(check?.passed).toBe(false);
      expect(check?.severity).toBe("escalate");
      expect(r.severity).toBe("escalate");
      expect(r.verified).toBe(false);
    });

    it("'I cannot complete this task' + unused tools → severity=escalate", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: "I cannot complete this task with the information provided.",
        availableUserTools: ["web-search"],
        toolsUsed: new Set([]),
      });
      const check = r.checks.find((c) => c.name === "output-not-shallow-giveup");
      expect(check?.severity).toBe("escalate");
    });

    it("give-up phrasing but all tools used → severity=pass (no false positive)", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: "I cannot complete this task.",
        availableUserTools: ["web-search"],
        toolsUsed: new Set(["web-search"]),
      });
      const check = r.checks.find((c) => c.name === "output-not-shallow-giveup");
      expect(check?.severity).toBe("pass");
    });

    it("legitimate answer with no give-up phrasing → severity=pass", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: "The 7th result is React.",
        availableUserTools: ["web-search", "recall"],
        toolsUsed: new Set(["find"]),
      });
      const check = r.checks.find((c) => c.name === "output-not-shallow-giveup");
      expect(check?.severity).toBe("pass");
    });
  });

  describe("harness_deliverable → severity=escalate (output-is-model-authored)", () => {
    it("emits escalate so Loop Controller can strategy-switch instead of retry-in-place", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: '[{"foo":"bar"}]',
        terminatedBy: "harness_deliverable",
        priorSteps: [],
      });
      const check = r.checks.find((c) => c.name === "output-is-model-authored");
      expect(check?.passed).toBe(false);
      expect(check?.severity).toBe("escalate");
      expect(r.severity).toBe("escalate");
    });
  });

  describe("output-not-fabricated-listed-entities NEVER hard-fails the run (2026-08-21 cortex live false-positive)", () => {
    // Real trace: cortex run 01M0KB5MTA4NJP907V93RHKFGK. A genuinely
    // successful commit-summary report (terminatedBy=end_turn, real gh-cli
    // tool evidence) was hard-failed because a summary table's Date/Action
    // columns don't verbatim-match terse raw commit-log text -- a false
    // positive inherent to this heuristic's design (unlike 4c/4d's
    // near-zero-false-positive numeric/exit-code matching). Check 4e must
    // never be able to REJECT a terminal answer, block mode or not --
    // detection stays visible as an advisory warning only.
    const gitStep: ReasoningStep = {
      id: "obs1" as ReasoningStep["id"],
      type: "observation",
      content: "docs: update memory tier docs\nfeat: tool registration opt-in\ndocs: readme overhaul",
      timestamp: new Date(),
      metadata: { observationResult: makeObservationResult("gh-cli", true, "") },
    };
    const summaryTable = `| Date | Key Action / Focus Area | Impact |
| :--- | :--- | :--- |
| **Aug 17** | Memory Tier Docs Update | Improved technical documentation clarity. |
| **Aug 17** | Tool Registration Opt-In | Architectural improvement for modularity. |
| **Aug 16** | README/Site Overhaul & CI Fixes | Massive DX boost. |`;

    it("flags the table as ungrounded (detection still fires) but severity is warn, not reject", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: summaryTable,
        priorSteps: [gitStep],
        fabricationGuard: "block",
      });
      const check = r.checks.find((c) => c.name === "output-not-fabricated-listed-entities");
      expect(check?.passed).toBe(false); // detection is real, not silenced
      expect(check?.severity).toBe("warn"); // but never escalated to reject
    });

    it("softFail stays true and the run is NOT hard-failed, even in block mode", () => {
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: summaryTable,
        priorSteps: [gitStep],
        fabricationGuard: "block",
      });
      expect(r.softFail).toBe(true);
      expect(r.severity).not.toBe("reject");
      expect(r.severity).not.toBe("escalate");
    });

    it("skips check 4e when tool evidence corpus is empty (zero-tool follow-up)", () => {
      const zeroToolTable = `| Episode | Summary |
|---|---|
| Mike and the Forgotten Path | Discussed earlier in chat |
| The River's Embrace | Follow-up summary |`;
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: zeroToolTable,
        priorSteps: [],
        toolsUsed: new Set(),
        fabricationGuard: "block",
      });
      expect(r.checks.find((c) => c.name === "output-not-fabricated-listed-entities")).toBeUndefined();
      expect(r.verified).toBe(true);
      expect(r.softFail).toBe(false);
      expect(r.severity).toBe("pass");
    });
  });

  describe("overall severity rollup (max severity wins)", () => {
    it("warn + pass → overall=warn (softFail=true, verified=false)", () => {
      // evidence-grounded fails (warn mode), no rejects/escalates.
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        grounding: { mode: "warn" },
        content: "The price is $9,999.99 today.",
        priorSteps: [
          {
            id: "s1" as ReasoningStep["id"],
            type: "observation",
            content: "BTC trades at $1,234.56 USD",
            timestamp: new Date(),
          },
        ],
      });
      expect(r.severity).toBe("warn");
      expect(r.softFail).toBe(true);
      expect(r.verified).toBe(false);
    });

    it("reject dominates warn (escalate dominates everything)", () => {
      // Producer-leak (reject) + grounding miss would-be (warn) → overall reject.
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        content: `<rationale call="1">stuff</rationale>`,
        priorSteps: [
          {
            id: "s1" as ReasoningStep["id"],
            type: "observation",
            content: "some evidence",
            timestamp: new Date(),
          },
        ],
      });
      expect(r.severity).toBe("reject");
      expect(r.softFail).toBe(false);
    });

    it("all pass → overall=pass, verified=true, softFail=false", () => {
      const r = defaultVerifier.verify({ ...baseCtx, terminal: true });
      expect(r.severity).toBe("pass");
      expect(r.verified).toBe(true);
      expect(r.softFail).toBe(false);
    });
  });

  describe("back-compat: checkSeverity helper handles legacy producers", () => {
    it("infers pass from {passed:true} when severity is absent", () => {
      // Eagerly imported alongside defaultVerifier — covered by re-exports.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { checkSeverity } = require("../../../../src/kernel/capabilities/verify/verifier.js") as typeof import("../../../../src/kernel/capabilities/verify/verifier.js");
      expect(checkSeverity({ name: "x", passed: true })).toBe("pass");
      expect(checkSeverity({ name: "x", passed: false })).toBe("reject");
      expect(checkSeverity({ name: "x", passed: true, severity: "warn" })).toBe("warn");
      expect(checkSeverity({ name: "x", passed: false, severity: "escalate" })).toBe("escalate");
    });
  });
});

describe("humanizeVerifierFailure", () => {
  it("translates every check name defaultVerifier can emit into a plain-English sentence", () => {
    // Guards against a check being added to defaultVerifier without a
    // matching entry here — the runner falls back to the raw jargon summary
    // for anything unmapped, so a silent gap is a silent DX regression.
    const knownCheckNames = [
      "action-success",
      "non-empty-content",
      "output-is-model-authored",
      "agent-took-action",
      "output-not-harness-parrot",
      "output-not-shallow-giveup",
      "output-not-continuation-intent",
      "scaffold-leak",
      "output-not-fabricated-measurement",
      "output-not-contradicted-test-claim",
      "evidence-grounded",
      "output-not-fabricated-listed-entities",
    ];
    for (const name of knownCheckNames) {
      expect(humanizeVerifierFailure(name)).toBeDefined();
    }
  });

  it("returns undefined for an unknown check name so callers fall back to the raw summary", () => {
    expect(humanizeVerifierFailure("some-future-check")).toBeUndefined();
  });
});

// 2026-11-17 launch smoke test: a warn-only verdict (check 4e) printed
// "[verifier] terminal output rejected (severity=warn)" on a correct answer
// that was shipped unchanged. "rejected" must only appear when the verdict
// actually rejects.
describe("terminalVerdictLogMessage", () => {
  const failingVerdict = (
    name: string,
    severity: "warn" | "reject" | "escalate",
  ): VerificationResult => ({
    verified: false,
    checks: [{ name, passed: false, severity, reason: "r" }],
    summary: `final-answer: failed at ${name} (r)`,
    action: "final-answer",
    softFail: severity === "warn",
    severity,
  });

  it("never says 'rejected' for a warn-severity verdict on an unmapped check", () => {
    const m = terminalVerdictLogMessage(failingVerdict("some-future-check", "warn"));
    expect(m.message).not.toContain("rejected");
    expect(m.message).toContain("advisory");
    expect(m.message).toContain("some-future-check");
  });

  it("never says 'rejected' for the warn-only listed-entities check (launch smoke repro)", () => {
    const m = terminalVerdictLogMessage(failingVerdict("output-not-fabricated-listed-entities", "warn"));
    expect(m.message).not.toContain("rejected");
    expect(m.message).toContain("Advisory");
    expect(m.message).toContain("answer kept");
  });

  it("keeps 'rejected' when the verdict actually rejects", () => {
    const m = terminalVerdictLogMessage(failingVerdict("some-future-check", "reject"));
    expect(m.message).toContain("rejected");
  });

  it("uses the plain-English explanation for mapped checks, raw summary in context", () => {
    const m = terminalVerdictLogMessage(failingVerdict("scaffold-leak", "reject"));
    expect(m.message).toContain("internal framework text leaked");
    expect(m.context).toContain("scaffold-leak");
  });
});

describe("Verifier contract — developer overrides", () => {
  it("custom verifier can replace defaultVerifier without touching kernel", () => {
    const customVerifier: Verifier = {
      verify: () => ({
        verified: true,
        action: "always-pass",
        summary: "domain-specific check passed",
        checks: [{ name: "custom", passed: true }],
      }),
    };
    const verdict = customVerifier.verify({
      action: "anything",
      content: "anything",
      actionSuccess: false, // even with actionSuccess=false, custom says verified
      task: "x",
      priorSteps: [],
      terminal: true,
    });
    expect(verdict.verified).toBe(true);
    expect(verdict.summary).toContain("domain-specific");
  });
});

// ── GH #245: a no-tool-run DERIVED value must not hard-fail the run ──────────
describe("defaultVerifier — GH #245 (no-tool derived value is not a fabrication)", () => {
  const fabCheck = (checks: readonly { name: string; severity?: string }[]) =>
    checks.find((c) => c.name === "output-not-fabricated-measurement");

  it("downgrades the fabricated-measurement check to warn when the corpus is EMPTY", () => {
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: "The loop runs 10 iterations, so the total is about 50 ms.",
      actionSuccess: true,
      task: "explain the loop's runtime",
      priorSteps: [], // no tool evidence — nothing to ground against
      terminal: true,
      toolsUsed: new Set(),
      fabricationGuard: "block",
    });
    const check = fabCheck(r.checks);
    expect(check).toBeDefined();
    // Advisory, not enforced: the answer stands (receipt stays ungrounded —
    // `verified:false` records the ungrounded state, but the SEVERITY is `warn`,
    // never `reject`, so the run is not hard-failed).
    expect(check!.severity).toBe("warn");
    expect(r.severity).not.toBe("reject");
  });

  it("still REJECTS a fabricated measurement when tool evidence exists to ground against", () => {
    const obs: ReasoningStep = {
      id: "o1" as ReasoningStep["id"],
      type: "observation",
      content: "benchmark output: baseline=90ms",
      timestamp: new Date(0),
      metadata: {
        observationResult: {
          success: true,
          toolName: "code-execute",
          displayText: "benchmark output: baseline=90ms",
          category: "code-execute",
          resultKind: "data",
          preserveOnCompaction: false,
          trustLevel: "untrusted",
        } as ObservationResult,
      },
    };
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: "The optimized version runs in 150 ms, a clear improvement.",
      actionSuccess: true,
      task: "benchmark the change",
      priorSteps: [obs],
      terminal: true,
      toolsUsed: new Set(["code-execute"]),
      fabricationGuard: "block",
    });
    const check = fabCheck(r.checks);
    expect(check!.severity).toBe("reject");
  });
});

// ── Wave 7d: uninspected spilled/truncated tool observations ─────────────────
describe("defaultVerifier — uninspected spilled observation honesty", () => {
  const makeObs = (
    id: string,
    toolName: string,
    content: string,
    extraMeta?: Record<string, unknown>,
  ): ReasoningStep => ({
    id: id as ReasoningStep["id"],
    type: "observation",
    content,
    timestamp: new Date(0),
    metadata: {
      observationResult: {
        success: true,
        toolName,
        displayText: content,
        category: toolName,
        resultKind: "data",
        preserveOnCompaction: false,
        trustLevel: "untrusted",
      } as ObservationResult,
      ...extraMeta,
    },
  });

  const makeAction = (id: string, name: string, args: Record<string, unknown>): ReasoningStep => ({
    id: id as ReasoningStep["id"],
    type: "action",
    content: `${name}(${JSON.stringify(args)})`,
    timestamp: new Date(0),
    metadata: { toolCall: { name, arguments: args } },
  });

  it("refuses verified=true when a spilled observation (storedKey) was never inspected", () => {
    const spilledObs = makeObs(
      "o1",
      "file-read",
      '[file-read result — compressed preview]\n[{"sku":"A"}]\n[TRUNCATED PREVIEW — do NOT guess missing values; full output stored under key "_tool_result_1".]',
      { storedKey: "_tool_result_1" },
    );
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: "The total is 42.",
      actionSuccess: true,
      task: "Sum qty for emea records in catalog.json",
      priorSteps: [spilledObs],
      terminal: true,
      toolsUsed: new Set(["file-read"]),
    });
    expect(r.verified).toBe(false);
    expect(r.softFail).toBe(false);
    expect(r.severity).toBe("reject");
    const check = r.checks.find((c) => c.name === "spilled-observation-inspected");
    expect(check).toEqual({
      name: "spilled-observation-inspected",
      passed: false,
      severity: "reject",
      reason: "uninspected-spilled-observation",
    });
  });

  it("refuses verified=true when a disk-spilled observation (.rax/runs/.../obs/...) was never inspected", () => {
    const spilledObs = makeObs(
      "o1",
      "file-read",
      "[SPILLED_TO_DISK:.rax/runs/run-42/obs/0.txt] truncated preview",
    );
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: "The total is 42.",
      actionSuccess: true,
      task: "Sum qty in catalog.json",
      priorSteps: [spilledObs],
      terminal: true,
      toolsUsed: new Set(["file-read"]),
    });
    expect(r.verified).toBe(false);
    expect(r.checks.find((c) => c.reason === "uninspected-spilled-observation")).toBeDefined();
  });

  it("degrades uninspected docs/prose spill on a conversational chat turn to severity:'warn' (verified=false, softFail=true) instead of hard-failing", () => {
    const docsSpill = makeObs(
      "o1",
      "reactive-agents-docs/get_doc",
      '[reactive-agents-docs/get_doc result — compressed preview]\n# Builder API\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_1"]',
      { storedKey: "_tool_result_1" },
    );
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: "Reactive Agents stands out for its composable Effect-TS architecture, explicit builder API, and observable execution kernel.",
      actionSuccess: true,
      task: "Whats special about it?",
      priorSteps: [docsSpill],
      terminal: true,
      toolsUsed: new Set(["reactive-agents-docs/get_doc"]),
    });
    // Zero false-verified: Receipt still marks verified=false + spilled-observation-inspected failed
    expect(r.verified).toBe(false);
    expect(r.softFail).toBe(true);
    expect(r.severity).toBe("warn");
    expect(r.checks.find((c) => c.name === "spilled-observation-inspected")).toEqual({
      name: "spilled-observation-inspected",
      passed: false,
      severity: "warn",
      reason: "uninspected-spilled-observation",
    });

    // Strict quantitative/exact task on the same docs tool still hard-rejects
    const strictR = defaultVerifier.verify({
      action: "final-answer",
      content: "There are 12 methods.",
      actionSuccess: true,
      task: "Count all methods and output JSON table from builder-api",
      priorSteps: [docsSpill],
      terminal: true,
      toolsUsed: new Set(["reactive-agents-docs/get_doc"]),
    });
    expect(strictR.verified).toBe(false);
    expect(strictR.severity).toBe("reject");

    // Conversational/research MCP tool spills (airbnb/*, github/*, brave/*) downgrade to warn without a strict contract
    for (const toolName of ["airbnb/airbnb_search", "github/list_pull_requests", "brave/brave_web_search"]) {
      const mcpSpill = makeObs(
        "o-mcp",
        toolName,
        `[${toolName} result — compressed preview]\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_1"]`,
        { storedKey: "_tool_result_1" },
      );
      const res = defaultVerifier.verify({
        action: "final-answer",
        content: "Here is a concise summary of the key findings from the search results.",
        actionSuccess: true,
        task: "What are the best options for next weekend?",
        priorSteps: [mcpSpill],
        terminal: true,
        toolsUsed: new Set([toolName]),
      });
      expect(res.verified).toBe(false);
      expect(res.softFail).toBe(true);
      expect(res.severity).toBe("warn");

      // Explicit contract (requiredTools) keeps the exact same MCP spill at reject
      const strictContractRes = defaultVerifier.verify({
        action: "final-answer",
        content: "Here is a concise summary of the key findings from the search results.",
        actionSuccess: true,
        task: "What are the best options for next weekend?",
        priorSteps: [mcpSpill],
        terminal: true,
        toolsUsed: new Set([toolName]),
        requiredTools: [toolName],
      });
      expect(strictContractRes.verified).toBe(false);
      expect(strictContractRes.severity).toBe("reject");
    }

    // Local file/shell tools stay reject even on a conversational prompt
    const localFileSpill = makeObs(
      "o-local",
      "file-read",
      '[file-read result — compressed preview]\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_1"]',
      { storedKey: "_tool_result_1" },
    );
    const localRes = defaultVerifier.verify({
      action: "final-answer",
      content: "Here is what the file talks about.",
      actionSuccess: true,
      task: "What is interesting about this file?",
      priorSteps: [localFileSpill],
      terminal: true,
      toolsUsed: new Set(["file-read"]),
    });
    expect(localRes.verified).toBe(false);
    expect(localRes.severity).toBe("reject");
  });

  it("preserves verified=true when a subsequent recall inspected the spilled key", () => {
    const spilledObs = makeObs(
      "o1",
      "file-read",
      '[file-read result — compressed preview]\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_1"]',
      { storedKey: "_tool_result_1" },
    );
    const recallAct = makeAction("a2", "recall", {
      key: "_tool_result_1",
      filter: "region=emea",
      aggregate: "sum:qty",
    });
    const recallObs = makeObs("o2", "recall", '{"count":10,"sum":42}');
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: "The total for emea is 42.",
      actionSuccess: true,
      task: "Sum qty for emea records in catalog.json",
      priorSteps: [spilledObs, recallAct, recallObs],
      terminal: true,
      toolsUsed: new Set(["file-read", "recall"]),
    });
    expect(r.verified).toBe(true);
    expect(r.checks.find((c) => c.name === "spilled-observation-inspected")).toBeUndefined();
  });

  it("allows complete preview (all items shown) with storedKey without failing spilled-observation-inspected", () => {
    const completeObs = makeObs(
      "o1",
      "shell-execute",
      "[shell-execute result — complete preview]\nAll 5 items:\n[0] sha=abc\n  ✓ Preview is complete (all 5 items shown).",
      { storedKey: "_tool_result_1" },
    );
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: "Summary of the 5 commits including sha=abc.",
      actionSuccess: true,
      task: "Summarize the 5 commits",
      priorSteps: [completeObs],
      terminal: true,
      toolsUsed: new Set(["shell-execute"]),
    });
    expect(r.verified).toBe(true);
    expect(r.checks.find((c) => c.name === "spilled-observation-inspected")).toBeUndefined();
  });

  it("rejects final output containing [Masked], [Details masked], or unresolved fetch/data failure abstentions", () => {
    for (const bad of [
      "Commit summary:\n- [Masked]",
      "Author details: [Details masked]",
      "The attempt to fetch the repository commits failed.",
      "The commit data not yet retrieved from GitHub.",
    ]) {
      const r = defaultVerifier.verify({
        action: "final-answer",
        content: bad,
        actionSuccess: true,
        task: "Summarize recent commits",
        priorSteps: [makeObs("o1", "file-read", "permission denied", { observationResult: { toolName: "file-read", success: false } })],
        terminal: true,
        toolsUsed: new Set(["file-read"]),
      });
      expect(r.verified).toBe(false);
      expect(r.severity).toBe("reject");
      expect(r.checks.find((c) => c.name === "output-not-placeholder-or-failure")).toBeDefined();
    }
  });

  it("preserves verified=true when a subsequent file-read or shell-execute inspected the spilled path", () => {
    const spilledObs = makeObs(
      "o1",
      "http-get",
      "restore: .rax/runs/run-99/obs/0.txt; 50000 chars\n[TRUNCATED PREVIEW]",
    );
    const shellAct = makeAction("a2", "shell-execute", {
      command: "jq '.[] | .qty' .rax/runs/run-99/obs/0.txt",
    });
    const shellObs = makeObs("o2", "shell-execute", "42");
    const r = defaultVerifier.verify({
      action: "final-answer",
      content: "The total is 42.",
      actionSuccess: true,
      task: "Sum qty from endpoint",
      priorSteps: [spilledObs, shellAct, shellObs],
      terminal: true,
      toolsUsed: new Set(["http-get", "shell-execute"]),
    });
    expect(r.verified).toBe(true);
  });

  it("preserves verified=true when no observation spilled and skips check on abstained termination", () => {
    const cleanObs = makeObs("o1", "file-read", '{"total": 42}');
    const rClean = defaultVerifier.verify({
      action: "final-answer",
      content: "The total is 42.",
      actionSuccess: true,
      task: "Read total",
      priorSteps: [cleanObs],
      terminal: true,
      toolsUsed: new Set(["file-read"]),
    });
    expect(rClean.verified).toBe(true);

    const spilledObs = makeObs("o1", "file-read", "[TRUNCATED PREVIEW]", { storedKey: "_tool_result_1" });
    const rAbstained = defaultVerifier.verify({
      action: "final-answer",
      content: "I cannot verify the full dataset without inspecting it.",
      actionSuccess: true,
      task: "Sum qty",
      priorSteps: [spilledObs],
      terminal: true,
      terminatedBy: "abstained",
      toolsUsed: new Set(["file-read"]),
    });
    expect(rAbstained.checks.find((c) => c.name === "spilled-observation-inspected")).toBeUndefined();
  });

  it("does not reject spilled-observation-inspected when full content was shipped inline (shippedInline or inlineRefs)", () => {
    const inlineMetaObs = makeObs(
      "o1",
      "airbnb/airbnb_search",
      '[airbnb/airbnb_search result — compressed preview]\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_1"]',
      { storedKey: "_tool_result_1", shippedInline: true },
    );
    const rInlineMeta = defaultVerifier.verify({
      action: "final-answer",
      content: "Found 5 listings in Kalamazoo starting at $85/night.",
      actionSuccess: true,
      task: "Look up Airbnb listings in Kalamazoo",
      priorSteps: [inlineMetaObs],
      terminal: true,
      toolsUsed: new Set(["airbnb/airbnb_search"]),
    });
    expect(rInlineMeta.verified).toBe(true);
    expect(rInlineMeta.checks.find((c) => c.name === "spilled-observation-inspected")).toBeUndefined();

    const curatorInlineObs = makeObs(
      "o2",
      "airbnb/airbnb_search",
      '[airbnb/airbnb_search result — compressed preview]\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_2"]',
      { storedKey: "_tool_result_2" },
    );
    const rCuratorInline = defaultVerifier.verify({
      action: "final-answer",
      content: "Found 5 listings in Kalamazoo starting at $85/night.",
      actionSuccess: true,
      task: "Look up Airbnb listings in Kalamazoo",
      priorSteps: [curatorInlineObs],
      terminal: true,
      toolsUsed: new Set(["airbnb/airbnb_search"]),
      inlineRefs: new Set(["_tool_result_2"]),
    });
    expect(rCuratorInline.verified).toBe(true);
    expect(rCuratorInline.checks.find((c) => c.name === "spilled-observation-inspected")).toBeUndefined();
  });

  it("credits recall, file-read, and shell-execute referencing _tool_result_N or .rax/runs/.../obs/_tool_result_N.txt", () => {
    const diskObs = makeObs(
      "o1",
      "github/list_commits",
      "[SPILLED_TO_DISK:.rax/runs/run-77/obs/_tool_result_3.txt]\n[TRUNCATED PREVIEW]",
    );
    const recallAct = makeAction("a2", "recall", { key: "_tool_result_3" });
    const recallObs = makeObs("o2", "recall", '[{"sha":"abc123"}]');
    const rRecallByHandle = defaultVerifier.verify({
      action: "final-answer",
      content: "Latest commit is abc123.",
      actionSuccess: true,
      task: "List commits",
      priorSteps: [diskObs, recallAct, recallObs],
      terminal: true,
      toolsUsed: new Set(["github/list_commits", "recall"]),
    });
    expect(rRecallByHandle.verified).toBe(true);

    const fileReadAct = makeAction("a3", "file-read", { path: ".rax/runs/run-77/obs/_tool_result_3.txt" });
    const fileReadObs = makeObs("o3", "file-read", '[{"sha":"abc123"}]');
    const rFileRead = defaultVerifier.verify({
      action: "final-answer",
      content: "Latest commit is abc123.",
      actionSuccess: true,
      task: "List commits",
      priorSteps: [diskObs, fileReadAct, fileReadObs],
      terminal: true,
      toolsUsed: new Set(["github/list_commits", "file-read"]),
    });
    expect(rFileRead.verified).toBe(true);

    const shellAct = makeAction("a4", "shell-execute", {
      command: "head -n 50 .rax/runs/run-77/obs/_tool_result_3.txt | jq '.[0].sha'",
    });
    const shellObs = makeObs("o4", "shell-execute", '"abc123"');
    const rShell = defaultVerifier.verify({
      action: "final-answer",
      content: "Latest commit is abc123.",
      actionSuccess: true,
      task: "List commits",
      priorSteps: [diskObs, shellAct, shellObs],
      terminal: true,
      toolsUsed: new Set(["github/list_commits", "shell-execute"]),
    });
    expect(rShell.verified).toBe(true);
  });

  it("supersedes earlier duplicate spill from the same tool+target when a newer spill was inspected, but still rejects distinct uninspected targets", () => {
    const act1 = makeAction("a1", "github/list_commits", { owner: "tylerjrbuell", repo: "reactive-agents-ts", per_page: 25 });
    const obs1 = makeObs(
      "o1",
      "github/list_commits",
      '[github/list_commits result — compressed preview]\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_1". Spilled file: .rax/runs/r1/obs/_tool_result_1.txt.]',
      { storedKey: "_tool_result_1" },
    );
    const act2 = makeAction("a2", "github/list_commits", { owner: "tylerjrbuell", repo: "reactive-agents-ts", per_page: 25 });
    const obs2 = makeObs(
      "o2",
      "github/list_commits",
      '[github/list_commits result — compressed preview]\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_2". Spilled file: .rax/runs/r1/obs/_tool_result_2.txt.]',
      { storedKey: "_tool_result_2" },
    );
    const inspect2 = makeAction("a3", "shell-execute", {
      command: "jq -r '.[] | .sha' .rax/runs/r1/obs/_tool_result_2.txt",
    });
    const inspectObs2 = makeObs("o3", "shell-execute", "sha1\nsha2");

    const rDuplicate = defaultVerifier.verify({
      action: "final-answer",
      content: "Here are the 25 commits including sha1 and sha2.",
      actionSuccess: true,
      task: "List the last 25 commits",
      priorSteps: [act1, obs1, act2, obs2, inspect2, inspectObs2],
      terminal: true,
      toolsUsed: new Set(["github/list_commits", "shell-execute"]),
    });
    expect(rDuplicate.verified).toBe(true);
    expect(rDuplicate.checks.find((c) => c.name === "spilled-observation-inspected")).toBeUndefined();

    // Distinct target (different repo) must NOT be superseded by inspecting obs2.
    const actOtherRepo = makeAction("a0", "github/list_commits", { owner: "tylerjrbuell", repo: "other-repo", per_page: 25 });
    const rDistinct = defaultVerifier.verify({
      action: "final-answer",
      content: "Here are the commits.",
      actionSuccess: true,
      task: "List commits across repos",
      priorSteps: [actOtherRepo, obs1, act2, obs2, inspect2, inspectObs2],
      terminal: true,
      toolsUsed: new Set(["github/list_commits", "shell-execute"]),
    });
    expect(rDistinct.verified).toBe(false);
    expect(rDistinct.checks.find((c) => c.name === "spilled-observation-inspected")).toBeDefined();
  });

  it("never hard-rejects spilled-observation-inspected when recall is unavailable on the run tool surface", () => {
    const spilledObs = makeObs(
      "o1",
      "file-read",
      '[file-read result — compressed preview]\n[TRUNCATED PREVIEW — full output stored under key "_tool_result_1"]',
      { storedKey: "_tool_result_1" },
    );
    const rNoRecall = defaultVerifier.verify({
      action: "final-answer",
      content: "The docs describe the Effect-TS Layer architecture.",
      actionSuccess: true,
      task: "Explore the docs",
      priorSteps: [spilledObs],
      terminal: true,
      toolsUsed: new Set(["file-read"]),
      availableUserTools: ["file-read", "list-directory", "file-write", "shell-execute", "discover-tools"],
      recallAvailable: false,
    });
    expect(rNoRecall.verified).toBe(true);
    expect(rNoRecall.checks.find((c) => c.name === "spilled-observation-inspected")).toBeUndefined();
  });
});
