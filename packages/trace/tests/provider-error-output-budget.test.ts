// A run the provider ended with `stop_reason=max_tokens` and no content carries
// errorClass "output-budget-exhausted" (kernel `llm-failure.ts`) on the failed
// llm-exchange, the terminal_decision guard and the run outcome. GH #357.
import { describe, it, expect } from "bun:test";
import { analyzeCause, attributeFailure, causeDescription } from "../src/index.js";
import type { Trace, TraceEvent } from "../src/index.js";
import { mk } from "./fixtures/mk-event.js";

let seq = 0;
const base = (iter = 1) => ({ runId: "r1", iter, seq: seq++, timestamp: 1000 + seq });
const started = () => mk({ ...base(-1), kind: "run-started", task: "t", model: "claude-haiku", provider: "anthropic", config: {} });
const exchange = (cls: string, message: string) =>
  mk({ ...base(), kind: "llm-exchange", provider: "anthropic", model: "claude-haiku", requestKind: "complete", systemPrompt: "s", messages: [{ role: "user", content: "t" }], toolSchemaNames: [], response: { error: { class: cls, message } } });
const terminal = (meta: Record<string, unknown> = {}) =>
  mk({ ...base(), kind: "guard-fired", guard: "terminal_decision", outcome: "terminate", reason: "llm_error", metadata: { terminatedBy: "llm_error", status: "failed", authority: "error", ...meta } });
const failed = (error: string, outcome: Record<string, unknown> = {}) =>
  mk({
    ...base(-1), kind: "run-completed", status: "failure", terminatedBy: "llm_error", error, totalTokens: 1, totalCostUsd: 0, durationMs: 1,
    outcome: { status: "failed", terminatedBy: "llm_error", provenance: "none", verdict: null, answerSatisfied: false, success: false, authority: "error", ...outcome },
  });
const run = (events: TraceEvent[]): Trace => ({ runId: "r1", events });
const MSG = "stop_reason=max_tokens and no content";

describe("provider-error/output-budget-exhausted", () => {
  it("names the class from the exchange, terminal_decision and outcome, with the exchange as evidence", () => {
    const c = analyzeCause(run([
      started(),
      exchange("output-budget-exhausted", MSG),
      terminal({ errorClass: "output-budget-exhausted" }),
      failed(MSG, { errorClass: "output-budget-exhausted" }),
    ]));
    expect(c).toMatchObject({ cause: "provider-error", subCause: "output-budget-exhausted", confidence: "decisive" });
    const detail = c.evidence.map((e) => e.detail).join(" | ");
    expect(detail).toContain("subCause from errorClass");
    expect(detail).toContain("output budget exhausted before any visible content");
    expect(causeDescription(c.cause, c.subCause)).toContain("output token limit");
  });

  it("the class on the failed exchange alone is enough", () => {
    const c = analyzeCause(run([started(), exchange("output-budget-exhausted", MSG), terminal(), failed(MSG)]));
    expect(c.subCause).toBe("output-budget-exhausted");
  });

  it("attribute maps it to the harness, not the provider", () => {
    const a = attributeFailure(run([
      started(),
      exchange("output-budget-exhausted", MSG),
      terminal({ errorClass: "output-budget-exhausted" }),
      failed(MSG, { errorClass: "output-budget-exhausted" }),
    ]));
    expect(a.verdict).toBe("harness");
    expect(a.reason).toBe("harness:output-budget-exhausted");
  });

  it("error path: a plain provider error without the class stays generic and environment-owned", () => {
    const t = run([started(), exchange("provider_5xx", "503 overloaded"), terminal({ errorClass: "provider_5xx" }), failed("503 overloaded", { errorClass: "provider_5xx" })]);
    expect(analyzeCause(t)).toMatchObject({ cause: "provider-error", subCause: "provider-5xx" });
    const bare = run([started(), terminal(), failed("provider exploded")]);
    expect(analyzeCause(bare)).toMatchObject({ cause: "provider-error" });
    expect(analyzeCause(bare).subCause).toBeUndefined();
    expect(attributeFailure(bare).reason).toBe("environment:provider-error");
  });

  it("boundary: a first redirect that recovered (run succeeded) is not a failure cause", () => {
    const ok = run([
      started(),
      exchange("output-budget-exhausted", MSG),
      mk({ ...base(-1), kind: "run-completed", status: "success", terminatedBy: "final_answer", totalTokens: 10, totalCostUsd: 0, durationMs: 1, outcome: { status: "success", terminatedBy: "final_answer", success: true, answerSatisfied: true } }),
    ]);
    expect(analyzeCause(ok).cause).not.toBe("provider-error");
    expect(attributeFailure(ok).verdict).not.toBe("harness");
  });
});
