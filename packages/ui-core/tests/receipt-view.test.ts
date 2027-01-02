import { describe, expect, it } from "bun:test";
import {
  RECEIPT_FOOTNOTE,
  answerFlagOf,
  isCleanToolBackedReceipt,
  isMetaToolName,
  isMetaToolOnlyRun,
  receiptViewOf,
  type ReceiptPresentView,
} from "../src/state/receipt-view.js";
import type { TrustReceiptWire } from "../src/protocol/events.js";

/** A clean run: the fields `computeTrustReceipt` always writes, nothing optional. */
const clean: TrustReceiptWire = {
  verdict: "tool-grounded",
  method: "heuristic",
  confidence: 0.8,
  toolsUsed: ["file-read", "web-search"],
  toolCallStats: { ok: 3, failed: 1 },
  modelId: "test-model",
  computedAt: Date.UTC(2026, 11, 2, 10, 0, 0),
};

const present = (receipt: unknown, signature?: "valid" | "invalid" | "unsigned" | "unchecked"): ReceiptPresentView => {
  const view = receiptViewOf(receipt, signature ? { signature } : {});
  if (view.state !== "present") throw new Error(`expected a present view, got ${view.state}`);
  return view;
};
const row = (view: ReceiptPresentView, id: string) => [...view.rows, ...view.provenance].find((r) => r.id === id);

describe("receiptViewOf: verdict", () => {
  it("names every verdict value with a tone, and says what it grades", () => {
    const tones = {
      "tool-grounded": "ok",
      "partially-grounded": "warn",
      ungrounded: "neutral",
      abstained: "neutral",
      failed: "bad",
    } as const;
    for (const [verdict, tone] of Object.entries(tones)) {
      const view = present({ ...clean, verdict });
      expect(view.verdict.value).toBe(verdict);
      expect(view.verdict.tone).toBe(tone);
      expect(view.verdict.label.length).toBeGreaterThan(0);
      expect(view.verdict.label).not.toBe(verdict);
      expect(view.verdict.meaning.length).toBeGreaterThan(0);
      expect(view.footnote).toBe(RECEIPT_FOOTNOTE);
    }
    expect(RECEIPT_FOOTNOTE).toContain("not whether the answer is true");
  });

  it("no verdict wording claims the answer is true, correct or verified", () => {
    for (const verdict of ["tool-grounded", "partially-grounded", "ungrounded", "abstained", "failed"]) {
      const { verdict: v } = present({ ...clean, verdict });
      expect(`${v.label} ${v.meaning}`).not.toMatch(/\b(true|correct|accurate|verified|proven)\b/i);
    }
  });

  it("an unknown verdict is shown as written, neutral", () => {
    const view = present({ ...clean, verdict: "some-new-grade" });
    expect(view.verdict.label).toBe("some-new-grade");
    expect(view.verdict.tone).toBe("neutral");
  });

  it("confidence is a whole percentage, and is absent when the receipt has no number", () => {
    expect(present(clean).verdict.confidencePct).toBe(80);
    expect(present({ ...clean, confidence: 0.955 }).verdict.confidencePct).toBe(96);
    expect("confidencePct" in present({ ...clean, confidence: "high" }).verdict).toBe(false);
    expect(present(clean).verdict.method).toBe("heuristic");
  });
});

describe("receiptViewOf: clean run", () => {
  it("shows only what the receipt carries: no deliverables, interventions, effects, replay, fork, hash or end reason", () => {
    const view = present(clean);
    expect(view.rows.map((r) => r.id)).toEqual(["verifierVerdict"]);
    expect(view.deliverables).toEqual([]);
    expect(view.interventions).toEqual([]);
    expect(view.effects).toEqual([]);
    expect(view.provenance.map((r) => r.id)).toEqual(["modelId", "computedAt"]);
    expect(row(view, "modelId")?.value).toBe("test-model");
    expect(row(view, "computedAt")?.value).toBe("2026-12-02T10:00:00.000Z");
    expect(view.tools).toEqual({ used: ["file-read", "web-search"], ok: 3, failed: 1 });
  });

  it("the view has no claims: the receipt has no such field", () => {
    const view = present({ ...clean, claims: [{ text: "x", supported: true }] });
    expect(JSON.stringify({ ...view, rawJson: "" })).not.toContain("claim");
    expect(Object.keys(view).sort()).toEqual(
      ["deliverables", "effects", "footnote", "interventions", "provenance", "rawJson", "rows", "signature", "state", "tools", "verdict"].sort(),
    );
  });

  it("raw JSON is the receipt itself", () => {
    expect(JSON.parse(present(clean).rawJson)).toEqual(clean);
  });
});

