import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const panelFile = join(import.meta.dir, "ReceiptChecksPanel.svelte");
const text = (html: string): string =>
  html.replace(/<!--[^]*?-->/g, "").replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("ReceiptChecksPanel", () => {
  test("renders pass, fail, and refused deterministic check rows with concrete evidence", async () => {
    const html = await renderComponent(panelFile, {
      receipt: {
        verdict: "tool-grounded",
        checkVerdict: "failed",
        checks: [
          {
            id: "c1",
            strength: "strong",
            claimsCovered: ["report.md"],
            assertions: [
              { name: "file-write", passed: true, detail: "report.md exists (312 B)" },
              { name: "verifyCommand", passed: false, detail: "exit 1" },
            ],
          },
          {
            id: "c2",
            label: "policyRefused",
            status: "refused",
            evidence: "outside working root",
          },
        ],
      },
    });
    expect(html).toContain('data-testid="receipt-checks-panel"');
    expect(html).toContain('data-status="pass"');
    expect(html).toContain('data-status="fail"');
    expect(html).toContain('data-status="refused"');
    const t = text(html);
    expect(t).toContain("file-write");
    expect(t).toContain("report.md exists (312 B)");
    expect(t).toContain("verifyCommand");
    expect(t).toContain("exit 1");
    expect(t).toContain("policyRefused");
    expect(t).toContain("outside working root");
  });

  test("renders honest caveat when only weak or existence checks ran", async () => {
    const html = await renderComponent(panelFile, {
      receipt: {
        verdict: "tool-grounded",
        checkVerdict: "unverified",
        checkResult: {
          verdict: "unverified",
          strength: "weak",
          assertionsRun: 0,
          failedAssertions: [],
          uncoveredClaims: ["summary-accuracy"],
          reason: "weak checks cannot verify claims",
        },
        deliverables: [{ spec: "report.md", produced: true }],
      },
    });
    expect(html).toContain('data-testid="receipt-checks-panel"');
    expect(html).toContain('data-testid="receipt-checks-caveat"');
    expect(html).toContain('data-testid="receipt-checks-uncovered"');
    expect(text(html)).toContain("not semantic correctness");
    expect(text(html)).toContain("summary-accuracy");
  });

  test("a clean tool-backed run says which checks ran and how many calls failed", async () => {
    const receipt = {
      verdict: "partially-grounded",
      method: "heuristic",
      verifierVerdict: "pass",
      terminatedBy: "end_turn",
      toolCallStats: { ok: 1, failed: 2 },
    };
    const t = text(await renderComponent(panelFile, { receipt }));
    expect(t).toContain(
      "1 tool call succeeded and kernel checks passed; no deterministic file or command check was configured for this conversational turn. 2 tool calls failed.",
    );
    const gap = text(await renderComponent(panelFile, { receipt: { ...receipt, evidenceGaps: ["no-tool-content"] } }));
    expect(gap).not.toContain("kernel checks passed");
  });

  test("renders nothing when receipt has no checks or caveats", async () => {
    const html = await renderComponent(panelFile, {
      receipt: { verdict: "tool-grounded" },
    });
    expect(html).not.toContain('data-testid="receipt-checks-panel"');
  });
});
