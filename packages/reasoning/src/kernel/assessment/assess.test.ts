// File: src/kernel/assessment/assess.test.ts
//
// Tests for the RunAssessment estimator (meta-loop Phase 5a / task E1).
// Covers: the long-gathering false-positive guard (sweep acceptance #2),
// phase inference progression, pace bands (burnRatio × outstanding coupling),
// requirement/deliverable derivation from the ledger, and determinism.

import { describe, expect, it } from "bun:test";
import {
  artifactProduced,
  outputContains,
  toolCalled,
} from "../capabilities/verify/post-conditions.js";
import type { RunContract } from "../contract/run-contract.js";
import { appendEntries, type RunLedger } from "../ledger/run-ledger.js";
import { assess, type BudgetState } from "./assess.js";

// ── Fixtures ────────────────────────────────────────────────────────────────

/** A contract with one deterministic tool-coverage requirement + the answer floor. */
function toolContract(tool = "web-search"): RunContract {
  return {
    requirements: [
      {
        id: `tool:${tool}`,
        kind: "tool-coverage",
        spec: { description: `call ${tool}`, condition: toolCalled(tool), acceptance: "deterministic" },
      },
      {
        id: "answer",
        kind: "question-answered",
        spec: { description: "answer the task", acceptance: "self-critique" },
      },
    ],
    deliverables: [],
    constraints: [],
    horizon: "long",
    postConditions: [toolCalled(tool)],
  };
}

/** A research-and-deliver contract: 1 gather tool + 2 file deliverables. */
function deliverContract(): RunContract {
  return {
    requirements: [
      {
        id: "tool:web-search",
        kind: "tool-coverage",
        spec: { description: "call web-search", condition: toolCalled("web-search"), acceptance: "deterministic" },
      },
      {
        id: "artifact:report.md",
        kind: "artifact-produced",
        spec: { description: "write report.md", condition: artifactProduced("report.md"), acceptance: "deterministic" },
      },
      {
        id: "artifact:findings.json",
        kind: "artifact-produced",
        spec: { description: "write findings.json", condition: artifactProduced("findings.json"), acceptance: "deterministic" },
      },
      {
        id: "answer",
        kind: "question-answered",
        spec: { description: "answer the task", acceptance: "self-critique" },
      },
    ],
    deliverables: [
      { id: "artifact:report.md", kind: "file", matcher: artifactProduced("report.md") },
      { id: "artifact:findings.json", kind: "file", matcher: artifactProduced("findings.json") },
    ],
    constraints: [],
    horizon: "long",
    postConditions: [toolCalled("web-search"), artifactProduced("report.md"), artifactProduced("findings.json")],
  };
}

/** Build a ledger of `n` DISTINCT successful gather rounds over iterations 1..n. */
function gatherLedger(n: number): RunLedger {
  let ledger: RunLedger = [];
  for (let i = 1; i <= n; i++) {
    ledger = appendEntries(ledger, [
      { kind: "tool-invocation", iteration: i, toolName: "web-search", args: { q: `query-${i}` }, toolCallId: `call-${i}` },
      { kind: "tool-result", iteration: i, toolName: "web-search", success: true, preview: `result ${i}`, toolCallId: `call-${i}` },
    ]);
  }
  return ledger;
}

function budget(overrides: Partial<BudgetState> = {}): BudgetState {
  return { iteration: 1, maxIterations: 50, tokensUsed: 0, costUsd: 0, ...overrides };
}

// ── Long-gathering false-positive (sweep acceptance #2) ─────────────────────