describe("receiptViewOf: verifier", () => {
  it("an absent verifier verdict reads 'did not run', never a pass", () => {
    const v = row(present(clean), "verifierVerdict");
    expect(v?.value).toBe("Verifier did not run");
    expect(v?.tone).toBe("neutral");
    expect(v?.detail).toContain("Not the same as a pass");
  });

  it("pass, reject and escalate each read with their own tone", () => {
    expect(row(present({ ...clean, verifierVerdict: "pass" }), "verifierVerdict")).toMatchObject({ value: "pass", tone: "ok" });
    expect(row(present({ ...clean, verifierVerdict: "reject" }), "verifierVerdict")).toMatchObject({ value: "reject", tone: "bad" });
    expect(row(present({ ...clean, verifierVerdict: "escalate" }), "verifierVerdict")).toMatchObject({ value: "escalate", tone: "warn" });
  });
});

describe("receiptViewOf: optional sections", () => {
  const full = {
    ...clean,
    verdict: "partially-grounded",
    terminatedBy: "final_answer",
    configHash: "abc123",
    forkedFrom: "run-0",
    deliverables: [
      { spec: "produce the file ./report.md", produced: true },
      { spec: "produce the file ./data.csv", produced: false },
    ],
    interventions: [
      { actor: "exit-gate", authorityClass: "deterministic", evidence: "required tool not called", whatChanged: "redirected to call file-write", iter: 4 },
    ],
    effects: [
      { toolName: "file-write", argsJson: "{}", status: "recovered", effectId: "e1", iteration: 2 },
      { toolName: "http-post", argsJson: "{}", status: "ambiguous-then-replayed", effectId: "e2", iteration: 3 },
    ],
  };

  it("deliverables say produced or missing", () => {
    expect(present(full).deliverables).toEqual([
      { spec: "produce the file ./report.md", produced: true },
      { spec: "produce the file ./data.csv", produced: false },
    ]);
  });

  it("an intervention carries actor, authority class, what changed, evidence and iteration", () => {
    expect(present(full).interventions).toEqual([
      {
        id: "intervention-0",
        actor: "exit-gate",
        authorityClass: "deterministic",
        whatChanged: "redirected to call file-write",
        evidence: "required tool not called",
        iteration: 4,
      },
    ]);
  });

  it("recovered effects say whether the tool ran again", () => {
    const [a, b] = present(full).effects;
    expect(a).toMatchObject({ id: "e1", toolName: "file-write", status: "recovered", iteration: 2 });
    expect(a?.meaning).toContain("did not run again");
    expect(b?.meaning).toContain("ran it again");
  });

  it("end reason, fork lineage and config hash appear when present", () => {
    const view = present(full);
    expect(row(view, "terminatedBy")?.value).toBe("final_answer");
    expect(row(view, "forkedFrom")?.value).toBe("run-0");
    expect(row(view, "configHash")?.value).toBe("abc123");
  });

  it("a replayed answer says no model or tool ran", () => {
    const view = present({ ...clean, verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 }, replayed: true });
    expect(view.verdict.meaning).toContain("replayed from the semantic cache");
    expect(row(view, "replayed")?.tone).toBe("warn");
    expect(row(present(clean), "replayed")).toBeUndefined();
  });
});

