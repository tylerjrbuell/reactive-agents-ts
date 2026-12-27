// Run: bun run --cwd apps/cortex/ui test src/lib/spawn-agent-pill.test.ts
import { describe, expect, test } from "bun:test";
import { render } from "svelte/server";
import type { Component } from "svelte";
import {
  spawnAgentPillsFromToolCall,
  syntheticSubAgentsFromToolCalls,
} from "./spawn-agent-pill.js";
import { registerSvelteLoader } from "./components/kit/test-render.js";

registerSvelteLoader();
const { default: SubAgentSessionSheet } = await import("./components/chat/SubAgentSessionSheet.svelte");

const htmlOf = <P extends object>(c: Component<P>, props: NoInfer<P>): string =>
  render(c, { props }).body.replace(/<!--[^]*?-->/g, "");

describe("spawn-agent-pill & steerable SubAgentSessionSheet (Item 344)", () => {
  test("parses background spawn-agent JSON result into clickable pill and synthetic subagent row", () => {
    const call = {
      id: "tc-1",
      name: "spawn-agent",
      args: { name: "Researcher", task: "Check PRs", background: true },
      result: JSON.stringify({ childId: "child-abc123", name: "Researcher", status: "running" }),
      status: "done" as const,
      durationMs: 42,
    };

    const pills = spawnAgentPillsFromToolCall(call, []);
    expect(pills).toHaveLength(1);
    expect(pills[0]?.name).toBe("Researcher");
    expect(pills[0]?.childId).toBe("child-abc123");
    expect(pills[0]?.status).toBe("running");
    expect(pills[0]?.summary).toBe("Running in background");

    const synth = syntheticSubAgentsFromToolCalls([call], []);
    expect(synth).toHaveLength(1);
    expect(synth[0]?.name).toBe("Researcher");
    expect(synth[0]?.status).toBe("running");
  });

  test("marks pill as waiting when subagent has a pending child-origin approval", () => {
    const call = {
      id: "tc-2",
      name: "spawn-agent",
      args: { name: "Builder", background: true },
      result: JSON.stringify({ childId: "child-999", status: "running" }),
      status: "done" as const,
    };
    const pills = spawnAgentPillsFromToolCall(call, [], new Set(["Builder"]));
    expect(pills[0]?.status).toBe("waiting");
    expect(pills[0]?.summary).toBe("Paused — waiting on you");
  });

  test("renders steerable SubAgentSessionSheet with back-to-parent, inline approval, steer input, stop, and inspector toggle", () => {
    const out = htmlOf(SubAgentSessionSheet, {
      target: {
        kind: "run",
        run: {
          runId: "01MAT0DQDCHE2ATSMDEJ60A22P",
          agentId: "bot-daily",
          status: "running",
          ending: null,
          triggerLabel: "Daily sync",
          triggerKind: "cron",
          summary: "Checking repository state",
          startedAt: Date.now() - 10_000,
          completedAt: null,
          durationMs: 10_000,
          tokensUsed: 12_400,
          costUsd: 0.02,
          costComplete: true,
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          toolCalls: 4,
        },
      },
      pendingApprovals: [
        {
          runId: "01MAT0DQDCHE2ATSMDEJ60A22P",
          gateId: "g-child",
          toolName: "docs/search",
          args: { query: "test" },
          subAgent: "Researcher",
          pauseReasonKind: "mcp-untrusted-readonly-hint",
        },
      ],
      onClose: () => {},
      onOpenInspector: () => {},
      onSteer: () => {},
      onStop: () => {},
    });

    expect(out).toContain('data-testid="subagent-session-sheet"');
    expect(out).toContain('data-testid="drill-back-to-parent"');
    expect(out).toContain('data-testid="drill-open-inspector"');
    expect(out).toContain('data-testid="drill-open-trace"');
    expect(out).toContain('data-testid="drill-steer-input"');
    expect(out).toContain('data-testid="drill-stop-btn"');
    expect(out).toContain('data-testid="drill-inline-approvals"');
    expect(out).toContain("Paused — waiting on you");
    expect(out).toContain("12.4k tok");
  });
});
