// apps/cortex/ui/src/lib/stores/timeline-store.test.ts
import { describe, it, expect } from "bun:test";
import { categoryOf, isAux, filterRows, ALL_CATEGORIES, DEFAULT_VISIBLE, type TimelineRow } from "./timeline-filter.js";

const row = (over: Partial<TimelineRow>): TimelineRow => ({
  id: "0", seq: 0, ts: 0, iteration: 1, category: "reasoning", kind: "reasoning-thought", title: "t", ...over,
});

describe("timeline-filter", () => {
  it("categorizes a strategy-switched trace as control", () => {
    expect(categoryOf({ kind: "strategy-switched" } as never)).toBe("control");
  });
  it("flags a completeStructured llm-exchange as aux", () => {
    expect(isAux({ kind: "llm-exchange", requestKind: "completeStructured", systemPrompt: "x" } as never)).toBe(true);
  });
  it("flags a tool-classifier llm-exchange as aux", () => {
    expect(isAux({ kind: "llm-exchange", requestKind: "complete", systemPrompt: "You are a tool classifier. Output…" } as never)).toBe(true);
  });
  it("does NOT flag a normal reasoning llm-exchange as aux", () => {
    expect(isAux({ kind: "llm-exchange", requestKind: "stream", systemPrompt: "Environment: …" } as never)).toBe(false);
  });
  it("filterRows excludes muted categories", () => {
    const rows = [row({ category: "reasoning" }), row({ category: "aux", id: "1", seq: 1 })];
    const out = filterRows(rows, new Set(ALL_CATEGORIES.filter((c) => c !== "aux")));
    expect(out.map((r) => r.id)).toEqual(["0"]);
  });
});

import { get, writable } from "svelte/store";
import { actionTitle, createTimelineStore } from "./timeline-store.js";
import type { RunState } from "./run-store.js";

const ev = (type: string, payload: Record<string, unknown>, ts = 0) => ({ type, payload, ts, v: 1, agentId: "a", runId: "run-1", source: "eventbus" as const });

function runStateWith(events: unknown[]): RunState {
  return { events } as unknown as RunState;
}

describe("createTimelineStore", () => {
  it("emits a reasoning row from ReasoningStepCompleted and a control row from StrategySwitched, grouped by iteration", () => {
    const rs = writable(runStateWith([
      ev("ReasoningIterationProgress", { iteration: 1, toolsThisStep: [] }),
      ev("ReasoningStepCompleted", { thought: "thinking about it", strategy: "reactive" }),
      ev("StrategySwitched", { taskId: "run-1", from: "reactive", to: "plan-execute", reason: "stuck", timestamp: 1 }),
      ev("ReasoningIterationProgress", { iteration: 2, toolsThisStep: ["crypto-price"] }),
    ]));
    const store = createTimelineStore(rs);
    const groups = get(store);
    expect(groups.map((g) => g.iteration)).toEqual([1, 2]);
    const kinds = groups.flatMap((g) => g.rows.map((r) => r.kind));
    expect(kinds).toContain("reasoning-thought");
    expect(kinds).toContain("strategy-switched");
  });

  it("preserves reasoning content (no loss): thought text survives onto the row", () => {
    const rs = writable(runStateWith([
      ev("ReasoningIterationProgress", { iteration: 1 }),
      ev("ReasoningStepCompleted", { thought: "the answer is 42", rawResponse: "raw 42" }),
    ]));
    const rows = get(createTimelineStore(rs)).flatMap((g) => g.rows);
    const r = rows.find((x) => x.kind === "reasoning-thought");
    expect(r?.reasoning?.thought).toBe("the answer is 42");
    expect(r?.reasoning?.rawResponse).toBe("raw 42");
  });

  it("normalizes LLMExchangeEmitted into an llm row via toTraceEvent", () => {
    const rs = writable(runStateWith([
      ev("ReasoningIterationProgress", { iteration: 1 }),
      ev("LLMExchangeEmitted", {
        taskId: "run-1", timestamp: 1, iteration: 1, provider: "ollama", model: "qwen3.5",
        requestKind: "stream", systemPrompt: "Environment: …", messages: [], toolSchemaNames: [],
        response: { content: "ok", tokensIn: 50, tokensOut: 3 },
      }),
    ]));
    const rows = get(createTimelineStore(rs)).flatMap((g) => g.rows);
    const llm = rows.find((x) => x.kind === "llm-exchange");
    expect(llm?.category).toBe("llm");
    expect(llm?.trace).toBeDefined();
  });

  // Repro (cogito:8b chat run): every think pass added "guard wire-request pass" and
  // "guard tool_call_extracted pass: calls" rows to the default timeline.
  it("routes passing per-pass guards to aux, keeps non-pass and decision guards in control", () => {
    const g = (guard: string, outcome: string) =>
      ev("GuardFiredEmitted", { taskId: "run-1", iteration: 1, guard, outcome, reason: "r", timestamp: 1 });
    const rs = writable(runStateWith([
      ev("ReasoningIterationProgress", { iteration: 1 }),
      g("wire-request", "pass"),
      g("tool_call_extracted", "pass"),
      g("tool_call_extracted", "warn"),
      g("exit_gate", "pass"),
      g("terminal_decision", "terminate"),
    ]));
    const rows = get(createTimelineStore(rs)).flatMap((x) => x.rows);
    const cat = (title: string) => rows.find((r) => r.title.startsWith(title))?.category;
    expect(cat("guard wire-request pass")).toBe("aux");
    expect(cat("guard tool_call_extracted pass")).toBe("aux");
    expect(cat("guard tool_call_extracted warn")).toBe("control");
    expect(cat("guard exit_gate pass")).toBe("control");
    expect(cat("guard terminal_decision terminate")).toBe("control");
  });

  it("titles the plan-budget raise by its reason and keeps it in the default feed", () => {
    const rs = writable(runStateWith([
      ev("ReasoningIterationProgress", { iteration: 1 }),
      ev("GuardFiredEmitted", { taskId: "run-1", iteration: 1, guard: "plan_budget_raised", outcome: "pass", reason: "iteration budget raised to 23 for a 22-step plan", metadata: { configured: 10, steps: 22, effective: 23, hardCap: 30 }, timestamp: 1 }),
    ]));
    const row = get(createTimelineStore(rs)).flatMap((x) => x.rows).find((r) => r.kind === "guard-fired");
    expect(row?.title).toBe("iteration budget raised to 23 for a 22-step plan");
    expect(row?.category).toBe("control");
  });

  it("renders a kernel action step as `call tool {args}`, not double-escaped JSON", () => {
    expect(actionTitle(JSON.stringify({ tool: "brief", input: JSON.stringify({ section: "math" }) }))).toBe(
      'call brief {"section":"math"}',
    );
    expect(actionTitle(JSON.stringify({ tool: "final-answer", input: "{}" }))).toBe("call final-answer");
    expect(actionTitle("search the web")).toBe("search the web");
  });
});