describe("receiptViewOf: signature", () => {
  const signed = { ...clean, signature: { alg: "ed25519", publicKey: "{}", sig: "abc" } };

  it("an unsigned receipt says unsigned and how to sign and verify", () => {
    const s = present(clean).signature;
    expect(s.state).toBe("unsigned");
    expect(s.label).toBe("Unsigned");
    expect(s.detail).toContain(".withReceiptSigning()");
    expect(s.detail).toContain("RA_RECEIPT_KEY");
    expect(s.detail).toContain("verifyReceipt");
  });

  it("a checked signature reads valid or invalid", () => {
    expect(present(signed, "valid").signature).toMatchObject({ state: "valid", tone: "ok", alg: "ed25519" });
    expect(present(signed, "invalid").signature).toMatchObject({ state: "invalid", tone: "bad", alg: "ed25519" });
    expect(present(signed, "valid").signature.detail).toContain("never says the answer is correct");
  });

  it("a signed receipt nobody checked is never shown as valid", () => {
    expect(present(signed).signature.state).toBe("unchecked");
    expect(present(signed, "unsigned").signature.state).toBe("unchecked");
  });

  it("a receipt without a signature is unsigned even when a caller says valid", () => {
    expect(present(clean, "valid").signature.state).toBe("unsigned");
  });
});

describe("receiptViewOf: no receipt and malformed input", () => {
  it("nothing stored gives the empty state", () => {
    for (const nothing of [undefined, null]) {
      const view = receiptViewOf(nothing);
      expect(view.state).toBe("none");
      if (view.state === "none") expect(view.title).toBe("No receipt for this run");
    }
  });

  it("the caller's reason replaces the general sentence of the empty state", () => {
    const view = receiptViewOf(null, { noneReason: "This turn is paused on an approval." });
    expect(view).toMatchObject({ state: "none", detail: "This turn is paused on an approval." });
    const general = receiptViewOf(null);
    expect(general.state === "none" && general.detail).toContain("A receipt is kept when a run reaches its end");
  });

  it("a redacted stored copy says why a signed receipt no longer matches, and never reads valid", () => {
    const signed = { verdict: "tool-grounded", signature: { alg: "ed25519", publicKey: "{}", sig: "s" } };
    const view = receiptViewOf(signed, { signature: "invalid", redacted: true });
    if (view.state !== "present") throw new Error("expected present");
    expect(view.signature).toMatchObject({ state: "invalid", tone: "warn", label: "Signature cannot be checked: redacted copy" });
    expect(view.signature.detail).toContain("secret value was removed");
    const plain = receiptViewOf(signed, { signature: "invalid" });
    expect(plain.state === "present" && plain.signature.label).toBe("Signature invalid");
    const unsigned = receiptViewOf({ verdict: "failed" }, { redacted: true });
    expect(unsigned.state === "present" && unsigned.signature).toMatchObject({ state: "unsigned" });
    expect(unsigned.state === "present" && unsigned.signature.detail).toContain("secret value was removed");
  });

  it("a value that is not a receipt is unreadable, not a guess", () => {
    for (const bad of ["tool-grounded", 3, [], {}, { verdict: 1 }, { confidence: 0.9 }]) {
      expect(receiptViewOf(bad).state).toBe("unreadable");
    }
  });

  it("damaged optional fields are left out", () => {
    const view = present({
      verdict: "failed",
      toolsUsed: "file-read",
      toolCallStats: null,
      deliverables: [{ spec: 1, produced: true }, "x", { spec: "a", produced: "yes" }],
      interventions: [{ authorityClass: "lexical" }, null],
      effects: [{ toolName: "t" }],
      computedAt: "yesterday",
      signature: "sig",
    });
    expect(view.tools).toEqual({ used: [] });
    expect(view.deliverables).toEqual([]);
    expect(view.interventions).toEqual([]);
    expect(view.effects).toEqual([]);
    expect(view.provenance).toEqual([]);
    expect(view.signature.state).toBe("unsigned");
  });
});

