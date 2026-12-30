import { describe, expect, test } from "bun:test";
import { foldTurnTrace, initialTurnTrace } from "@reactive-agents/ui-core";
import { turnReceiptPillOf } from "./turn-receipt-pill.js";

describe("turnReceiptPillOf", () => {
  test("returns null while streaming or when no receipt/refusal exists", () => {
    expect(turnReceiptPillOf({ streaming: true, receipt: { verdict: "ungrounded" } })).toBeNull();
    expect(turnReceiptPillOf({ streaming: false })).toBeNull();
    expect(turnReceiptPillOf({ receipt: { verdict: "tool-grounded" } })).toBeNull();
  });

  test("verified: pluralizes check count from checkResult.assertionsRun or checks array", () => {
    const one = turnReceiptPillOf({
      receipt: {
        verdict: "tool-grounded",
        checkVerdict: "verified",
        checkResult: {
          verdict: "verified",
          strength: "strong",
          assertionsRun: 1,
          failedAssertions: [],
          uncoveredClaims: [],
          reason: "all strong checks passed",
        },
      },
    });
    expect(one).toMatchObject({ tier: "verified", tone: "ok", label: "Verified · 1 check", checkCount: 1 });

    const many = turnReceiptPillOf({
      receipt: {
        verdict: "tool-grounded",
        checkVerdict: "verified",
        checkResult: {
          verdict: "verified",
          strength: "strong",
          assertionsRun: 3,
          failedAssertions: [],
          uncoveredClaims: [],
          reason: "all strong checks passed",
        },
      },
    });
    expect(many).toMatchObject({ tier: "verified", tone: "ok", label: "Verified · 3 checks", checkCount: 3 });
  });

  test("partial: maps unverified/failed checks and partially-grounded verdict honestly", () => {
    const weak = turnReceiptPillOf({
      receipt: {
        verdict: "tool-grounded",
        checkVerdict: "unverified",
        checkResult: {
          verdict: "unverified",
          strength: "weak",
          assertionsRun: 0,
          failedAssertions: [],
          uncoveredClaims: [],
          reason: "weak checks cannot verify claims",
        },
      },
    });
    expect(weak).toMatchObject({ tier: "partial", tone: "warn", label: "Partially grounded" });
    expect(weak?.title).toContain("weak checks cannot verify claims");

    const failed = turnReceiptPillOf({
      receipt: {
        verdict: "tool-grounded",
        checkVerdict: "failed",
        checkResult: {
          verdict: "failed",
          strength: "strong",
          assertionsRun: 2,
          failedAssertions: ["schema-valid"],
          uncoveredClaims: [],
          reason: "1 strong check assertion(s) failed",
        },
      },
    });
    expect(failed).toMatchObject({ tier: "partial", tone: "warn", label: "Partially grounded" });

    const partial = turnReceiptPillOf({
      receipt: { verdict: "partially-grounded" },
    });
    expect(partial).toMatchObject({ tier: "partial", tone: "warn", label: "Partially grounded" });
  });

  test("refused: detects policyRefused, failureKind='refused', and refused tool calls", () => {
    const fromFlag = turnReceiptPillOf({
      receipt: {
        verdict: "failed",
        policyRefused: true,
        policyRefusalReason: "outside working root",
      },
    });
    expect(fromFlag).toMatchObject({ tier: "refused", tone: "bad", label: "Refused by policy" });
    expect(fromFlag?.title).toContain("outside working root");

    const fromFailureKind = turnReceiptPillOf({
      receipt: { verdict: "failed", failureKind: "refused", reason: "blocked shell command" },
    });
    expect(fromFailureKind).toMatchObject({ tier: "refused", tone: "bad", label: "Refused by policy" });

    const fromToolCall = turnReceiptPillOf({
      toolCalls: [{ name: "file-write", status: "failed", failureKind: "refused", error: "outside working root" }],
    });
    expect(fromToolCall).toMatchObject({ tier: "refused", tone: "bad", label: "Refused by policy" });

    let trace = initialTurnTrace();
    trace = foldTurnTrace(trace, { _tag: "ToolCallStarted", toolName: "file-write", callId: "c-refuse" });
    trace = foldTurnTrace(trace, {
      _tag: "ToolCallCompleted",
      toolName: "file-write",
      callId: "c-refuse",
      durationMs: 12,
      success: false,
      error: "outside working root",
      failureKind: "refused",
    });
    expect(trace.calls[0]?.failureKind).toBe("refused");
    const fromFoldedTrace = turnReceiptPillOf({ toolCalls: trace.calls });
    expect(fromFoldedTrace).toMatchObject({ tier: "refused", tone: "bad", label: "Refused by policy" });
  });

  test("ungrounded: maps non-replayed ungrounded receipt to neutral Ungrounded pill", () => {
    const pill = turnReceiptPillOf({ receipt: { verdict: "ungrounded" } });
    expect(pill).toMatchObject({ tier: "ungrounded", tone: "neutral", label: "Ungrounded" });
    expect(turnReceiptPillOf({ receipt: { verdict: "ungrounded", replayed: true } })).toBeNull();
  });
});
