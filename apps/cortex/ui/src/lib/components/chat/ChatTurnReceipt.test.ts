/** Server-render of the chat inspector's Receipt section and of the Run trace tab that holds it. */
import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

// SvelteKit-only module a deep import (MarkdownRich) reads; there is no kit runtime under `bun test`.
mock.module("$app/environment", () => ({ browser: false, dev: false, building: false, version: "test" }));

const section = join(import.meta.dir, "ChatTurnReceipt.svelte");
const drawer = join(import.meta.dir, "..", "ChatTraceDrawer.svelte");
const text = (html: string): string => html.replace(/<!--[^]*?-->/g, "").replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const receipt = {
  verdict: "tool-grounded",
  method: "heuristic",
  confidence: 0.8,
  toolsUsed: ["file-read"],
  toolCallStats: { ok: 1, failed: 0 },
  modelId: "test-model",
  computedAt: 1_800_000_000_000,
};
const signed = { ...receipt, signature: { alg: "ed25519", publicKey: "{}", sig: "s" } };
const turn = (over: Record<string, unknown>) => ({ id: 2, role: "assistant", content: "done", ts: 1, tokensUsed: 5, toolCalls: [], runId: "01RUN", ...over });

describe("ChatTurnReceipt", () => {
  test("live turn: the receipt from the stream, a signed one 'not checked', never valid", async () => {
    const html = await renderComponent(section, { turn: turn({ receipt: signed }) });
    const t = text(html);
    expect(html).toContain('data-testid="chat-turn-receipt"');
    expect(html).toContain('data-source="live"');
    expect(html).toContain('data-testid="receipt-card"');
    expect(html).toContain('data-signature="unchecked"');
    expect(t).toContain("Tool-grounded");
    expect(t).toContain("Signed, not checked");
    expect(t).not.toContain("Signature valid");
    expect(html).toContain('data-testid="chat-receipt-live-note"');
    expect(html).toContain("/run/01RUN");
  });

  test("reloaded turn: the stored copy with the route's signature state", async () => {
    const html = await renderComponent(section, { turn: turn({}), stored: { receipt: signed, signature: "valid", redacted: false } });
    expect(html).toContain('data-source="stored"');
    expect(html).toContain('data-signature="valid"');
    expect(text(html)).toContain("Signature valid");
    expect(html).not.toContain('data-testid="chat-receipt-live-note"');
  });

  test("reloaded turn before the route answers: loading, no card and no signature claim", async () => {
    const html = await renderComponent(section, { turn: turn({}) });
    expect(html).toContain('data-kind="loading"');
    expect(html).not.toContain('data-testid="receipt-card"');
  });

  test("a redacted stored copy says so", async () => {
    const html = await renderComponent(section, { turn: turn({}), stored: { receipt: signed, signature: "invalid", redacted: true } });
    expect(text(html)).toContain("Signature cannot be checked: redacted copy");
  });

  test("no receipt: the empty state with the reason, not an error", async () => {
    const none = await renderComponent(section, { turn: turn({}), stored: { receipt: null } });
    expect(none).toContain('data-state="none"');
    expect(text(none)).toContain("No receipt was stored for this turn's run");
    expect(none).not.toContain('role="alert"');
    const direct = await renderComponent(section, { turn: turn({ runId: undefined }) });
    expect(text(direct)).toContain("This turn started no run with a receipt");
    const live = await renderComponent(section, { turn: turn({ streaming: true }) });
    expect(text(live)).toContain("The receipt is written when the run finishes.");
  });

  test("a continued turn says the receipt is the last run's", async () => {
    const html = await renderComponent(section, { turn: turn({ runId: "01RUN-cont-0a1b2c3d", continuedFrom: "01RUN" }), stored: { receipt, signature: "unsigned", redacted: false } });
    expect(html).toContain('data-testid="chat-receipt-note"');
    expect(text(html)).toContain("The receipt is for the last run of the turn.");
  });

  test("UX #2: ReceiptChecksPanel renders inside ReceiptCard above Provenance and Signature", async () => {
    const withChecks = {
      ...receipt,
      policyRefused: true,
      policyRefusalReason: "outside working root",
      failureKind: "refused",
      checks: [
        { id: "policy-refused:file-write", label: "file-write", status: "refused", evidence: "outside working root" },
      ],
    };
    const html = await renderComponent(section, {
      turn: turn({ receipt: withChecks }),
      stored: { receipt: withChecks, signature: "unsigned", redacted: false },
    });
    const checksIdx = html.indexOf('data-testid="receipt-checks-panel"');
    const provenanceIdx = html.indexOf('data-section="provenance"');
    const signatureIdx = html.indexOf('data-section="signature"');
    expect(checksIdx).toBeGreaterThan(-1);
    expect(provenanceIdx).toBeGreaterThan(-1);
    expect(signatureIdx).toBeGreaterThan(-1);
    expect(checksIdx).toBeLessThan(provenanceIdx);
    expect(checksIdx).toBeLessThan(signatureIdx);
  });

  test("meta-tool-only turn explains skill/meta-tool call honestly instead of claiming no tool calls ran", async () => {
    const ungroundedReceipt = {
      verdict: "ungrounded",
      method: "heuristic",
      confidence: 0,
      toolsUsed: [],
      toolCallStats: { ok: 0, failed: 0 },
      modelId: "test-model",
      computedAt: 1_800_000_000_000,
    };
    const html = await renderComponent(section, {
      turn: turn({
        toolCalls: [{ id: "c1", name: "activate-skill", status: "done" }],
        receipt: ungroundedReceipt,
      }),
      stored: { receipt: ungroundedReceipt, signature: "unsigned", redacted: false },
    });
    const t = text(html);
    expect(html).toContain('data-verdict="ungrounded"');
    expect(t).toContain(
      "Skill / meta-tool call only — no external workspace or web checks run. External claims are not backed by external tools.",
    );
    expect(t).not.toContain("The run made no tool calls");
    expect(html).toContain('data-testid="receipt-checks-caveat"');
    expect(t).toContain("Skill / meta-tool call only — no external workspace or web checks run.");
    expect(html).toContain('data-testid="receipt-meta-tools"');
    expect(t).toContain("Meta-tools: activate-skill (1 ok)");
    expect(t).not.toContain("No tool had a successful call");
  });

  test("meta-tool-only turn with multiple succeeded meta-tools renders multi-tool summary chip and stays Ungrounded", async () => {
    const ungroundedReceipt = {
      verdict: "ungrounded",
      method: "heuristic",
      confidence: 0,
      toolsUsed: [],
      toolCallStats: { ok: 0, failed: 0 },
      modelId: "test-model",
      computedAt: 1_800_000_000_000,
    };
    const html = await renderComponent(section, {
      turn: turn({
        toolCalls: [
          { id: "c1", name: "activate-skill", status: "done" },
          { id: "c2", name: "recall", status: "done" },
          { id: "c3", name: "recall", status: "done" },
        ],
        receipt: ungroundedReceipt,
      }),
      stored: { receipt: ungroundedReceipt, signature: "unsigned", redacted: false },
    });
    const t = text(html);
    expect(html).toContain('data-verdict="ungrounded"');
    expect(t).toContain("Ungrounded");
    expect(t).toContain("Meta-tools: activate-skill (1 ok), recall (2 ok)");
    expect(t).not.toContain("No tool had a successful call");
    expect(t).not.toContain("Tool-grounded");
  });
});