describe("receiptViewOf: run-level wording", () => {
  it("tool-grounded says it grades the run, not each statement of the answer", () => {
    const { meaning } = present(clean).verdict;
    expect(meaning).toContain("grades the run as a whole");
    expect(meaning).toContain("each statement in the answer");
  });

  it("ungrounded no longer stops at 'expected': it says tool output in the answer has no call behind it", () => {
    const { meaning } = present({ ...clean, verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } }).verdict;
    expect(meaning).toContain("expected for a question that needs no tools");
    expect(meaning).toContain("If the answer reports tool output, no tool call in this run backs it.");
  });

  it("meta-tool-only ungrounded runs explain that only skill/meta-tools ran without promoting the verdict", () => {
    expect(isMetaToolName("activate-skill")).toBe(true);
    expect(isMetaToolName("load_mcp_server")).toBe(true);
    expect(isMetaToolName("final-answer")).toBe(true);
    expect(isMetaToolName("file-read")).toBe(false);
    expect(isMetaToolOnlyRun(["activate-skill"])).toBe(true);
    expect(isMetaToolOnlyRun(["activate-skill", "load_mcp_server", "brief"])).toBe(true);
    expect(isMetaToolOnlyRun(["activate-skill", "file-read"])).toBe(false);
    expect(isMetaToolOnlyRun([])).toBe(false);

    const expectedMeaning =
      "Skill / meta-tool call only — no external workspace or web checks run. External claims are not backed by external tools.";
    expect(expectedMeaning).not.toMatch(/\b(true|correct|accurate|verified|proven)\b/i);

    // Via options.invokedTools (receipt.toolsUsed omits meta-tools)
    const viaOptions = receiptViewOf(
      { ...clean, verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
      { invokedTools: ["activate-skill"] },
    );
    if (viaOptions.state !== "present") throw new Error("expected present");
    expect(viaOptions.verdict.value).toBe("ungrounded");
    expect(viaOptions.verdict.label).toBe("Ungrounded");
    expect(viaOptions.verdict.tone).toBe("neutral");
    expect(viaOptions.verdict.meaning).toBe(expectedMeaning);

    // Via receipt.toolsUsed containing only meta-tools
    const viaReceipt = present({ ...clean, verdict: "ungrounded", toolsUsed: ["activate-skill", "brief"], toolCallStats: { ok: 2, failed: 0 } });
    expect(viaReceipt.verdict.value).toBe("ungrounded");
    expect(viaReceipt.verdict.meaning).toBe(expectedMeaning);

    // When an external tool also ran, do not label as meta-tool-only
    const mixed = receiptViewOf(
      { ...clean, verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
      { invokedTools: ["activate-skill", "web-search"] },
    );
    if (mixed.state !== "present") throw new Error("expected present");
    expect(mixed.verdict.meaning).not.toBe(expectedMeaning);
  });

  it("populates muted meta-tool summary when toolsUsed is empty and meta-tools succeeded, keeping Ungrounded", () => {
    const single = receiptViewOf(
      { ...clean, verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
      {
        invokedTools: ["activate-skill"],
        invokedToolCalls: [{ name: "activate-skill", status: "done" }],
      },
    );
    if (single.state !== "present") throw new Error("expected present");
    expect(single.verdict.value).toBe("ungrounded");
    expect(single.verdict.label).toBe("Ungrounded");
    expect(single.tools.used).toEqual([]);
    expect(single.tools.metaTools).toEqual([{ name: "activate-skill", ok: 1 }]);
    expect(single.tools.metaSummary).toBe("Meta-tools: activate-skill (1 ok)");

    const multi = receiptViewOf(
      { ...clean, verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
      {
        invokedTools: ["activate-skill", "recall"],
        invokedToolCalls: [
          { name: "activate-skill", status: "done" },
          { name: "recall", status: "done" },
          { name: "recall", status: "done" },
          { name: "brief", status: "failed", error: "nope" },
        ],
      },
    );
    if (multi.state !== "present") throw new Error("expected present");
    expect(multi.tools.metaTools).toEqual([
      { name: "activate-skill", ok: 1 },
      { name: "recall", ok: 2 },
    ]);
    expect(multi.tools.metaSummary).toBe("Meta-tools: activate-skill (1 ok), recall (2 ok)");

    // When external toolsUsed is non-empty, metaSummary is omitted
    const withExternal = receiptViewOf(clean, {
      invokedTools: ["activate-skill", "file-read"],
      invokedToolCalls: [
        { name: "activate-skill", status: "done" },
        { name: "file-read", status: "done" },
      ],
    });
    if (withExternal.state !== "present") throw new Error("expected present");
    expect(withExternal.tools.metaSummary).toBeUndefined();
    expect(withExternal.tools.metaTools).toBeUndefined();
  });

  it("partially-grounded names only the exact predicate(s) that lowered the grade without contradicting receipt facts", () => {
    // 1. Missing declared deliverable only
    const missing = present({
      ...clean,
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolCallStats: { ok: 1, failed: 0 },
      deliverables: [{ spec: "./out.md", produced: false }],
    }).verdict.meaning;
    expect(missing).toContain("a declared deliverable is missing");
    expect(missing).not.toContain("the verifier did not pass");
    expect(missing).not.toContain("no tool call succeeded");
    expect(missing).not.toContain("a tool failure was left unresolved");

    // 2. Rejected / escalated verifier only
    for (const verifierVerdict of ["reject", "escalate"]) {
      const m = present({
        ...clean,
        verdict: "partially-grounded",
        verifierVerdict,
        toolCallStats: { ok: 1, failed: 0 },
      }).verdict.meaning;
      expect(m).toContain("the verifier did not pass the answer");
      expect(m).not.toContain("a declared deliverable is missing");
      expect(m).not.toContain("no tool call succeeded");
      expect(m).not.toContain("a tool failure was left unresolved");
    }

    // 3. Deterministic check failed (with and without explicit reason)
    const checkFailDefault = present({
      ...clean,
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolCallStats: { ok: 1, failed: 0 },
      checkVerdict: "failed",
    }).verdict.meaning;
    expect(checkFailDefault).toContain("a deterministic check failed");
    expect(checkFailDefault).not.toContain("the verifier did not pass");
    expect(checkFailDefault).not.toContain("no tool call succeeded");
    expect(checkFailDefault).not.toContain("a tool failure was left unresolved");

    const checkFailReason = present({
      ...clean,
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolCallStats: { ok: 1, failed: 0 },
      checkResult: { verdict: "failed", reason: "checksum mismatch" },
    }).verdict.meaning;
    expect(checkFailReason).toContain("checksum mismatch");
    expect(checkFailReason).not.toContain("the verifier did not pass");
    expect(checkFailReason).not.toContain("a tool failure was left unresolved");

    // 4. Deterministic check unverified (with and without explicit reason)
    const checkUnverifiedDefault = present({
      ...clean,
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolCallStats: { ok: 1, failed: 0 },
      checkVerdict: "unverified",
    }).verdict.meaning;
    expect(checkUnverifiedDefault).toContain("deterministic checks did not verify all claims");
    expect(checkUnverifiedDefault).not.toContain("the verifier did not pass");
    expect(checkUnverifiedDefault).not.toContain("no tool call succeeded");
    expect(checkUnverifiedDefault).not.toContain("a tool failure was left unresolved");

    const checkUnverifiedReason = present({
      ...clean,
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolCallStats: { ok: 1, failed: 0 },
      checkResult: { verdict: "unverified", reason: "2 claims lack tool evidence" },
    }).verdict.meaning;
    expect(checkUnverifiedReason).toContain("2 claims lack tool evidence");
    expect(checkUnverifiedReason).not.toContain("the verifier did not pass");

    // 5. All tool calls failed
    const allFailed = present({
      ...clean,
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolCallStats: { ok: 0, failed: 2 },
    }).verdict.meaning;
    expect(allFailed).toContain("no tool call succeeded");
    expect(allFailed).not.toContain("the verifier did not pass");
    expect(allFailed).not.toContain("a tool failure was left unresolved");
    expect(allFailed).not.toContain("a declared deliverable is missing");

    // 6. Partial tool failures (ok >= 1, failed >= 1)
    const partialFail = present({
      ...clean,
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolCallStats: { ok: 2, failed: 1 },
      evidenceGaps: ["unresolved-tool-failure"],
    }).verdict.meaning;
    expect(partialFail).toContain("a tool failure was left unresolved");
    expect(partialFail).not.toContain("the verifier did not pass");
    expect(partialFail).not.toContain("no tool call succeeded");
    expect(partialFail).not.toContain("a declared deliverable is missing");

    // 7. Multiple predicates combine cleanly without unrelated clauses
    const combined = present({
      ...clean,
      verdict: "partially-grounded",
      verifierVerdict: "reject",
      toolCallStats: { ok: 2, failed: 1 },
      evidenceGaps: ["unresolved-tool-failure"],
      deliverables: [{ spec: "./report.md", produced: false }],
    }).verdict.meaning;
    expect(combined).toContain("a declared deliverable is missing");
    expect(combined).toContain("the verifier did not pass the answer");
    expect(combined).toContain("a tool failure was left unresolved");
    expect(combined).not.toContain("no tool call succeeded");

    // 8. Passing calls (ok >= 1, failed === 0), no recorded gap and no recorded ending: neutral fallback
    for (const [verifierVerdict, reason] of [
      ["pass", "no specific cause was recorded"],
      [undefined, "the verifier did not run"],
    ] as const) {
      const passingOnly = present({
        ...clean,
        verdict: "partially-grounded",
        ...(verifierVerdict !== undefined ? { verifierVerdict } : {}),
        toolCallStats: { ok: 1, failed: 0 },
      }).verdict.meaning;
      expect(passingOnly).toContain(reason);
      expect(passingOnly).not.toContain("returned nothing");
      expect(passingOnly).not.toContain("the verifier did not pass");
      expect(passingOnly).not.toContain("a declared deliverable is missing");
      expect(passingOnly).not.toContain("no tool call succeeded");
      expect(passingOnly).not.toContain("a tool failure was left unresolved");
      expect(passingOnly).not.toMatch(/\b(true|correct|accurate|verified|proven)\b/i);
    }
  });
});

describe("answerFlagOf", () => {
  const flag = (over: Record<string, unknown>) => answerFlagOf({ ...clean, ...over });

  it("flags an ungrounded run quietly, and says what that means for reported tool output", () => {
    const f = flag({ verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } });
    expect(f?.kind).toBe("ungrounded");
    expect(f?.tone).toBe("neutral");
    expect(f?.reason).toContain("no tool call in this run produced it");
  });

  /** A heuristic run with tool calls and no deterministic check configured. */
  const toolBacked = {
    verdict: "partially-grounded",
    verifierVerdict: "pass",
    terminatedBy: "end_turn",
    toolCallStats: { ok: 2, failed: 0 },
  } as const;
  const viewOf = (over: Record<string, unknown>) => present({ ...clean, ...toolBacked, ...over }).verdict;

  it("(a) a clean tool-backed run reads Tool-backed, neutral, with no flag", () => {
    for (const terminatedBy of ["end_turn", "final_answer", "final_answer_tool"]) {
      for (const failed of [0, 1]) {
        const over = { ...toolBacked, terminatedBy, toolCallStats: { ok: 2, failed } };
        expect(isCleanToolBackedReceipt({ ...clean, ...over })).toBe(true);
        expect(viewOf(over).label).toBe("Tool-backed");
        expect(viewOf(over).tone).toBe("neutral");
        expect(viewOf(over).meaning).not.toMatch(/\b(true|correct|accurate|verified|proven)\b/i);
        expect(flag(over)).toBeUndefined();
      }
    }
  });

  it("(b) a run whose deterministic checks verified is not Tool-backed", () => {
    const over = { ...toolBacked, verdict: "tool-grounded", checkVerdict: "verified" };
    expect(isCleanToolBackedReceipt({ ...clean, ...over })).toBe(false);
    expect(viewOf(over).label).toBe("Tool-grounded");
    expect(flag(over)).toBeUndefined();
  });

  it("(c) a real evidence gap stays amber and names the specific reason", () => {
    const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ checkVerdict: "failed", checkResult: { verdict: "failed", reason: "checksum mismatch" } }, "checksum mismatch"],
      [
        {
          checkVerdict: "failed",
          checkResult: { verdict: "failed", reason: "1 strong check assertion(s) failed", failedAssertions: ["uninspected-spilled-observation"] },
        },
        "saved aside and never inspected",
      ],
      [{ checks: [{ id: "c", label: "schema", status: "warn", evidence: "x" }] }, "a check did not pass (schema)"],
      [{ terminatedBy: "max_iterations" }, "did not end normally (max_iterations)"],
      [{ toolCallStats: { ok: 0, failed: 0 } }, "no tool call succeeded"],
      [{ evidenceGaps: ["no-tool-content"] }, "returned nothing"],
      [{ evidenceGaps: ["unresolved-tool-failure"], toolCallStats: { ok: 1, failed: 1 } }, "left unresolved"],
      [{ evidenceGaps: ["goal-not-achieved"] }, "did not reach its goal"],
      [{ verifierVerdict: undefined }, "the verifier did not run"],
      [{ deliverables: [{ spec: "./a.md", produced: false }] }, "deliverable"],
    ];
    for (const [over, reason] of cases) {
      const receipt = { ...toolBacked, ...over };
      expect(isCleanToolBackedReceipt({ ...clean, ...receipt })).toBe(false);
      expect(viewOf(receipt).label).toBe("Partially grounded");
      expect(viewOf(receipt).tone).toBe("warn");
      expect(viewOf(receipt).meaning).toContain(reason);
      expect(flag(receipt)?.tone).toBe("warn");
      expect(flag(receipt)?.reason.toLowerCase()).toContain(reason.toLowerCase());
    }
  });

  it("(c) never claims calls returned nothing or a failure was unresolved without the recorded gap", () => {
    const reason = flag({ ...toolBacked, terminatedBy: undefined, toolCallStats: { ok: 2, failed: 1 } })?.reason;
    expect(reason).toContain("1 tool call failed");
    expect(reason).not.toContain("returned nothing");
    expect(reason).not.toContain("unresolved");
  });

  it("(d) a policy refusal reads Refused by policy and draws no flag", () => {
    const over = { ...toolBacked, policyRefused: true };
    expect(isCleanToolBackedReceipt({ ...clean, ...over })).toBe(false);
    expect(viewOf(over).label).toBe("Refused by policy");
    expect(flag(over)).toBeUndefined();
    expect(flag({ ...over, verifierVerdict: "reject" })).toBeUndefined();
  });

  it("flags a partially grounded run with the reason the receipt gives", () => {
    expect(flag({ verdict: "partially-grounded", deliverables: [{ spec: "./a.md", produced: false }] })?.reason).toContain("deliverable");
    expect(flag({ verdict: "partially-grounded", toolCallStats: { ok: 0, failed: 2 } })?.reason).toContain("every call failed");
    expect(flag({ verdict: "partially-grounded" })?.kind).toBe("partially-grounded");
    expect(flag({ verdict: "partially-grounded" })?.tone).toBe("warn");
  });

  it("names empty tool results as a cause when the only call succeeded and the verifier passed, without contradicting failed === 0", () => {
    const f = flag({
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolsUsed: ["order-status"],
      toolCallStats: { ok: 1, failed: 0 },
      evidenceGaps: ["no-tool-content"],
    });
    expect(f?.kind).toBe("partially-grounded");
    expect(f?.reason).toContain("The tool calls that succeeded returned nothing");
    expect(f?.reason).not.toContain("a tool failure was left unresolved");
    // A verifier that did not pass has its own flag, so no failed check can be the cause here.
    expect(f?.reason).not.toMatch(/check|verifier/i);

    const withFailure = flag({
      verdict: "partially-grounded",
      verifierVerdict: "pass",
      toolsUsed: ["order-status"],
      toolCallStats: { ok: 2, failed: 1 },
      evidenceGaps: ["unresolved-tool-failure"],
    });
    expect(withFailure?.kind).toBe("partially-grounded");
    expect(withFailure?.reason).toContain("tool failure was left unresolved");
    expect(withFailure?.reason).not.toContain("every call failed");
  });

  it("the partially-grounded title grades the run, so it holds for an invented answer and for an honest 'nothing came back'", () => {
    for (const over of [
      { toolCallStats: { ok: 1, failed: 0 }, verifierVerdict: "pass" },
      { toolCallStats: { ok: 0, failed: 1 } },
      { toolCallStats: { ok: 2, failed: 1 } },
      { deliverables: [{ spec: "./a.md", produced: false }] },
    ]) {
      const f = flag({ verdict: "partially-grounded", ...over });
      expect(f?.title).toBe("The evidence trail of this run has a hole");
      expect(f?.title).not.toMatch(/answer/i);
    }
    expect(flag({ verdict: "partially-grounded", toolCallStats: { ok: 0, failed: 1 } })?.reason).toBe(
      "No tool call succeeded (every call failed).",
    );
  });

  it("flags a verifier that rejected or escalated the answer, even when tools ran", () => {
    for (const verifierVerdict of ["reject", "escalate"]) {
      const f = flag({ verdict: "partially-grounded", verifierVerdict });
      expect(f?.kind).toBe("verifier-did-not-pass");
      expect(f?.tone).toBe("warn");
    }
  });

  it("does not flag a grounded run, a passing verifier, an abstention, a failed run or a replay", () => {
    expect(flag({})).toBeUndefined();
    expect(flag({ verifierVerdict: "pass" })).toBeUndefined();
    expect(flag({ verdict: "abstained" })).toBeUndefined();
    expect(flag({ verdict: "failed" })).toBeUndefined();
    expect(flag({ verdict: "ungrounded", replayed: true })).toBeUndefined();
  });

  it("does not flag an honest tool-gap report (reportsToolGap: true) after a failed or empty tool result (GH #648)", () => {
    expect(
      flag({ verdict: "partially-grounded", verifierVerdict: "pass", toolCallStats: { ok: 0, failed: 1 }, reportsToolGap: true }),
    ).toBeUndefined();
    expect(
      flag({ verdict: "partially-grounded", verifierVerdict: "pass", toolCallStats: { ok: 1, failed: 0 }, reportsToolGap: true }),
    ).toBeUndefined();
    // An invented answer after the same failed/empty tool lacks reportsToolGap and stays flagged.
    expect(
      flag({ verdict: "partially-grounded", verifierVerdict: "pass", toolCallStats: { ok: 0, failed: 1 } })?.kind,
    ).toBe("partially-grounded");
    // A missing declared deliverable or verifier rejection still flags even if reportsToolGap were set.
    expect(
      flag({
        verdict: "partially-grounded",
        deliverables: [{ spec: "./a.md", produced: false }],
        reportsToolGap: true,
      })?.kind,
    ).toBe("partially-grounded");
    expect(
      flag({ verdict: "partially-grounded", verifierVerdict: "reject", reportsToolGap: true })?.kind,
    ).toBe("verifier-did-not-pass");
  });

  it("does not flag what is not a receipt", () => {
    expect(answerFlagOf(null)).toBeUndefined();
    expect(answerFlagOf("tool-grounded")).toBeUndefined();
    expect(answerFlagOf({ confidence: 1 })).toBeUndefined();
  });

  it("never claims the answer is true, correct or verified", () => {
    for (const over of [{ verdict: "ungrounded" }, { verdict: "partially-grounded" }, { verifierVerdict: "reject" }]) {
      const f = flag(over);
      expect(`${f?.title} ${f?.reason}`).not.toMatch(/\b(true|correct|accurate|verified|proven)\b/i);
    }
  });
});
