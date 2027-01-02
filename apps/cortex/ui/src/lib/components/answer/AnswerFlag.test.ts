/** The flag under an answer: shown from the receipt's own fields, absent for a grounded run. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { renderComponent } from "../kit/test-render.js";

const file = join(import.meta.dir, "AnswerFlag.svelte");
const text = (html: string): string => html.replace(/<!--[^]*?-->/g, "").replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

const base = { method: "heuristic", confidence: 0.8, toolsUsed: [], toolCallStats: { ok: 0, failed: 0 }, modelId: "m", computedAt: 1 };

describe("AnswerFlag", () => {
  test("an ungrounded run: a quiet flag that says no tool call backs reported tool output", async () => {
    const html = await renderComponent(file, { runId: "r1", receipt: { ...base, verdict: "ungrounded" }, onOpenReceipt: () => {} });
    expect(html).toContain('data-testid="answer-flag"');
    expect(html).toContain('data-kind="ungrounded"');
    expect(html).toContain('data-tone="neutral"');
    expect(text(html)).toContain("No tool call backs this answer");
    expect(text(html)).toContain("no tool call in this run produced it");
    expect(html).toContain('data-testid="answer-flag-receipt"');
  });

  test("a run whose verifier did not pass: a warning, even with tool calls", async () => {
    const html = await renderComponent(file, {
      runId: "r1",
      receipt: { ...base, verdict: "partially-grounded", toolsUsed: ["web-search"], toolCallStats: { ok: 1, failed: 0 }, verifierVerdict: "reject" },
    });
    expect(html).toContain('data-kind="verifier-did-not-pass"');
    expect(html).toContain('data-tone="warn"');
    expect(text(html)).toContain("The verifier did not pass this answer");
    // No host handler, no link.
    expect(html).not.toContain('data-testid="answer-flag-receipt"');
  });

  test("a partially grounded run names the hole", async () => {
    const html = await renderComponent(file, { runId: "r1", receipt: { ...base, verdict: "partially-grounded", toolCallStats: { ok: 0, failed: 2 } } });
    expect(html).toContain('data-kind="partially-grounded"');
    expect(text(html)).toContain("every call failed");
  });

  test("a clean tool-backed run draws no warning box", async () => {
    const html = await renderComponent(file, {
      runId: "r1",
      receipt: { ...base, verdict: "partially-grounded", toolsUsed: ["web-search"], toolCallStats: { ok: 2, failed: 0 }, verifierVerdict: "pass", terminatedBy: "end_turn" },
    });
    expect(html).not.toContain('data-testid="answer-flag"');
  });

  test("a run whose only tool call returned nothing: the flag grades the run and names that cause", async () => {
    const html = await renderComponent(file, {
      runId: "r1",
      receipt: { ...base, verdict: "partially-grounded", toolsUsed: ["order-status"], toolCallStats: { ok: 1, failed: 0 }, verifierVerdict: "pass", evidenceGaps: ["no-tool-content"] },
    });
    expect(html).toContain('data-kind="partially-grounded"');
    expect(text(html)).toContain("The evidence trail of this run has a hole. The tool calls that succeeded returned nothing");
  });

  test("a grounded run, an abstention and a failed run show no flag", async () => {
    for (const verdict of ["tool-grounded", "abstained", "failed"]) {
      const html = await renderComponent(file, { runId: "r1", receipt: { ...base, verdict, toolsUsed: ["file-read"], toolCallStats: { ok: 1, failed: 0 } } });
      expect(html).not.toContain('data-testid="answer-flag"');
    }
  });

  test("no receipt yet (a reloaded turn before the stored copy answers): no flag", async () => {
    const html = await renderComponent(file, { runId: "r1" });
    expect(html).not.toContain('data-testid="answer-flag"');
  });

  test("suppresses ungrounded 'No tool call backs this answer' flag on Turn-2+ follow-ups backed by prior conversation grounding", async () => {
    const html = await renderComponent(file, {
      runId: "r2",
      receipt: { ...base, verdict: "ungrounded" },
      priorGrounded: true,
      onOpenReceipt: () => {},
    });
    expect(html).not.toContain('data-testid="answer-flag"');
  });
});

describe("answer flag wiring", () => {
  const read = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf8");

  test("a chat answer wears it, and its link opens the Receipt tab", () => {
    const src = read("chat/ChatAssistantTurn.svelte");
    expect(src).toContain("<AnswerFlag");
    expect(src).toContain('onTrace(turn.id, "receipt")');
    expect(read("ChatPanel.svelte")).toContain('setTraceOpen(true, tab ?? "steps")');
  });

  test("a desk run's answer wears it, and its link switches the inspector to the Receipt tab", () => {
    const src = read("RunDetail.svelte");
    expect(src).toContain("<AnswerFlag");
    expect(src).toContain('(tab = "receipt")');
  });
});