describe("assess — long-gathering false positive", () => {
  it("15 distinct gathers over 15 iterations → evidenceDelta > 0 every iteration, zero stall signals", () => {
    const contract = deliverContract();
    for (let i = 1; i <= 15; i++) {
      const a = assess(contract, gatherLedger(i), budget({ iteration: i }));
      expect(a.evidenceDelta).toBeGreaterThan(0);
      expect(a.health.stuckSignals).toBe(0);
      expect(a.health.consecutiveFailures).toBe(0);
      expect(a.health.recentFailures).toBe(0);
      expect(a.health.iterationsSinceEvidence).toBe(0);
    }
  });

  it("a repeated identical gather is NOT counted as new evidence (C3 identity reuse)", () => {
    const contract = toolContract();
    // Iteration 1 gathers query-A; iteration 2 repeats the SAME (tool, args).
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "web-search", args: { q: "A" }, toolCallId: "c1" },
      { kind: "tool-result", iteration: 1, toolName: "web-search", success: true, preview: "r", toolCallId: "c1" },
      { kind: "tool-invocation", iteration: 2, toolName: "web-search", args: { q: "A" }, toolCallId: "c2" },
      { kind: "tool-result", iteration: 2, toolName: "web-search", success: true, preview: "r", toolCallId: "c2" },
    ]);
    const a = assess(contract, ledger, budget({ iteration: 2 }));
    expect(a.evidenceDelta).toBe(0); // identity already seen at iteration 1
  });

  it("meta-tool and failed results are NOT substantive evidence", () => {
    const contract = toolContract();
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "discover-tools", args: { query: "x" }, toolCallId: "m1" },
      { kind: "tool-result", iteration: 1, toolName: "discover-tools", success: true, preview: "r", toolCallId: "m1" },
      { kind: "tool-invocation", iteration: 1, toolName: "web-search", args: { q: "z" }, toolCallId: "f1" },
      { kind: "tool-result", iteration: 1, toolName: "web-search", success: false, preview: "err", toolCallId: "f1" },
    ]);
    const a = assess(contract, ledger, budget({ iteration: 1 }));
    expect(a.evidenceDelta).toBe(0);
  });
});

// ── Phase inference ─────────────────────────────────────────────────────────

describe("assess — phase inference", () => {
  const contract = deliverContract();

  it("empty ledger → orient", () => {
    expect(assess(contract, [], budget({ iteration: 0 })).phase).toBe("orient");
  });

  it("gathering evidence present → gather", () => {
    expect(assess(contract, gatherLedger(2), budget({ iteration: 2 })).phase).toBe("gather");
  });

  it("recent writing/mutation actions dominate → execute", () => {
    // gathered, then a run of file-write actions (one deliverable still outstanding)
    const ledger = appendEntries(gatherLedger(1), [
      { kind: "tool-invocation", iteration: 2, toolName: "file-write", args: { path: "report.md" }, toolCallId: "w1" },
      { kind: "tool-result", iteration: 2, toolName: "file-write", success: true, preview: "ok", toolCallId: "w1" },
      { kind: "artifact", iteration: 2, path: "report.md", op: "write", toolCallId: "w1" },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 2 })).phase).toBe("execute");
  });

  it("all deterministic requirements satisfied → synthesize", () => {
    const ledger = appendEntries(gatherLedger(1), [
      { kind: "tool-invocation", iteration: 2, toolName: "file-write", args: { path: "report.md" }, toolCallId: "w1" },
      { kind: "tool-result", iteration: 2, toolName: "file-write", success: true, preview: "ok", toolCallId: "w1" },
      { kind: "artifact", iteration: 2, path: "report.md", op: "write", toolCallId: "w1" },
      { kind: "tool-invocation", iteration: 3, toolName: "file-write", args: { path: "findings.json" }, toolCallId: "w2" },
      { kind: "tool-result", iteration: 3, toolName: "file-write", success: true, preview: "ok", toolCallId: "w2" },
      { kind: "artifact", iteration: 3, path: "findings.json", op: "write", toolCallId: "w2" },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 3 })).phase).toBe("synthesize");
  });

  it("terminal verdict present → verify", () => {
    const ledger = appendEntries(gatherLedger(1), [
      { kind: "verdict", iteration: 2, gate: "terminal", verified: true },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 2 })).phase).toBe("verify");
  });
});

// ── Pace bands (burnRatio × outstanding coupling) ───────────────────────────

describe("assess — pace bands", () => {
  it("bands step at 0.60 / 0.80 / 0.95 when deterministic work is outstanding", () => {
    const contract = toolContract(); // 1 deterministic req, empty ledger → outstanding
    const mk = (used: number) =>
      assess(contract, [], budget({ iteration: 5, tokensUsed: used, tokenLimit: 1000 })).pace;

    expect(mk(500).band).toBe("economize"); // W4.1: no evidence yet → never "green"
    expect(mk(600).band).toBe("economize");
    expect(mk(800).band).toBe("triage");
    expect(mk(950).band).toBe("terminal");
  });

  it("burnRatio reflects the max of token/cost consumption", () => {
    const contract = toolContract();
    const p = assess(contract, [], budget({ iteration: 5, tokensUsed: 700, tokenLimit: 1000, costUsd: 0.9, costLimit: 1 })).pace;
    expect(p.burnRatio).toBeCloseTo(0.9, 5); // cost ratio 0.9 > token ratio 0.7
  });

  it("no deterministic outstanding + new evidence → green regardless of burn (coupling proof)", () => {
    const contract = toolContract("web-search");
    // web-search invoked IN THIS iteration → its requirement satisfied (zero
    // deterministic outstanding) AND evidenceDelta > 0 → green at high burn.
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 2, toolName: "web-search", args: { q: "x" }, toolCallId: "c1" },
      { kind: "tool-result", iteration: 2, toolName: "web-search", success: true, preview: "r", toolCallId: "c1" },
    ]);
    const p = assess(contract, ledger, budget({ iteration: 2, tokensUsed: 990, tokenLimit: 1000 })).pace;
    expect(p.band).toBe("green");
  });

  it("falls back to iteration/maxIterations when no budget limits are declared", () => {
    const contract = toolContract();
    const p = assess(contract, [], budget({ iteration: 48, maxIterations: 50 })).pace;
    expect(p.burnRatio).toBeCloseTo(0.96, 5);
    expect(p.band).toBe("terminal");
  });
});

