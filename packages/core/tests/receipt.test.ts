import { describe, test, expect } from "bun:test";
import { computeTrustReceipt, type ReceiptCheckEntry } from "../src/types/receipt.js";

const base = { terminatedBy: "final_answer_tool", goalAchieved: true, abstained: false, success: true, modelId: "qwen3:4b", now: 1000 };

describe("computeTrustReceipt", () => {
  test("partially-grounded (<= 0.65) when a substantive call succeeded without verified check", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [{ name: "calculator", ok: true }] });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.confidence).toBeLessThanOrEqual(0.65);
    expect(r.toolsUsed).toEqual(["calculator"]);
    expect(r.toolCallStats).toEqual({ ok: 1, failed: 0 });
  });
  test("tool-grounded when a substantive call succeeded AND checkVerdict is verified", () => {
    const r = computeTrustReceipt({
      ...base,
      checkVerdict: "verified",
      toolCalls: [{ name: "calculator", ok: true }],
    });
    expect(r.verdict).toBe("tool-grounded");
    expect(r.confidence).toBe(0.9);
    expect(r.checkVerdict).toBe("verified");
    expect(r.toolsUsed).toEqual(["calculator"]);
    expect(r.toolCallStats).toEqual({ ok: 1, failed: 0 });
  });
  test("ungrounded with honest confidence <= 0.65 when zero tool calls", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [] });
    expect(r.verdict).toBe("ungrounded");
    expect(r.confidence).toBeLessThanOrEqual(0.65);
  });
  test("partially-grounded when all calls failed", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [{ name: "web", ok: false }] });
    expect(r.verdict).toBe("partially-grounded");
  });
  test("abstained wins over everything", () => {
    const r = computeTrustReceipt({ ...base, abstained: true, toolCalls: [{ name: "x", ok: true }] });
    expect(r.verdict).toBe("abstained");
  });
  test("verifier pass alone does not inflate unverified output to tool-grounded at 0.9", () => {
    const r = computeTrustReceipt({ ...base, verifierVerdict: "pass", toolCalls: [{ name: "calculator", ok: true }] });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.confidence).toBeLessThanOrEqual(0.65);
  });
  test("checkResult.verdict === 'verified' promotes to tool-grounded and attaches checkResult", () => {
    const checkResult = {
      verdict: "verified" as const,
      strength: "strong" as const,
      assertionsRun: 1,
      failedAssertions: [],
      uncoveredClaims: [],
      reason: "all strong checks passed and covered declared claims",
    };
    const r = computeTrustReceipt({
      ...base,
      checkResult,
      toolCalls: [{ name: "calculator", ok: true }],
    });
    expect(r.verdict).toBe("tool-grounded");
    expect(r.confidence).toBe(0.9);
    expect(r.checkVerdict).toBe("verified");
    expect(r.checkResult).toEqual(checkResult);
  });
  test("checkVerdict === 'failed' or 'unverified' never returns tool-grounded", () => {
    for (const checkVerdict of ["unverified", "failed"] as const) {
      const r = computeTrustReceipt({
        ...base,
        verifierVerdict: "pass",
        checkVerdict,
        toolCalls: [{ name: "calculator", ok: true }],
      });
      expect(r.verdict).toBe("partially-grounded");
      expect(r.confidence).toBeLessThanOrEqual(0.65);
      expect(r.checkVerdict).toBe(checkVerdict);
    }
  });

  // ── B2 (meta-loop 4a): deliverables[] passthrough ──
  test("deliverables absent by default (byte-identical to v1)", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [{ name: "calculator", ok: true }] });
    expect(r.deliverables).toBeUndefined();
    expect("deliverables" in r).toBe(false);
  });
  test("empty deliverables array stays absent", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [], deliverables: [] });
    expect(r.deliverables).toBeUndefined();
  });
  test("names missing deliverables verbatim (rw-8 partial: 1 of 3)", () => {
    const r = computeTrustReceipt({
      ...base,
      toolCalls: [{ name: "file-write", ok: true }],
      deliverables: [
        { spec: "produce the file ./report.md", produced: true },
        { spec: "produce the file ./findings.json", produced: false },
        { spec: "produce the file ./sources.md", produced: false },
      ],
    });
    expect(r.deliverables).toHaveLength(3);
    const missing = (r.deliverables ?? []).filter((d) => !d.produced).map((d) => d.spec);
    expect(missing).toEqual([
      "produce the file ./findings.json",
      "produce the file ./sources.md",
    ]);
  });

  // ── Deliverable truth feeds the verdict (2026-07-11) ──
  //
  // Empirical origin: gemma4 reflexion run 01KX99T53WSFS1TW08KAHR89SR — the
  // declared ./show.md was reported `produced:false` while the receipt said
  // `tool-grounded` @0.8 beside `success:true`. `deliverables` was attached to
  // the receipt but never read by the verdict — computed-never-read, inside
  // the artifact whose whole job is honesty.
  test("missing declared deliverable caps the verdict at partially-grounded", () => {
    const r = computeTrustReceipt({
      ...base, // goalAchieved: true — an explicit claim does NOT outrank a missing artifact
      toolCalls: [{ name: "file-write", ok: true }],
      deliverables: [{ spec: "produce the file ./show.md", produced: false }],
    });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.confidence).toBe(0.6);
  });
  test("all deliverables produced leaves tool-grounded untouched when checkVerdict is verified", () => {
    const r = computeTrustReceipt({
      ...base,
      checkVerdict: "verified",
      toolCalls: [{ name: "file-write", ok: true }],
      deliverables: [{ spec: "produce the file ./show.md", produced: true }],
    });
    expect(r.verdict).toBe("tool-grounded");
  });
  test("abstained and failed still outrank the deliverable cap", () => {
    const missing = [{ spec: "produce the file ./x.md", produced: false }];
    const a = computeTrustReceipt({
      ...base,
      abstained: true,
      toolCalls: [],
      deliverables: missing,
    });
    expect(a.verdict).toBe("abstained");
    const f = computeTrustReceipt({
      ...base,
      success: false,
      toolCalls: [],
      deliverables: missing,
    });
    expect(f.verdict).toBe("failed");
  });
});