describe("harness rows in the live timeline", () => {
  const NOTION = "notion/notion-create-pages";
  const failed = (iteration: number) => ev("ToolCallCompleted", { taskId: "run-1", iteration, toolName: NOTION, success: false, durationMs: 5, error: "Input validation error", timestamp: 1 });

  it("a failure streak, a redirect and an early stop become labelled harness rows, filterable by the harness category", () => {
    const rs = writable(runStateWith([
      ev("ReasoningIterationProgress", { iteration: 1 }),
      failed(1),
      ev("ReasoningIterationProgress", { iteration: 2 }),
      failed(2),
      ev("ReactiveDecision", { taskId: "run-1", iteration: 2, decision: "tool-failure-redirect", reason: `"${NOTION}" has failed 2 consecutive times`, timestamp: 1 }),
      ev("GuardFiredEmitted", { taskId: "run-1", iteration: 2, guard: "dispatcher_early_stop", outcome: "block", reason: "dispatcher_early_stop", metadata: { evaluatorReason: "redirect nudge was ignored" }, timestamp: 1 }),
    ]));
    const rows = get(createTimelineStore(rs)).flatMap((x) => x.rows);
    const harness = rows.filter((r) => r.category === "harness");
    expect(harness.map((r) => r.harness?.kind)).toEqual(["failure-streak", "redirect", "early-stop"]);
    expect(harness[0]?.title).toContain("2 times in a row");
    expect(harness[2]?.title).toContain("redirect nudge was ignored");
    expect(filterRows(rows, new Set(["harness"])).length).toBe(3);
    // The tool rows themselves stay in the tool category.
    expect(rows.filter((r) => r.category === "tool").length).toBeGreaterThan(0);
  });

  it("harness is a default-visible category", () => {
    expect(ALL_CATEGORIES).toContain("harness");
    expect(DEFAULT_VISIBLE.has("harness")).toBe(true);
  });

  it("labels replaced ToolCallCompleted events as replaced rather than FAILED", () => {
    const rs = writable(runStateWith([
      ev("ReasoningIterationProgress", { iteration: 1 }),
      ev("ToolCallCompleted", { taskId: "run-1", iteration: 1, toolName: "todo", success: false, replaced: "tool-policy", durationMs: 0, error: "todo was not run", timestamp: 1 }),
    ]));
    const rows = get(createTimelineStore(rs)).flatMap((x) => x.rows);
    const toolRow = rows.find((r) => r.kind === "tool-call-end");
    expect(toolRow?.title).toContain("replaced (tool-policy)");
    expect(toolRow?.title).not.toContain("FAILED");
  });
});
