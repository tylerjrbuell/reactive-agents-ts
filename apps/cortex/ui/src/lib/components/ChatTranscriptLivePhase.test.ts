import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "./kit/test-render.js";
import { resumedTurns } from "../stores/chat-resume.js";
import { failTurn } from "../stores/chat-stream.js";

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
  const waiting = { ...baseTurn, awaitingModelSince: 1_000 };

  test("says Loading model only for a local Ollama call with nothing back yet", async () => {
    const ollama = text(await renderComponent(transcriptFile, { turn: { ...waiting, provider: "ollama" } }));
    expect(ollama).toContain("Loading model");
    expect(ollama).not.toContain("Thinking");

    const remote = text(await renderComponent(transcriptFile, { turn: { ...waiting, provider: "anthropic" } }));
    expect(remote).toContain("Thinking");
    expect(remote).not.toContain("Loading model");
  });

  test("says Thinking once a thought or a tool call has come back, even on Ollama", async () => {
    const thought = { reasoningSteps: [{ iteration: 1, maxIterations: 5, thought: "", thinking: "Weighing it." }] };
    const tool = { toolCalls: [{ id: "c1", name: "file-read", status: "done", iteration: 1 }] };
    for (const back of [thought, tool]) {
      for (const turn of [waiting, baseTurn]) {
        const html = await renderComponent(transcriptFile, { turn: { ...turn, provider: "ollama", ...back } });
        expect(text(html)).toContain("Thinking");
        expect(text(html)).not.toContain("Loading model");
      }
    }
  });

  test("shows the arriving thought as a tail-anchored preview", async () => {
    const reasoningSteps = [{ iteration: 1, maxIterations: 5, thought: "", thinking: "Weighing the options." }];
    const html = await renderComponent(transcriptFile, { turn: { ...baseTurn, reasoningSteps } });
    expect(text(html)).toContain("Weighing the options.");
    expect(html).toMatch(/class="think-clip[^"]*\btail\b/);
  });

  test("clears on the first answer token, the first tool call, an error and a cancel", async () => {
    const live = { ...waiting, provider: "ollama" };
    const ended = [
      { ...live, liveText: "Here" },
      { ...live, toolCalls: [{ id: "c1", name: "file-read", status: "running", iteration: 1 }] },
      failTurn([live as never], live.id, "connection refused")[0],
      { ...live, streaming: false, cancelled: true },
    ];
    for (const turn of ended) {
      const html = await renderComponent(transcriptFile, { turn });
      expect(html).not.toContain('data-testid="model-wait"');
      expect(html).not.toContain('data-testid="turn-thinking"');
    }
  });

  test("elapsed time counts from the turn's start after rejoining a live run", async () => {
    // Hours, not minutes: the shared clock's server-render value can be as old as the test process.
    const startedAt = Date.now() - 36_000_000;
    const quiet = resumedTurns({ message: "hi", startedAt }, Date.now(), { provider: "ollama" }).assistant;
    const thinkingOnly = { ...quiet, awaitingModelSince: undefined };
    for (const turn of [quiet, thinkingOnly]) {
      const html = await renderComponent(transcriptFile, { turn });
      expect(text(html)).toMatch(/(Loading model|Thinking)[^]*?(9h|10h) /);
    }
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
