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

  describe("v0.25 Cut 2: a list answer with items absent from tool text raises no warning", () => {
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

    it("accepts a markdown table and bullet list with synthesized items absent from tool text with zero warnings", () => {
      for (const content of [
        summaryTable,
        "- **Mike and the Forgotten Path** — a hiker survives a fall.\n- **The River's Embrace** — a rafting trip goes wrong.",
      ]) {
        const r = defaultVerifier.verify({
          ...baseCtx,
          terminal: true,
          content,
          priorSteps: [gitStep],
          fabricationGuard: "block",
        });
        expect(r.verified).toBe(true);
        expect(r.severity).toBe("pass");
        expect(r.softFail).toBe(false);
        expect(r.checks.some((c) => !c.passed)).toBe(false);
      }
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
      // Deterministic scaffold-leak (reject) + grounding miss (warn) → overall reject.
      const r = defaultVerifier.verify({
        ...baseCtx,
        terminal: true,
        grounding: { mode: "warn" },
        content: "[STORED: _tool_result_1] — full text is stored, price $9,999.99",
        priorSteps: [
          {
            id: "s1" as ReasoningStep["id"],
            type: "observation",
            content: "BTC trades at $1,234.56 USD",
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
      "mutating-task-took-action",
      "scaffold-leak",
      "output-not-degenerate-repetition",
      "output-not-fabricated-measurement",
      "output-not-contradicted-test-claim",
      "evidence-grounded",
      "all-tool-calls-failed",
      "output-not-placeholder-or-failure",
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

  it("never says 'rejected' for a warn-only verdict on a mapped check", () => {
    const m = terminalVerdictLogMessage(failingVerdict("evidence-grounded", "warn"));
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

describe("defaultVerifier — placeholder and failure abstention check", () => {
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
});
