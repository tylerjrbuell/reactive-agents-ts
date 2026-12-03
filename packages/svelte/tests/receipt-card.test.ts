/** Rendered-component pins for the receipt card: SSR under bun, no DOM. */
import { describe, expect, test } from "bun:test";
import { registerSvelteLoader, renderToHtml } from "./render.js";

registerSvelteLoader();
const { ReceiptCard } = await import("../src/components/index.js");

const clean = {
  verdict: "tool-grounded",
  method: "heuristic",
  confidence: 0.8,
  toolsUsed: ["file-read"],
  toolCallStats: { ok: 2, failed: 0 },
  modelId: "test-model",
  computedAt: Date.UTC(2026, 11, 2, 10, 0, 0),
};
const card = (props: Record<string, unknown>): string =>
  renderToHtml(ReceiptCard, props as never).replace(/<!--[^]*?-->/g, "");
const text = (html: string): string => html.replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const sections = (html: string): string[] => [...html.matchAll(/data-section="([a-z]+)"/g)].map((m) => m[1] ?? "");

describe("ReceiptCard", () => {
  test("a clean unsigned receipt: verdict, what it grades, verifier did not run, tools, how to sign", () => {
    const html = card({ receipt: clean });
    const t = text(html);
    expect(html).toContain('data-verdict="tool-grounded"');
    expect(html).toContain('data-signature="unsigned"');
    expect(t).toContain("Tool-grounded");
    expect(t).toContain("grades the evidence trail of this run, not whether the answer is true");
    expect(t).toContain("80%");
    expect(t).toContain("in the verdict, not in the answer");
    expect(t).toContain("Verifier did not run");
    expect(t).toContain("file-read");
    expect(t).toContain("Unsigned");
    expect(t).toContain(".withReceiptSigning()");
    expect(t).toContain("RA_RECEIPT_KEY");
    expect(t).toContain("verifyReceipt");
    expect(sections(html)).toEqual(["tools", "provenance", "signature"]);
  });

  test("the tools line reads right for one call, and a host can reword the counts", () => {
    const one = { ...clean, toolCallStats: { ok: 1, failed: 0 } };
    const line = (props: Record<string, unknown>): string => text(/<section[^>]*data-section="tools"[^>]*>([^]*?)<\/p>/.exec(card(props))?.[1] ?? "").trim();
    expect(line({ receipt: one })).toBe("Tools used calls ok: 1 , calls failed: 0");
    expect(line({ receipt: one })).not.toContain("1 calls");
    expect(card({ receipt: one })).toMatch(/calls ok: <span class="mono[^"]*">1<\/span>/);
    expect(line({ receipt: clean })).toBe("Tools used calls ok: 2 , calls failed: 0");
    expect(line({ receipt: one, labels: { callsOk: "{n} gelungen", callsFailed: "{n} fehlgeschlagen" } })).toBe("Tools used 1 gelungen, 0 fehlgeschlagen");
    // A label written for 0.20.0 (no {n}) still follows its number.
    expect(line({ receipt: clean, labels: { callsOk: "calls ok", callsFailed: "calls failed" } })).toBe("Tools used 2 calls ok, 0 calls failed");
  });

  test("the raw JSON is on the card with a copy action", () => {
    const html = card({ receipt: clean });
    expect(html).toContain('data-action="copy"');
    expect(text(html)).toContain("Copy raw JSON");
    const raw = /data-testid="receipt-raw"[^>]*>([^<]*)</.exec(html)?.[1] ?? "";
    expect(JSON.parse(raw.replace(/&quot;/g, '"'))).toEqual(clean);
  });

  test("deliverables, interventions and recovered effects draw only when the receipt has them", () => {
    const html = card({
      receipt: {
        ...clean,
        verdict: "partially-grounded",
        verifierVerdict: "reject",
        deliverables: [{ spec: "./a.md", produced: true }, { spec: "./b.md", produced: false }],
        interventions: [{ actor: "exit-gate", authorityClass: "deterministic", evidence: "tool missing", whatChanged: "redirected", iter: 3 }],
        effects: [{ toolName: "file-write", argsJson: "{}", status: "recovered", effectId: "e1", iteration: 2 }],
      },
    });
    const t = text(html);
    expect(sections(html)).toEqual(["tools", "deliverables", "interventions", "effects", "provenance", "signature"]);
    expect(t).toContain("Partially grounded");
    expect(t).toContain("Produced ./a.md");
    expect(t).toContain("Missing ./b.md");
    expect(t).toContain("exit-gate");
    expect(t).toContain("deterministic");
    expect(t).toContain("Iteration 3");
    expect(t).toContain("Evidence: tool missing");
    expect(html).toMatch(/data-row="verifierVerdict" data-tone="bad"/);
  });

  test("the signature state the host checked is the one shown; a signed receipt nobody checked is not valid", () => {
    const signed = { ...clean, signature: { alg: "ed25519", publicKey: "{}", sig: "s" } };
    expect(card({ receipt: signed, signature: "valid" })).toContain('data-signature="valid"');
    expect(text(card({ receipt: signed, signature: "valid" }))).toContain("Signature valid");
    expect(card({ receipt: signed, signature: "invalid" })).toContain('data-signature="invalid"');
    expect(text(card({ receipt: signed, signature: "invalid" }))).toContain("Signature invalid");
    expect(card({ receipt: signed })).toContain('data-signature="unchecked"');
  });

  test("no receipt shows the empty state, with no verdict and no copy action", () => {
    const html = card({ receipt: null });
    expect(html).toContain('data-state="none"');
    expect(text(html)).toContain("No receipt for this run");
    expect(html).not.toContain("data-verdict");
    expect(html).not.toContain('data-action="copy"');
    expect(card({ receipt: "nope" })).toContain('data-state="unreadable"');
  });

  test("the empty state gives the host's reason; a redacted signed copy says why it cannot be checked", () => {
    expect(text(card({ receipt: null, noneReason: "This turn is paused on an approval." }))).toContain("This turn is paused on an approval.");
    const signed = { ...clean, signature: { alg: "ed25519", publicKey: "{}", sig: "s" } };
    const t = text(card({ receipt: signed, signature: "invalid", redacted: true }));
    expect(t).toContain("Signature cannot be checked: redacted copy");
    expect(t).not.toContain("Signature valid");
  });

  test("labels reword the headings", () => {
    expect(text(card({ receipt: clean, labels: { heading: "Quittung", copy: "Kopieren" } }))).toContain("Quittung");
  });
});
