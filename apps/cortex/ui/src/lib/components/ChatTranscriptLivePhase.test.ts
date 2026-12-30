import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";

mock.module("$app/environment", () => ({ browser: false, dev: false, building: false, version: "test" }));

const transcriptFile = join(import.meta.dir, "ChatTranscript.svelte");
const text = (html: string): string =>
  html.replace(/<!--[^]*?-->/g, "").replace(/<style[^]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const baseTurn = {
  id: 10,
  role: "assistant",
  content: "",
  tokensUsed: 0,
  ts: 1_000,
  streaming: true,
};

describe("ChatTranscript live phase telemetry", () => {
  test("replaces generic Thinking copy with Loading model by default when streaming", async () => {
    const html = await renderComponent(transcriptFile, { turn: baseTurn });
    expect(html).toContain('data-testid="turn-thinking"');
    expect(html).toContain('data-live-phase="loading-model"');
    expect(text(html)).toContain("Loading model");
    expect(text(html)).not.toContain("Thinking");
  });

  test("renders Prefetching inputs, Calling <tool>, Repairing tool call, Refused by policy, and Verifying checks", async () => {
    const cases = [
      { kind: "prefetching-inputs", label: "Prefetching inputs", tone: "running" },
      {
        kind: "calling-tool",
        label: "Calling mcp__enterprise_analytics_cluster__execute_parameterized_query",
        toolName: "mcp__enterprise_analytics_cluster__execute_parameterized_query",
        tone: "running",
      },
      { kind: "repairing-tool-call", label: "Repairing tool call", tone: "warn" },
      { kind: "refused-by-policy", label: "Refused by policy", tone: "bad" },
      { kind: "verifying-checks", label: "Verifying checks", tone: "running" },
    ] as const;

    for (const livePhase of cases) {
      const html = await renderComponent(transcriptFile, {
        turn: { ...baseTurn, livePhase },
      });
      expect(html).toContain('data-testid="turn-thinking"');
      expect(html).toContain(`data-live-phase="${livePhase.kind}"`);
      expect(html).toContain(`data-tone="${livePhase.tone}"`);
      expect(text(html)).toContain(livePhase.label);
    }
  });
});
