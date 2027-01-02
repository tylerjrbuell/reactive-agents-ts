import { describe, expect, test } from "bun:test";
import { foldTurnTrace, initialTurnTrace } from "@reactive-agents/ui-core";
import { hasPriorGroundedTurn, turnReceiptPillOf } from "./turn-receipt-pill.js";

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

  test("tool-backed: a clean run is neutral, a run with a real gap stays amber with the reason", () => {
    const receipt = {
      verdict: "partially-grounded",
      method: "heuristic",
      verifierVerdict: "pass",
      terminatedBy: "end_turn",
      toolCallStats: { ok: 2, failed: 0 },
    };
    expect(turnReceiptPillOf({ receipt })).toMatchObject({ tier: "tool-backed", tone: "neutral", label: "Tool-backed" });

    const capped = turnReceiptPillOf({ receipt: { ...receipt, terminatedBy: "max_iterations" } });
    expect(capped).toMatchObject({ tier: "partial", tone: "warn", label: "Partially grounded" });
    expect(capped?.title).toContain("max_iterations");

    const spilled = turnReceiptPillOf({
      receipt: {
        ...receipt,
        checkVerdict: "failed",
        checkResult: {
          verdict: "failed",
          reason: "1 strong check assertion(s) failed",
          failedAssertions: ["uninspected-spilled-observation"],
        },
      },
    });
    expect(spilled).toMatchObject({ tier: "partial", tone: "warn" });
    expect(spilled?.title).toContain("saved aside and never inspected");

    expect(turnReceiptPillOf({ receipt: { ...receipt, policyRefused: true } })).toMatchObject({ tier: "refused" });
    expect(turnReceiptPillOf({ receipt: { ...receipt, verdict: "tool-grounded", checkVerdict: "verified" } })).toMatchObject({
      tier: "verified",
    });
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

  test("conversation: Turn-2+ zero-tool follow-ups show calm 'From conversation' when an earlier turn was grounded or delivered an AgentMessageCard", () => {
    // Turn 1 (no prior grounded evidence) stays honestly Ungrounded.
    expect(
      turnReceiptPillOf({
        receipt: { verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
        toolCalls: [],
        priorGrounded: false,
      }),
    ).toMatchObject({ tier: "ungrounded", label: "Ungrounded" });

    // Turn 2+ with 0 tool calls and prior grounded evidence shows "From conversation".
    expect(
      turnReceiptPillOf({
        receipt: { verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
        toolCalls: [],
        priorGrounded: true,
      }),
    ).toMatchObject({ tier: "conversation", tone: "neutral", label: "From conversation" });

    // Prior grounded turn detection:
    const turnsToolGrounded = [
      { role: "user" as const, content: "check files" },
      {
        role: "assistant" as const,
        content: "Found 3 files.",
        toolCalls: [{ name: "list-directory", status: "done" }],
        receipt: { verdict: "tool-grounded" },
      },
      { role: "user" as const, content: "which one is largest?" },
      { role: "assistant" as const, content: "index.ts", toolCalls: [], receipt: { verdict: "ungrounded" } },
    ];
    expect(hasPriorGroundedTurn(turnsToolGrounded, 1)).toBe(false);
    expect(hasPriorGroundedTurn(turnsToolGrounded, 3)).toBe(true);

    // Prior AgentMessageCard (delivered autonomous run report) counts as prior grounded evidence.
    const turnsWithAgentCard = [
      {
        role: "assistant" as const,
        content:
          '<agent_message messageId="w1" senderId="wrk_1" kind="handoff" origin="cortex:bot-worker:nightly">\n[Worker report: Nightly audit (nightly) · completed]\nAll checks passed.\nrun.get({ runId: "run_42" })\n</agent_message>',
        toolCalls: [],
      },
      { role: "user" as const, content: "summarize that" },
      { role: "assistant" as const, content: "The nightly audit passed.", toolCalls: [] },
    ];
    expect(hasPriorGroundedTurn(turnsWithAgentCard, 0)).toBe(false);
    expect(hasPriorGroundedTurn(turnsWithAgentCard, 2)).toBe(true);

    // Session with ONLY ungrounded prior turns does NOT count as prior grounded evidence.
    const turnsUngroundedOnly = [
      { role: "user" as const, content: "hi" },
      { role: "assistant" as const, content: "hello", toolCalls: [], receipt: { verdict: "ungrounded" } },
      { role: "user" as const, content: "what about x?" },
      { role: "assistant" as const, content: "x is y", toolCalls: [], receipt: { verdict: "ungrounded" } },
    ];
    expect(hasPriorGroundedTurn(turnsUngroundedOnly, 3)).toBe(false);
  });

  test("meta-tool-only: shows 'Skill / meta-tool only' pill and does not count as prior external grounding", () => {
    const pill = turnReceiptPillOf({
      receipt: { verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
      toolCalls: [{ name: "activate-skill", status: "done" }],
      priorGrounded: true,
    });
    expect(pill).toMatchObject({
      tier: "ungrounded",
      tone: "neutral",
      label: "Skill / meta-tool only",
    });
    expect(pill?.title).toContain("Skill / meta-tool call only");
    expect(pill?.title).toContain("no external workspace or web checks run");

    // A prior turn that only invoked a meta-tool does NOT count as prior external grounding.
    const turnsMetaOnly = [
      { role: "user" as const, content: "activate skill" },
      {
        role: "assistant" as const,
        content: "Skill activated.",
        toolCalls: [{ name: "activate-skill", status: "done" }],
        toolsUsed: ["activate-skill"],
        receipt: { verdict: "ungrounded" },
      },
      { role: "user" as const, content: "follow up" },
      { role: "assistant" as const, content: "answer", toolCalls: [], receipt: { verdict: "ungrounded" } },
    ];
    expect(hasPriorGroundedTurn(turnsMetaOnly, 3)).toBe(false);
  });
});
