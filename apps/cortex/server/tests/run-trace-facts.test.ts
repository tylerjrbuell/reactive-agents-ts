// Run: bun run repo test apps/cortex/server/tests/run-trace-facts.test.ts
import { describe, expect, test } from "bun:test";
import type { Trace, TraceEvent } from "@reactive-agents/trace";
import { traceFacts } from "../services/run-trace-facts.js";

const ev = (seq: number, fields: Record<string, unknown>): TraceEvent =>
  ({ runId: "r-1", timestamp: 1_000 + seq, iter: seq, seq, ...fields }) as unknown as TraceEvent;

const makeTrace = (events: TraceEvent[]): Trace => ({
  runId: "r-1",
  events,
});

describe("traceFacts replaced-call handling (ontology)", () => {
  test("counts real tool failures, and never counts replaced calls as tool failures or executed calls", () => {
    const trace = makeTrace([
      ev(0, { kind: "run-started", model: "qwen3:4b", provider: "ollama", origin: "cortex-chat" }),
      // Replaced calls (harness answered itself — tool never ran)
      ev(1, { kind: "tool-call-end", toolName: "todo", ok: false, replaced: "tool-policy", durationMs: 0, error: "todo was not run: it had no arguments (required: action)." }),
      ev(2, { kind: "tool-call-end", toolName: "todo", ok: false, replaced: "tool-policy", durationMs: 0, error: "todo was not run: it had no arguments (required: action)." }),
      ev(3, { kind: "tool-call-end", toolName: "web-search", ok: false, replaced: "repetition-guard", durationMs: 0, error: "⚠️ You have already called web-search" }),
      // Real executed calls
      ev(4, { kind: "tool-call-end", toolName: "web-search", ok: false, durationMs: 120, error: "HTTP 503" }),
      ev(5, { kind: "tool-call-end", toolName: "web-search", ok: true, durationMs: 95 }),
      ev(6, { kind: "run-completed", status: "success", totalTokens: 100, totalCostUsd: 0, durationMs: 500 }),
    ]);

    const facts = traceFacts(trace);
    // `todo` only had replaced calls, so it never ran and has zero failures.
    expect(facts.tools.find((t) => t.tool === "todo")).toBeUndefined();
    // `web-search` ran twice (1 real failure, 1 success); the repetition-guard replacement is excluded.
    expect(facts.tools.find((t) => t.tool === "web-search")).toEqual({
      tool: "web-search",
      calls: 2,
      failures: 1,
      sampleError: "HTTP 503",
    });
  }, 15000);

  test("excludes legacy pre-field replaced notices via isReplacedCall fallback", () => {
    const trace = makeTrace([
      ev(0, { kind: "run-started", model: "m", provider: "test" }),
      ev(1, { kind: "tool-call-end", toolName: "file-read", ok: false, durationMs: 0, error: "⚠️ BLOCKED: file-read already executed successfully" }),
      ev(2, { kind: "tool-call-end", toolName: "file-read", ok: true, durationMs: 10 }),
    ]);
    const facts = traceFacts(trace);
    expect(facts.tools).toEqual([{ tool: "file-read", calls: 1, failures: 0 }]);
  }, 15000);
});
