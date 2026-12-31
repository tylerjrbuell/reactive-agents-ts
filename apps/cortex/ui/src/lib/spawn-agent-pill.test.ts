// Run: bun test --timeout 15000 apps/cortex/ui/src/lib/spawn-agent-pill.test.ts
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { render } from "svelte/server";
import type { Component } from "svelte";
import {
  spawnAgentPillsFromToolCall,
  spawnAgentPillsFromToolCalls,
} from "./spawn-agent-pill.js";
import { registerSvelteLoader, renderComponent } from "./components/kit/test-render.js";

registerSvelteLoader();
const { default: SubAgentSessionSheet } = await import("./components/chat/SubAgentSessionSheet.svelte");

const htmlOf = <P extends object>(c: Component<P>, props: NoInfer<P>): string =>
  render(c, { props }).body.replace(/<!--[^]*?-->/g, "");

describe("spawn-agent-pill & steerable SubAgentSessionSheet (Item 344)", () => {
  test("parses background spawn-agent JSON result into clickable pill", () => {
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

const WORST_CASE_BATCH_ERROR =
  "[Tool error: spawn-agents: all 2 sub-agents failed. " +
  "Docs Scout: MCP server 'linear' failed to connect (ECONNREFUSED 127.0.0.1:4199) while resolving tool linear/search_issues after 3 retries — " +
  "check server credentials, transport URL, and ensure the local daemon is reachable before delegating sub-agent tasks. " +
  "Stack detail: ToolExecutionError at spawn-handlers.ts:55 -> mcp-client.ts:214 | " +
  "Code Scout: Sub-agent terminated before producing a final answer: MCP server 'github' returned HTTP 401 Unauthorized for token scope 'repo:read'. " +
  "Additional diagnostics: " +
  "x".repeat(650) +
  "]";

describe("spawn-agent-pill compact failed pills & deduplication", () => {
  test("clamps worst-case long spawn-agents args.tasks failure into 1 compact pill and preserves full errorDetail", () => {
    const call = {
      id: "tc-batch-fail",
      name: "spawn-agents",
      args: {
        tasks: [
          { name: "Docs Scout", task: "Search Linear issues" },
          { name: "Code Scout", task: "Inspect GitHub PRs" },
        ],
      },
      status: "failed" as const,
      error: WORST_CASE_BATCH_ERROR,
      durationMs: 1820,
    };

    const pills = spawnAgentPillsFromToolCall(call, []);
    expect(pills).toHaveLength(1);
    const pill = pills[0]!;
    expect(pill.name).toBe("Sub-agents");
    expect(pill.status).toBe("failed");
    expect(pill.summary).toBe("2 failed");
    expect(pill.summary).not.toContain("[Tool error");
    expect(pill.summary).not.toContain("\n");
    expect(pill.summary.length).toBeLessThanOrEqual(48);
    expect(pill.errorDetail).toBe(WORST_CASE_BATCH_ERROR);
  }, 15000);

  test("clamps failed spawn-agent call with raw [Tool error: ...] and preserves full errorDetail", () => {
    const rawError =
      "[Tool error: spawn-agent: Sub-agent 'Researcher' failed after 3 attempts\n" +
      "Caused by: ECONNREFUSED 127.0.0.1:4199 — " +
      "detail ".repeat(80) +
      "]";
    const call = {
      id: "tc-single-fail",
      name: "spawn-agent",
      args: { name: "Researcher", task: "Check status" },
      status: "failed" as const,
      error: rawError,
    };

    const pills = spawnAgentPillsFromToolCall(call, []);
    expect(pills).toHaveLength(1);
    expect(pills[0]?.name).toBe("Researcher");
    expect(pills[0]?.status).toBe("failed");
    expect(pills[0]?.summary).toBe("Failed");
    expect(pills[0]?.summary).not.toContain("[Tool error");
    expect(pills[0]?.errorDetail).toBe(rawError);
  }, 15000);

  test("parses spawn-agents args.tasks (runtime schema) for running and completed batches", () => {
    const call = {
      id: "tc-batch-ok",
      name: "spawn-agents",
      args: {
        background: true,
        tasks: [
          { name: "Docs Scout", task: "Read docs" },
          { name: "Code Scout", task: "Read code" },
        ],
      },
      result: JSON.stringify([
        { childId: "c-1", name: "Docs Scout", status: "running" },
        { childId: "c-2", name: "Code Scout", status: "running" },
      ]),
      status: "done" as const,
    };

    const pills = spawnAgentPillsFromToolCall(call, []);
    expect(pills).toHaveLength(2);
    expect(pills[0]?.name).toBe("Docs Scout");
    expect(pills[0]?.status).toBe("running");
    expect(pills[0]?.childId).toBe("c-1");
    expect(pills[1]?.name).toBe("Code Scout");
    expect(pills[1]?.status).toBe("running");
    expect(pills[1]?.childId).toBe("c-2");
  }, 15000);

  test("collapses failed spawn-agents args.agents batch into 1 compact failed pill instead of N failed pills", () => {
    const call = {
      id: "tc-agents-fail",
      name: "spawn-agents",
      args: {
        agents: [
          { name: "Alpha", task: "T1" },
          { name: "Beta", task: "T2" },
        ],
      },
      status: "failed" as const,
      error: WORST_CASE_BATCH_ERROR,
    };

    const pills = spawnAgentPillsFromToolCall(call, []);
    expect(pills).toHaveLength(1);
    expect(pills[0]?.name).toBe("Sub-agents");
    expect(pills[0]?.summary).toBe("2 failed");
    expect(pills[0]?.errorDetail).toBe(WORST_CASE_BATCH_ERROR);
  }, 15000);

  test("deduplicates twin/sibling failed pills (e.g. spawn-agents failure + duplicate generic Sub-agent Failed)", () => {
    const calls = [
      {
        id: "tc-batch-1",
        name: "spawn-agents",
        args: { tasks: [{ task: "A" }, { task: "B" }] },
        status: "failed" as const,
        error: WORST_CASE_BATCH_ERROR,
      },
      {
        id: "tc-batch-2",
        name: "spawn-agent",
        args: {},
        status: "failed" as const,
      },
    ];

    const pills = spawnAgentPillsFromToolCalls(calls, []);
    expect(pills).toHaveLength(1);
    expect(pills[0]?.name).toBe("Sub-agents");
    expect(pills[0]?.summary).toBe("2 failed");
    expect(pills[0]?.errorDetail).toBe(WORST_CASE_BATCH_ERROR);
  }, 15000);

  test("deduplicates repeated identical failed spawn-agents calls while keeping distinct named failed calls", () => {
    const repeatedBatch = [
      {
        id: "tc-r1",
        name: "spawn-agents",
        args: { tasks: [{ task: "A" }, { task: "B" }] },
        status: "failed" as const,
        error: WORST_CASE_BATCH_ERROR,
      },
      {
        id: "tc-r2",
        name: "spawn-agents",
        args: { tasks: [{ task: "A" }, { task: "B" }] },
        status: "failed" as const,
        error: WORST_CASE_BATCH_ERROR,
      },
    ];
    expect(spawnAgentPillsFromToolCalls(repeatedBatch, [])).toHaveLength(1);

    const distinctNamed = [
      {
        id: "tc-d1",
        name: "spawn-agent",
        args: { name: "Researcher", task: "A" },
        status: "failed" as const,
        error: "[Tool error: spawn-agent: timeout on Researcher]",
      },
      {
        id: "tc-d2",
        name: "spawn-agent",
        args: { name: "Writer", task: "B" },
        status: "failed" as const,
        error: "[Tool error: spawn-agent: rate limit on Writer]",
      },
    ];
    const distinctPills = spawnAgentPillsFromToolCalls(distinctNamed, []);
    expect(distinctPills).toHaveLength(2);
    expect(distinctPills.map((p) => p.name)).toEqual(["Researcher", "Writer"]);
    expect(distinctPills.every((p) => p.summary === "Failed")).toBe(true);
  }, 15000);

  test("ChatTranscript renders a single compact pill without raw [Tool error:] text inside the pill", async () => {
    const html = await renderComponent(join(import.meta.dir, "components/ChatTranscript.svelte"), {
      turn: {
        id: 10,
        role: "assistant",
        content: "I could not reach the delegated sub-agents.",
        tokensUsed: 120,
        ts: Date.now(),
        toolCalls: [
          {
            id: "tc-batch-1",
            name: "spawn-agents",
            args: { tasks: [{ name: "Docs Scout", task: "A" }, { name: "Code Scout", task: "B" }] },
            status: "failed",
            error: WORST_CASE_BATCH_ERROR,
          },
          {
            id: "tc-batch-2",
            name: "spawn-agent",
            args: {},
            status: "failed",
          },
        ],
      },
    });

    const pillButtons = html.match(/data-testid="spawn-agent-pill-[^"]+"/g) ?? [];
    expect(pillButtons).toHaveLength(1);
    const pillsBlock = /data-testid="spawn-agent-pills"[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";
    expect(pillsBlock).toContain("Sub-agents");
    expect(pillsBlock).toContain("2 failed");
    expect(pillsBlock).not.toContain("[Tool error");
    expect(pillsBlock).not.toContain("ECONNREFUSED");
  }, 15000);

  test("SubAgentSessionSheet renders full errorDetail cleanly for a failed sub-agent", () => {
    const out = htmlOf(SubAgentSessionSheet, {
      target: {
        kind: "subagent",
        agent: {
          key: "tc-batch-1",
          name: "Sub-agents",
          depth: 1,
          status: "failed",
          reason: WORST_CASE_BATCH_ERROR,
          startedAt: Date.now() - 2000,
          endedAt: Date.now(),
          turn: {
            id: 0,
            role: "assistant",
            content: "",
            tokensUsed: 0,
            ts: Date.now(),
          },
        },
      },
      onClose: () => {},
    });

    expect(out).toContain('data-testid="subagent-error-detail"');
    expect(out).toContain("all 2 sub-agents failed");
    expect(out).toContain("ECONNREFUSED 127.0.0.1:4199");
  }, 15000);

  test("collapses repeated failed pre-start retries for the same agent name with different errors and preserves all details for SubAgentSessionSheet", () => {
    const calls = [
      {
        id: "tc-pre-1",
        name: "spawn-agent",
        args: { name: "Researcher" },
        status: "failed" as const,
        error: "[Tool error: spawn-agent: missing required parameter 'task']",
      },
      {
        id: "tc-pre-2",
        name: "spawn-agent",
        args: { name: "Researcher", task: "Check docs", tools: ["nonexistent"] },
        status: "failed" as const,
        error: "[Tool error: spawn-agent: unknown tool 'nonexistent']",
      },
    ];

    const pills = spawnAgentPillsFromToolCalls(calls, []);
    expect(pills).toHaveLength(1);
    expect(pills[0]?.name).toBe("Researcher");
    expect(pills[0]?.status).toBe("failed");
    expect(pills[0]?.summary).toBe("Failed");
    expect(pills[0]?.errorDetail).toContain("missing required parameter 'task'");
    expect(pills[0]?.errorDetail).toContain("unknown tool 'nonexistent'");

    const sheet = htmlOf(SubAgentSessionSheet, {
      target: {
        kind: "subagent",
        agent: {
          key: "tc-pre-1",
          name: "Researcher",
          depth: 1,
          status: "failed",
          startedAt: 0,
          turn: { id: 0, role: "assistant", content: "", tokensUsed: 0, ts: 0 },
        },
      },
      errorDetail: pills[0]?.errorDetail,
      onClose: () => {},
    });
    expect(sheet).toContain("missing required parameter");
    expect(sheet).toContain("unknown tool");
  }, 15000);

  test("collapses generic pre-start failure followed by named pre-start failure into the named pill with both error details", () => {
    const calls = [
      {
        id: "tc-gen-1",
        name: "spawn-agent",
        args: {},
        status: "failed" as const,
        error: "[Tool error: spawn-agent: missing name and task]",
      },
      {
        id: "tc-gen-2",
        name: "spawn-agent",
        args: { name: "Docs Scout" },
        status: "failed" as const,
        error: "[Tool error: spawn-agent: missing task]",
      },
    ];

    const pills = spawnAgentPillsFromToolCalls(calls, []);
    expect(pills).toHaveLength(1);
    expect(pills[0]?.name).toBe("Docs Scout");
    expect(pills[0]?.errorDetail).toContain("missing name and task");
    expect(pills[0]?.errorDetail).toContain("missing task");
  }, 15000);

  test("supersedes failed pre-start retry pill when a subsequent retry for the same agent starts or completes", () => {
    const calls = [
      {
        id: "tc-retry-fail",
        name: "spawn-agent",
        args: { name: "Researcher" },
        status: "failed" as const,
        error: "[Tool error: spawn-agent: missing required parameter 'task']",
      },
      {
        id: "tc-retry-ok",
        name: "spawn-agent",
        args: { name: "Researcher", task: "Check PRs", background: true },
        result: JSON.stringify({ childId: "child-ok-1", name: "Researcher", status: "running" }),
        status: "done" as const,
      },
    ];
    const subAgents = [
      {
        key: "child-ok-1",
        name: "Researcher",
        depth: 1,
        status: "running" as const,
        startedAt: Date.now() - 1000,
        turn: { id: 0, role: "assistant" as const, content: "", tokensUsed: 0, ts: Date.now(), streaming: true },
      },
    ];

    const pills = spawnAgentPillsFromToolCalls(calls, subAgents);
    expect(pills).toHaveLength(1);
    expect(pills[0]?.name).toBe("Researcher");
    expect(pills[0]?.status).toBe("running");
    expect(pills[0]?.childId).toBe("child-ok-1");
  }, 15000);

  test("preserves distinct active/completed runs and started-child failures", () => {
    const calls = [
      {
        id: "tc-run-1",
        name: "spawn-agent",
        args: { name: "Researcher", task: "Pass 1" },
        result: JSON.stringify({ childId: "child-1", name: "Researcher", status: "failed", error: "Upstream timeout" }),
        status: "failed" as const,
      },
      {
        id: "tc-run-2",
        name: "spawn-agent",
        args: { name: "Researcher", task: "Pass 2" },
        result: JSON.stringify({ childId: "child-2", name: "Researcher", status: "completed" }),
        status: "done" as const,
      },
      {
        id: "tc-run-3",
        name: "spawn-agent",
        args: { name: "Writer", task: "Draft summary", background: true },
        result: JSON.stringify({ childId: "child-3", name: "Writer", status: "running" }),
        status: "done" as const,
      },
    ];

    const pills = spawnAgentPillsFromToolCalls(calls, []);
    expect(pills).toHaveLength(3);
    expect(pills.map((p) => [p.name, p.childId, p.status])).toEqual([
      ["Researcher", "child-1", "failed"],
      ["Researcher", "child-2", "done"],
      ["Writer", "child-3", "running"],
    ]);
  }, 15000);

  test("SubAgentSessionSheet deduplicates raw FINAL ANSWER: echo when the response bubble already renders that answer", async () => {
    const { body } = render(SubAgentSessionSheet, {
      props: {
        target: {
          kind: "subagent",
          agent: {
            key: "child-final-echo",
            name: "Auditor",
            depth: 1,
            status: "done",
            startedAt: Date.now() - 2000,
            endedAt: Date.now(),
            output: "Found 4 TypeScript files in src/.",
            turn: {
              id: 0,
              role: "assistant",
              content: "Found 4 TypeScript files in src/.",
              tokensUsed: 90,
              ts: Date.now(),
              reasoningSteps: [
                { iteration: 1, maxIterations: 4, thought: "Checking directory contents." },
                { iteration: 2, maxIterations: 4, thought: "FINAL ANSWER: Found 4 TypeScript files in src/." },
              ],
              toolCalls: [
                { id: "tc-fa-1", name: "final-answer", status: "done", iteration: 2, args: { output: "Found 4 TypeScript files in src/." } },
              ],
            },
          },
        },
        onClose: () => {},
      },
    });
    expect(body).toContain('data-testid="transcript-answer"');
    expect(body).not.toContain("FINAL ANSWER:");
    // The answer phrase must appear only once in the rendered transcript, not echoed above the bubble.
    const matches = body.match(/Found 4 TypeScript files in src\//g) ?? [];
    expect(matches.length).toBe(1);
    // Earlier non-echo narration stays visible.
    expect(body).toContain("Checking directory contents.");
  }, 15000);
});