// ── W4.1 band rule + W4.6 evidenceDelta arbiter crediting ────────────────────

describe("assess — W4.1 evidence-based banding", () => {
  it("green is impossible while evidenceDelta==0 and deterministic work is outstanding", () => {
    const contract = toolContract(); // 1 deterministic req, empty ledger → outstanding
    const band = (iteration: number) =>
      assess(contract, [], budget({ iteration, tokensUsed: 500, tokenLimit: 1000 })).pace.band;
    // iteration > 0 with no evidence → never green (band from evidence, not burn)
    expect(band(1)).toBe("economize");
    expect(band(5)).toBe("economize");
    // iteration 0 has no history to judge → neutral green
    expect(band(0)).toBe("green");
  });

  it("new evidence restores green at low burn", () => {
    const contract = toolContract();
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "web-search", args: { q: "x" }, toolCallId: "c1" },
      { kind: "tool-result", iteration: 1, toolName: "web-search", success: true, preview: "fresh", toolCallId: "c1" },
    ]);
    // iteration 1 produced new substantive evidence → not stalled → green at 0.5 burn
    expect(assess(contract, ledger, budget({ iteration: 1, tokensUsed: 500, tokenLimit: 1000 })).pace.band).toBe("green");
  });

  it("no deterministic outstanding + NEW evidence → green (progressing pure-synthesis)", () => {
    const contract = toolContract("web-search");
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 2, toolName: "web-search", args: { q: "x" }, toolCallId: "c1" },
      { kind: "tool-result", iteration: 2, toolName: "web-search", success: true, preview: "r", toolCallId: "c1" },
    ]);
    // iteration 2 produced new substantive evidence → not stalled → green
    expect(assess(contract, ledger, budget({ iteration: 2, tokensUsed: 500, tokenLimit: 1000 })).pace.band).toBe("green");
  });

  it("impossible-task shape: only the answer floor outstanding + no evidence → NOT green", () => {
    // The live shape: a contract whose ONLY outstanding requirement is the
    // non-deterministic self-critique answer floor (no deterministic condition),
    // with no evidence ever. Pre-fix this reported "green" (detOutstandingCount
    // === 0 short-circuited the band). W4-live fix: any outstanding + no new
    // evidence is non-green.
    const contract: RunContract = {
      requirements: [
        {
          id: "answer",
          kind: "question-answered",
          spec: { description: "answer the task", acceptance: "self-critique" },
        },
      ],
      deliverables: [],
      constraints: [],
      horizon: "short",
      postConditions: [],
    };
    expect(assess(contract, [], budget({ iteration: 2 })).pace.band).not.toBe("green");
    // ...and the same shape at iteration 0 (no history) may stay green.
    expect(assess(contract, [], budget({ iteration: 0 })).pace.band).toBe("green");
  });
});

describe("assess — W4.6 evidenceDelta arbiter crediting (law #5)", () => {
  it("a success:true HARNESS pseudo-tool result does NOT credit evidenceDelta", () => {
    const contract = toolContract();
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "system", args: {}, toolCallId: "p1" },
      { kind: "tool-result", iteration: 1, toolName: "system", success: true, preview: "quality nudge", toolCallId: "p1" },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 1 })).evidenceDelta).toBe(0);
  });

  it("a success:true NO-OP result from a non-meta tool does NOT credit evidenceDelta", () => {
    const contract = toolContract();
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "http-get", args: { url: "x" }, toolCallId: "n1" },
      { kind: "tool-result", iteration: 1, toolName: "http-get", success: true, preview: "No tools registered.", toolCallId: "n1" },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 1 })).evidenceDelta).toBe(0);
  });

  it("a substantive non-meta result with new content DOES credit evidenceDelta", () => {
    const contract = toolContract();
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "file-read", args: { path: "./a" }, toolCallId: "s1" },
      { kind: "tool-result", iteration: 1, toolName: "file-read", success: true, preview: "Widget: 1200", toolCallId: "s1" },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 1 })).evidenceDelta).toBe(1);
  });
});