// ── An empty tool result is not evidence (2026-12-25) ──
//
// Empirical origin: run 01MAPYS429QMCSF0Y6KEWPWT3Y. The only tool call
// succeeded and returned nothing, the model invented an order status, and the
// receipt said `tool-grounded` @0.9: the rule read "a call succeeded" and never
// whether anything came back.
describe("computeTrustReceipt: calls that succeeded and returned nothing", () => {
  const emptyCall = { name: "order-status", ok: true, empty: true, target: "order-1" } as const;

  test("every successful call empty is partially-grounded at 0.6", () => {
    const r = computeTrustReceipt({ ...base, goalAchieved: null, toolCalls: [emptyCall] });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.confidence).toBe(0.6);
  });
  test("a verifier pass does not lift an all-empty run", () => {
    const r = computeTrustReceipt({ ...base, goalAchieved: null, verifierVerdict: "pass", toolCalls: [emptyCall] });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.confidence).toBe(0.6);
  });
  test("goalAchieved true does not lift an all-empty run", () => {
    const r = computeTrustReceipt({ ...base, goalAchieved: true, toolCalls: [emptyCall, { ...emptyCall, target: "order-2" }] });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.confidence).toBe(0.6);
  });
  test("an empty call still counts as ok and still names its tool", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [emptyCall] });
    expect(r.toolCallStats).toEqual({ ok: 1, failed: 0 });
    expect(r.toolsUsed).toEqual(["order-status"]);
  });

  // goalAchieved is null here so the unresolved-failure rule is live: counting
  // the empty call as a failure would turn this partially-grounded.
  test("one empty and one non-empty call is tool-grounded when checkVerdict is verified", () => {
    const r = computeTrustReceipt({
      ...base,
      goalAchieved: null,
      checkVerdict: "verified",
      toolCalls: [emptyCall, { name: "calculator", ok: true }],
    });
    expect(r.verdict).toBe("tool-grounded");
    expect(r.confidence).toBe(0.9);
  });
  // The third call supplies the evidence, so only the failure's resolution
  // decides the verdict.
  test("an empty success resolves an earlier failure on the same target", () => {
    const r = computeTrustReceipt({
      ...base,
      goalAchieved: null,
      checkVerdict: "verified",
      toolCalls: [
        { name: "order-status", ok: false, target: "order-1" },
        emptyCall,
        { name: "calculator", ok: true },
      ],
    });
    expect(r.verdict).toBe("tool-grounded");
  });

  test("without `empty` or `checkVerdict` the receipt omits optional fields cleanly", () => {
    const r = computeTrustReceipt({ ...base, verifierVerdict: "pass", toolCalls: [{ name: "calculator", ok: true }] });
    expect(JSON.stringify(r)).toBe(
      '{"verdict":"partially-grounded","method":"heuristic","confidence":0.6,"toolsUsed":["calculator"],' +
        '"toolCallStats":{"ok":1,"failed":0},"terminatedBy":"final_answer_tool","verifierVerdict":"pass",' +
        '"modelId":"qwen3:4b","computedAt":1000}',
    );
  });

  test("the earlier rules still win in their order", () => {
    const missing = [{ spec: "produce the file ./x.md", produced: false }];
    const all = { ...base, toolCalls: [emptyCall], deliverables: missing };
    expect(computeTrustReceipt({ ...all, abstained: true, success: false }).verdict).toBe("abstained");
    expect(computeTrustReceipt({ ...all, success: false }).verdict).toBe("failed");
    // A non-empty call is present, so the missing deliverable alone lowers it.
    const r = computeTrustReceipt({ ...all, toolCalls: [emptyCall, { name: "calculator", ok: true }] });
    expect(r.verdict).toBe("partially-grounded");
  });
});

