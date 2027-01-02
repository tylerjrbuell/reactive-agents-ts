import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../kit/test-render.js";

const pillFile = join(import.meta.dir, "TurnReceiptPill.svelte");
const text = (html: string): string =>
  html.replace(/<!--[^]*?-->/g, "").replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("TurnReceiptPill", () => {
  test("renders Verified · N checks pill for strong verified checks", async () => {
    const html = await renderComponent(pillFile, {
      receipt: {
        verdict: "tool-grounded",
        checkVerdict: "verified",
        checkResult: {
          verdict: "verified",
          strength: "strong",
          assertionsRun: 2,
          failedAssertions: [],
          uncoveredClaims: [],
          reason: "all strong checks passed",
        },
      },
    });
    expect(html).toContain('data-testid="turn-receipt-pill"');
    expect(html).toContain('data-tier="verified"');
    expect(html).toContain('data-tone="ok"');
    expect(text(html)).toContain("Verified · 2 checks");
  });

  test("renders Partially grounded, Refused by policy, and Ungrounded tiers honestly", async () => {
    const partial = await renderComponent(pillFile, {
      receipt: { verdict: "partially-grounded" },
    });
    expect(partial).toContain('data-tier="partial"');
    expect(text(partial)).toContain("Partially grounded");

    const refused = await renderComponent(pillFile, {
      receipt: { verdict: "failed", failureKind: "refused", reason: "outside working root" },
    });
    expect(refused).toContain('data-tier="refused"');
    expect(refused).toContain('data-tone="bad"');
    expect(text(refused)).toContain("Refused by policy");

    const ungrounded = await renderComponent(pillFile, {
      receipt: { verdict: "ungrounded" },
    });
    expect(ungrounded).toContain('data-tier="ungrounded"');
    expect(text(ungrounded)).toContain("Ungrounded");
  });

  test("a clean tool-backed run renders a neutral Tool-backed pill with no warning icon", async () => {
    const html = await renderComponent(pillFile, {
      receipt: {
        verdict: "partially-grounded",
        method: "heuristic",
        verifierVerdict: "pass",
        terminatedBy: "end_turn",
        toolCallStats: { ok: 2, failed: 0 },
      },
    });
    expect(html).toContain('data-tier="tool-backed"');
    expect(html).toContain('data-tone="neutral"');
    expect(html).toContain('data-icon="tool"');
    expect(html).not.toContain('data-icon="alert"');
    expect(text(html)).toContain("Tool-backed");
  });

  test("renders nothing while streaming and handles long refused tool names cleanly", async () => {
    const live = await renderComponent(pillFile, {
      streaming: true,
      receipt: { verdict: "ungrounded" },
    });
    expect(live).not.toContain('data-testid="turn-receipt-pill"');

    const longTool = await renderComponent(pillFile, {
      toolCalls: [
        {
          name: "mcp__enterprise_observability_cluster__write_unbounded_production_config_file",
          status: "failed",
          failureKind: "refused",
          error: "outside working root",
        },
      ],
    });
    expect(longTool).toContain('data-testid="turn-receipt-pill"');
    expect(longTool).toContain('data-tier="refused"');
    expect(text(longTool)).toContain("Refused by policy");
  });

  test("renders calm 'From conversation' badge on Turn-2+ zero-tool follow-ups when an earlier turn was grounded, preserving Ungrounded on Turn-1", async () => {
    const turn1 = await renderComponent(pillFile, {
      receipt: { verdict: "ungrounded" },
      priorGrounded: false,
    });
    expect(turn1).toContain('data-tier="ungrounded"');
    expect(text(turn1)).toContain("Ungrounded");

    const turn2 = await renderComponent(pillFile, {
      receipt: { verdict: "ungrounded", toolsUsed: [], toolCallStats: { ok: 0, failed: 0 } },
      toolCalls: [],
      priorGrounded: true,
    });
    expect(turn2).toContain('data-testid="turn-receipt-pill"');
    expect(turn2).toContain('data-tier="conversation"');
    expect(turn2).toContain('data-tone="neutral"');
    expect(text(turn2)).toContain("From conversation");
    expect(text(turn2)).not.toContain("Ungrounded");
  });
});