// ── Requirement + deliverable derivation ────────────────────────────────────

describe("assess — requirements + deliverables", () => {
  it("derives satisfied/outstanding from ledger tool + artifact facts", () => {
    const contract = deliverContract();
    const ledger = appendEntries(gatherLedger(1), [
      { kind: "tool-invocation", iteration: 2, toolName: "file-write", args: { path: "/abs/dir/report.md" }, toolCallId: "w1" },
      { kind: "tool-result", iteration: 2, toolName: "file-write", success: true, preview: "ok", toolCallId: "w1" },
      { kind: "artifact", iteration: 2, path: "/abs/dir/report.md", op: "write", toolCallId: "w1" },
    ]);
    const a = assess(contract, ledger, budget({ iteration: 2 }));
    expect(a.requirements.satisfied).toContain("tool:web-search");
    expect(a.requirements.satisfied).toContain("artifact:report.md"); // suffix path match
    expect(a.requirements.outstanding).toContain("artifact:findings.json");
    expect(a.requirements.outstanding).toContain("answer"); // self-critique floor, unverifiable mid-run
    // deliverables
    expect(a.deliverables.produced.map((p) => p.id)).toContain("artifact:report.md");
    expect(a.deliverables.missing.map((m) => m.id)).toContain("artifact:findings.json");
  });

  it("honors explicit requirement ledger entries (satisfied / blocked)", () => {
    const contract = toolContract();
    const ledger = appendEntries(undefined, [
      { kind: "requirement", iteration: 1, requirementId: "answer", status: "satisfied", evidenceRef: "seq:0" },
      { kind: "requirement", iteration: 1, requirementId: "tool:web-search", status: "blocked", reason: "tool unavailable" },
    ]);
    const a = assess(contract, ledger, budget({ iteration: 1 }));
    expect(a.requirements.satisfied).toContain("answer");
    expect(a.requirements.blocked).toContain("tool:web-search");
    expect(a.requirements.outstanding).not.toContain("tool:web-search");
  });

  it("a sub-agent's satisfied/blocked requirement entry never credits the parent's requirement", () => {
    const contract = toolContract();
    const ledger = appendEntries(undefined, [
      { kind: "requirement", iteration: 1, requirementId: "answer", status: "satisfied", pass: "sub-agent:researcher" },
      { kind: "requirement", iteration: 1, requirementId: "tool:web-search", status: "blocked", pass: "sub-agent:researcher" },
    ]);
    const a = assess(contract, ledger, budget({ iteration: 1 }));
    expect(a.requirements.satisfied).not.toContain("answer");
    expect(a.requirements.outstanding).toContain("answer");
    expect(a.requirements.blocked).not.toContain("tool:web-search");
  });

  it("a primary-pass answer still satisfies even when a sub-agent entry sits beside it", () => {
    const ledger = appendEntries(undefined, [
      { kind: "requirement", iteration: 1, requirementId: "answer", status: "blocked", pass: "sub-agent:researcher" },
      { kind: "requirement", iteration: 2, requirementId: "answer", status: "satisfied" },
    ]);
    const a = assess(toolContract(), ledger, budget({ iteration: 2 }));
    expect(a.requirements.satisfied).toContain("answer");
    expect(a.requirements.blocked).not.toContain("answer");
  });

  it("a FAILED call leaves its tool:<name> requirement outstanding; a later success satisfies it", () => {
    const contract = toolContract("file-write");
    const failed = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", args: { path: "a.md" }, toolCallId: "w1" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", success: false, preview: "EACCES", toolCallId: "w1" },
    ]);
    const a1 = assess(contract, failed, budget({ iteration: 1 }));
    expect(a1.requirements.satisfied).not.toContain("tool:file-write");
    expect(a1.requirements.outstanding).toContain("tool:file-write");

    const retried = appendEntries(failed, [
      { kind: "tool-invocation", iteration: 2, toolName: "file-write", args: { path: "a.md" }, toolCallId: "w2" },
      { kind: "tool-result", iteration: 2, toolName: "file-write", success: true, preview: "ok", toolCallId: "w2" },
    ]);
    const a2 = assess(contract, retried, budget({ iteration: 2 }));
    expect(a2.requirements.satisfied).toContain("tool:file-write");
    expect(a2.requirements.outstanding).not.toContain("tool:file-write");
  });

  it("an invocation with no result yet does not satisfy tool:<name>", () => {
    const contract = toolContract("file-write");
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", args: { path: "a.md" }, toolCallId: "w1" },
    ]);
    const a = assess(contract, ledger, budget({ iteration: 1 }));
    expect(a.requirements.outstanding).toContain("tool:file-write");
  });

  it("OutputContains deliverables are missing mid-run (no output visible to the estimator)", () => {
    const contract: RunContract = {
      requirements: [
        {
          id: "output:Summary",
          kind: "question-answered",
          spec: { description: "include Summary", condition: outputContains("Summary"), acceptance: "deterministic" },
        },
      ],
      deliverables: [
        { id: "output:Summary", kind: "answer-section", matcher: outputContains("Summary") },
      ],
      constraints: [],
      horizon: "short",
      postConditions: [outputContains("Summary")],
    };
    const a = assess(contract, gatherLedger(1), budget({ iteration: 1 }));
    expect(a.requirements.outstanding).toContain("output:Summary");
    expect(a.deliverables.missing.map((m) => m.id)).toContain("output:Summary");
  });
});

