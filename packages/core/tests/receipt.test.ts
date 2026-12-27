import { describe, test, expect } from "bun:test";
import { computeTrustReceipt } from "../src/types/receipt.js";

const base = { terminatedBy: "final_answer_tool", goalAchieved: true, abstained: false, success: true, modelId: "qwen3:4b", now: 1000 };

describe("computeTrustReceipt", () => {
  test("tool-grounded when a substantive call succeeded", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [{ name: "calculator", ok: true }] });
    expect(r.verdict).toBe("tool-grounded");
    expect(r.toolsUsed).toEqual(["calculator"]);
    expect(r.toolCallStats).toEqual({ ok: 1, failed: 0 });
  });
  test("ungrounded when zero tool calls", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [] });
    expect(r.verdict).toBe("ungrounded");
  });
  test("partially-grounded when all calls failed", () => {
    const r = computeTrustReceipt({ ...base, toolCalls: [{ name: "web", ok: false }] });
    expect(r.verdict).toBe("partially-grounded");
  });
  test("abstained wins over everything", () => {
    const r = computeTrustReceipt({ ...base, abstained: true, toolCalls: [{ name: "x", ok: true }] });
    expect(r.verdict).toBe("abstained");
  });
  test("verifier pass raises confidence", () => {
    const r = computeTrustReceipt({ ...base, verifierVerdict: "pass", toolCalls: [{ name: "calculator", ok: true }] });
    expect(r.confidence).toBeGreaterThanOrEqual(0.9);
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
  test("all deliverables produced leaves tool-grounded untouched", () => {
    const r = computeTrustReceipt({
      ...base,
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
  test("one empty and one non-empty call is tool-grounded", () => {
    const r = computeTrustReceipt({
      ...base,
      goalAchieved: null,
      toolCalls: [emptyCall, { name: "calculator", ok: true }],
    });
    expect(r.verdict).toBe("tool-grounded");
    expect(r.confidence).toBe(0.8);
  });
  // The third call supplies the evidence, so only the failure's resolution
  // decides the verdict.
  test("an empty success resolves an earlier failure on the same target", () => {
    const r = computeTrustReceipt({
      ...base,
      goalAchieved: null,
      toolCalls: [
        { name: "order-status", ok: false, target: "order-1" },
        emptyCall,
        { name: "calculator", ok: true },
      ],
    });
    expect(r.verdict).toBe("tool-grounded");
  });

  test("without `empty` the receipt is byte-identical to before the field existed", () => {
    const r = computeTrustReceipt({ ...base, verifierVerdict: "pass", toolCalls: [{ name: "calculator", ok: true }] });
    expect(JSON.stringify(r)).toBe(
      '{"verdict":"tool-grounded","method":"heuristic","confidence":0.9,"toolsUsed":["calculator"],' +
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

  test("legitimate domain tool result alongside plumbing tool remains tool-grounded", () => {
    const r = computeTrustReceipt({
      ...base,
      verifierVerdict: "pass",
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