// ── Harness/meta plumbing tools are not domain grounding evidence (QA R6) ──
describe("computeTrustReceipt: plumbing tools excluded from returnedContent grounding", () => {
  const emptyDomainCall = { name: "mcp_orders_lookup", ok: true, empty: true, target: "order-42" } as const;

  test("load_mcp_server ok + empty MCP domain tool is NOT tool-grounded", () => {
    const r = computeTrustReceipt({
      ...base,
      verifierVerdict: "pass",
      toolCalls: [{ name: "load_mcp_server", ok: true }, emptyDomainCall],
    });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.confidence).toBe(0.6);
    expect(r.toolsUsed).toEqual(["load_mcp_server", "mcp_orders_lookup"]);
    expect(r.toolCallStats).toEqual({ ok: 2, failed: 0 });
  });

  test("plumbing-only calls (discover-tools, activate-skill, todo, context-status, recall) are not tool-grounded", () => {
    for (const plumbingName of ["load_mcp_server", "discover-tools", "activate-skill", "todo", "context-status", "recall"]) {
      const r = computeTrustReceipt({
        ...base,
        verifierVerdict: "pass",
        toolCalls: [{ name: plumbingName, ok: true }],
      });
      expect(r.verdict).toBe("partially-grounded");
      expect(r.confidence).toBe(0.6);
    }
  });

  test("legitimate domain tool result alongside plumbing tool remains tool-grounded when checkVerdict is verified", () => {
    const r = computeTrustReceipt({
      ...base,
      verifierVerdict: "pass",
      checkVerdict: "verified",
      toolCalls: [
        { name: "load_mcp_server", ok: true },
        { name: "mcp_orders_lookup", ok: true },
      ],
    });
    expect(r.verdict).toBe("tool-grounded");
    expect(r.confidence).toBe(0.9);
  });
});

// ── Honest tool-gap report passthrough (GH #648) ──
describe("computeTrustReceipt: evidenceGaps", () => {
  const read = { name: "file-read", ok: true, target: "a" } as const;
  const failedRead = { name: "file-read", ok: false, target: "b" } as const;
  const emptyRead = { name: "file-read", ok: true, target: "a", empty: true } as const;

  test("names an unresolved tool failure on a run that never claimed the goal", () => {
    const r = computeTrustReceipt({ ...base, goalAchieved: null, toolCalls: [read, failedRead] });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.evidenceGaps).toEqual(["unresolved-tool-failure"]);
  });

  test("names no-tool-content when every successful call returned nothing", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [emptyRead] });
    expect(r.evidenceGaps).toEqual(["no-tool-content"]);
  });

  test("names goal-not-achieved", () => {
    const r = computeTrustReceipt({ ...base, goalAchieved: false, toolCalls: [read] });
    expect(r.evidenceGaps).toEqual(["goal-not-achieved"]);
  });

  test("lists every gap that applies, in a fixed order", () => {
    const r = computeTrustReceipt({ ...base, goalAchieved: false, toolCalls: [emptyRead, failedRead] });
    expect(r.evidenceGaps).toEqual(["unresolved-tool-failure", "no-tool-content", "goal-not-achieved"]);
  });

  test("a clean run with no deterministic check has no key", () => {
    for (const goalAchieved of [true, null]) {
      const r = computeTrustReceipt({ ...base, goalAchieved, toolCalls: [read] });
      expect(r.verdict).toBe("partially-grounded");
      expect("evidenceGaps" in r).toBe(false);
    }
  });

  test("a failure later resolved on the same target leaves no key", () => {
    const r = computeTrustReceipt({
      ...base,
      goalAchieved: null,
      toolCalls: [{ name: "file-read", ok: false, target: "a" }, read],
    });
    expect("evidenceGaps" in r).toBe(false);
  });

  test("a tool-grounded run has no key", () => {
    const r = computeTrustReceipt({ ...base, checkVerdict: "verified", toolCalls: [read] });
    expect(r.verdict).toBe("tool-grounded");
    expect("evidenceGaps" in r).toBe(false);
  });

  test("abstained, failed and ungrounded verdicts have no key", () => {
    const gappy = { ...base, goalAchieved: false, toolCalls: [emptyRead, failedRead] };
    for (const r of [
      computeTrustReceipt({ ...gappy, abstained: true }),
      computeTrustReceipt({ ...gappy, success: false }),
      computeTrustReceipt({ ...base, goalAchieved: false, toolCalls: [] }),
    ]) {
      expect("evidenceGaps" in r).toBe(false);
    }
  });
});