// ── Health windowing ────────────────────────────────────────────────────────

describe("assess — health", () => {
  it("counts recent failures, consecutive failures and stuck signals", () => {
    const contract = toolContract();
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 3, toolName: "web-search", args: { q: "a" }, toolCallId: "c1" },
      { kind: "tool-result", iteration: 3, toolName: "web-search", success: false, preview: "err", toolCallId: "c1" },
      { kind: "tool-result", iteration: 4, toolName: "web-search", success: false, preview: "err", toolCallId: "c2" },
      { kind: "harness-signal", iteration: 4, signal: "loop-detected", detail: "repetition" },
    ]);
    const a = assess(contract, ledger, budget({ iteration: 4 }));
    expect(a.health.recentFailures).toBe(2);
    expect(a.health.consecutiveFailures).toBe(2);
    expect(a.health.stuckSignals).toBe(1);
  });
});

// ── Arg-normalized failure identity (audit 02-#11 / F3) ─────────────────────

describe("assess — failureArgVariety (F3 arg-normalized identity)", () => {
  const contract = toolContract("file-write");

  it("no trailing failure → 0", () => {
    expect(assess(contract, gatherLedger(3), budget({ iteration: 3 })).health.failureArgVariety).toBe(0);
  });

  it("repeated IDENTICAL bad call (same args) → variety 1 (truly stuck)", () => {
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", args: { content: "x" }, toolCallId: "c1" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", success: false, preview: "missing path", toolCallId: "c1" },
      { kind: "tool-invocation", iteration: 2, toolName: "file-write", args: { content: "x" }, toolCallId: "c2" },
      { kind: "tool-result", iteration: 2, toolName: "file-write", success: false, preview: "missing path", toolCallId: "c2" },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 2 })).health.failureArgVariety).toBe(1);
  });

  it("VARYING args across failures → variety > 1 (exploring, not stuck)", () => {
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", args: { content: "a" }, toolCallId: "c1" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", success: false, preview: "missing path", toolCallId: "c1" },
      { kind: "tool-invocation", iteration: 2, toolName: "file-write", args: { content: "b", path: "x" }, toolCallId: "c2" },
      { kind: "tool-result", iteration: 2, toolName: "file-write", success: false, preview: "missing path", toolCallId: "c2" },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 2 })).health.failureArgVariety).toBeGreaterThan(1);
  });

  it("a trailing SUCCESS ends the streak → 0", () => {
    const ledger = appendEntries(undefined, [
      { kind: "tool-invocation", iteration: 1, toolName: "file-write", args: { content: "a" }, toolCallId: "c1" },
      { kind: "tool-result", iteration: 1, toolName: "file-write", success: false, preview: "missing path", toolCallId: "c1" },
      { kind: "tool-invocation", iteration: 2, toolName: "file-write", args: { content: "b", path: "x" }, toolCallId: "c2" },
      { kind: "tool-result", iteration: 2, toolName: "file-write", success: true, preview: "ok", toolCallId: "c2" },
    ]);
    expect(assess(contract, ledger, budget({ iteration: 2 })).health.failureArgVariety).toBe(0);
  });
});

// ── Determinism ─────────────────────────────────────────────────────────────

describe("assess — determinism", () => {
  it("same (contract, ledger, budget) → deep-equal assessment", () => {
    const contract = deliverContract();
    const ledger = gatherLedger(5);
    const b = budget({ iteration: 5, tokensUsed: 400, tokenLimit: 1000 });
    expect(assess(contract, ledger, b)).toEqual(assess(contract, ledger, b));
  });
});