describe("ChatTraceDrawer: the Receipt tab", () => {
  const base = { onClose: () => {}, onWidth: () => {}, width: 448, turns: [], sessionId: "s1", initialTab: "receipt" };

  test("the tab strip lists Receipt after Run trace, selected when opened on it", async () => {
    const html = await renderComponent(drawer, { ...base, turn: turn({ receipt }) });
    expect(html).toContain('id="chat-trace-tab-receipt"');
    expect(html.indexOf('id="chat-trace-tab-trace"')).toBeLessThan(html.indexOf('id="chat-trace-tab-receipt"'));
    expect(html).toMatch(/role="tab"[^>]*id="chat-trace-tab-receipt"[^>]*aria-selected="true"|id="chat-trace-tab-receipt"[^>]*aria-selected="true"/);
    expect(html).toMatch(/id="chat-trace-tab-trace"[^>]*aria-selected="false"/);
    expect(html).toContain('aria-labelledby="chat-trace-tab-receipt"');
  });

  test("the Run trace tab no longer holds the receipt", async () => {
    const html = await renderComponent(drawer, { ...base, initialTab: "trace", turn: turn({ receipt }) });
    expect(html).not.toContain('data-testid="chat-turn-receipt"');
  });

  test("the Receipt tab renders the receipt card (live turn)", async () => {
    const html = await renderComponent(drawer, { ...base, turn: turn({ receipt }) });
    expect(html).toContain('data-testid="chat-turn-receipt"');
    expect(html).toContain('data-verdict="tool-grounded"');
    expect(html).toContain('data-signature="unsigned"');
  });

  test("a streaming turn and a turn with no run show the section with its reason", async () => {
    const live = await renderComponent(drawer, { ...base, turn: turn({ streaming: true }) });
    expect(text(live)).toContain("The receipt is written when the run finishes.");
    const direct = await renderComponent(drawer, { ...base, turn: turn({ runId: undefined }) });
    expect(direct).toContain('data-testid="chat-turn-receipt"');
    expect(text(direct)).toContain("This turn started no run with a receipt");
  });

  test("a turn with no receipt reads 'No receipt for this run' in the tab", async () => {
    const html = await renderComponent(drawer, { ...base, turn: turn({ runId: undefined }) });
    expect(text(html)).toContain("No receipt for this run");
  });

  test("the other tabs do not draw it before the Receipt tab is opened", async () => {
    const html = await renderComponent(drawer, { ...base, initialTab: "context", turn: turn({ receipt }) });
    expect(html).not.toContain('data-testid="chat-turn-receipt"');
  });
});