describe("computeTrustReceipt: reportsToolGap passthrough (GH #648)", () => {
  test("stamps reportsToolGap: true when provided and leaves verdict truthfully partially-grounded", () => {
    const r = computeTrustReceipt({
      ...base,
      verifierVerdict: "pass",
      toolCalls: [{ name: "file-read", ok: false, target: "missing.txt" }],
      reportsToolGap: true,
    });
    expect(r.verdict).toBe("partially-grounded");
    expect(r.reportsToolGap).toBe(true);
  });

  test("omits reportsToolGap when false or absent so ordinary receipts stay byte-identical", () => {
    const rFalse = computeTrustReceipt({
      ...base,
      verifierVerdict: "pass",
      toolCalls: [{ name: "file-read", ok: false, target: "missing.txt" }],
      reportsToolGap: false,
    });
    const rAbsent = computeTrustReceipt({
      ...base,
      verifierVerdict: "pass",
      toolCalls: [{ name: "file-read", ok: false, target: "missing.txt" }],
    });
    expect("reportsToolGap" in rFalse).toBe(false);
    expect("reportsToolGap" in rAbsent).toBe(false);
    expect(JSON.stringify(rFalse)).toBe(JSON.stringify(rAbsent));
  });
});

// ── Policy refusal markers & structured checks (QA R13 P1) ──
describe("computeTrustReceipt: policyRefused, failureKind, policyRefusalReason, checks", () => {
  test("stamps policyRefused and failureKind='refused' when any tool call has failureKind='refused'", () => {
    const checks: readonly ReceiptCheckEntry[] = [
      {
        id: "posture-read-only",
        label: "Read-only posture",
        status: "refused",
        evidence: "file-write refused under read-only posture",
        strength: "strong",
      },
    ];
    const r = computeTrustReceipt({
      ...base,
      toolCalls: [{ name: "file-write", ok: false, target: "out.txt", failureKind: "refused" }],
      policyRefusalReason: "Read-only posture prohibits write tools",
      checks,
    });
    expect(r.policyRefused).toBe(true);
    expect(r.failureKind).toBe("refused");
    expect(r.policyRefusalReason).toBe("Read-only posture prohibits write tools");
    expect(r.checks).toEqual(checks);
  });

  test("stamps policyRefused and failureKind='refused' when input.policyRefused is true even without refused toolCalls", () => {
    const r = computeTrustReceipt({
      ...base,
      toolCalls: [],
      policyRefused: true,
      policyRefusalReason: "Blocked by guardrail policy",
    });
    expect(r.policyRefused).toBe(true);
    expect(r.failureKind).toBe("refused");
    expect(r.policyRefusalReason).toBe("Blocked by guardrail policy");
    expect("checks" in r).toBe(false);
  });

  test("omits policyRefused, policyRefusalReason, failureKind, and checks on ordinary non-refused receipts", () => {
    const rOrdinary = computeTrustReceipt({
      ...base,
      verifierVerdict: "pass",
      toolCalls: [{ name: "calculator", ok: true }],
    });
    const rWithDefaults = computeTrustReceipt({
      ...base,
      verifierVerdict: "pass",
      toolCalls: [{ name: "calculator", ok: true }],
      policyRefused: false,
      checks: [],
    });
    expect("policyRefused" in rOrdinary).toBe(false);
    expect("policyRefusalReason" in rOrdinary).toBe(false);
    expect("failureKind" in rOrdinary).toBe(false);
    expect("checks" in rOrdinary).toBe(false);
    expect(JSON.stringify(rWithDefaults)).toBe(JSON.stringify(rOrdinary));
  });

  test("does not stamp policyRefused for non-refused tool failure kinds", () => {
    const r = computeTrustReceipt({
      ...base,
      toolCalls: [{ name: "file-read", ok: false, target: "missing.txt", failureKind: "failed" }],
    });
    expect("policyRefused" in r).toBe(false);
    expect("policyRefusalReason" in r).toBe(false);
    expect("failureKind" in r).toBe(false);
  });
});
