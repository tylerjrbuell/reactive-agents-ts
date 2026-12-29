// Run: bun run repo test packages/trace/tests/tool-call-structured-failure.test.ts
//
// P-3: ToolCallCompleted with a structured `{ ok: false }` result (e.g.
// manage-agents continue returning `{ ok: false, reason: "not-found" }`) must
// record `ok: false` and a derived `error` on `tool-call-end`, while preserving
// `result` intact for caller parsing.
import { describe, expect, it } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import { checkTraceEvent } from "../src/event-schemas.js";
import { toTraceEvent } from "../src/normalize.js";

type ToolCallCompletedEvent = Extract<AgentEvent, { _tag: "ToolCallCompleted" }>;

const completed = (extra: Partial<ToolCallCompletedEvent>): ToolCallCompletedEvent => ({
  _tag: "ToolCallCompleted",
  taskId: "t1",
  toolName: "manage-agents",
  callId: "c1",
  durationMs: 12,
  success: true,
  ...extra,
});

describe("tool-call-end structured { ok: false } normalization (P-3)", () => {
  it("marks ok: false and derives error from result.reason when raw.error is absent", () => {
    const result = { ok: false, reason: "not-found", id: "worker-1" };
    const ev = toTraceEvent(completed({ result }), 1);
    expect(ev?.kind).toBe("tool-call-end");
    if (ev?.kind !== "tool-call-end") throw new Error("expected tool-call-end");
    expect(ev.ok).toBe(false);
    expect(ev.error).toBe("not-found");
    expect(ev.result).toEqual(result);
    expect(checkTraceEvent(ev).ok).toBe(true);
  });

  it("prefers result.error over result.reason when raw.error is absent", () => {
    const result = { ok: false, error: "agent-busy", reason: "busy" };
    const ev = toTraceEvent(completed({ result }), 2);
    if (ev?.kind !== "tool-call-end") throw new Error("expected tool-call-end");
    expect(ev.ok).toBe(false);
    expect(ev.error).toBe("agent-busy");
    expect(ev.result).toEqual(result);
  });

  it("preserves raw.error when already present", () => {
    const result = { ok: false, reason: "not-found" };
    const ev = toTraceEvent(completed({ success: false, error: "explicit-failure", result }), 3);
    if (ev?.kind !== "tool-call-end") throw new Error("expected tool-call-end");
    expect(ev.ok).toBe(false);
    expect(ev.error).toBe("explicit-failure");
    expect(ev.result).toEqual(result);
  });

  it("leaves ok: true untouched when result.ok is true or absent", () => {
    const okTrue = toTraceEvent(completed({ result: { ok: true, id: "worker-1" } }), 4);
    const noOk = toTraceEvent(completed({ result: { found: false } }), 5);
    if (okTrue?.kind !== "tool-call-end" || noOk?.kind !== "tool-call-end") {
      throw new Error("expected tool-call-end");
    }
    expect(okTrue.ok).toBe(true);
    expect(okTrue.error).toBeUndefined();
    expect(noOk.ok).toBe(true);
    expect(noOk.error).toBeUndefined();
  });

  it("detects JSON-stringified { ok: false, reason } and preserves raw string result intact", () => {
    const result = JSON.stringify({
      ok: false,
      reason: "not-found",
      message: "Agent worker-1 not found",
    });
    const ev = toTraceEvent(completed({ result }), 6);
    expect(ev?.kind).toBe("tool-call-end");
    if (ev?.kind !== "tool-call-end") throw new Error("expected tool-call-end");
    expect(ev.ok).toBe(false);
    expect(ev.error).toBe("not-found");
    expect(ev.result).toBe(result);
    expect(checkTraceEvent(ev).ok).toBe(true);
  });

  it("prefers error over reason in JSON-stringified { ok: false } and trims leading whitespace", () => {
    const result = `  ${JSON.stringify({ ok: false, error: "agent-busy", reason: "busy" })}  `;
    const ev = toTraceEvent(completed({ result }), 7);
    if (ev?.kind !== "tool-call-end") throw new Error("expected tool-call-end");
    expect(ev.ok).toBe(false);
    expect(ev.error).toBe("agent-busy");
    expect(ev.result).toBe(result);
  });

  it("leaves ok: true for malformed JSON strings and plain strings", () => {
    const malformed = toTraceEvent(completed({ result: "{not valid json" }), 8);
    const plain = toTraceEvent(completed({ result: "plain text result" }), 9);
    if (malformed?.kind !== "tool-call-end" || plain?.kind !== "tool-call-end") {
      throw new Error("expected tool-call-end");
    }
    expect(malformed.ok).toBe(true);
    expect(malformed.error).toBeUndefined();
    expect(malformed.result).toBe("{not valid json");
    expect(plain.ok).toBe(true);
    expect(plain.error).toBeUndefined();
    expect(plain.result).toBe("plain text result");
  });

  it("leaves ok: true for JSON-stringified { ok: true } and non-object JSON", () => {
    const okStr = JSON.stringify({ ok: true, id: "worker-1" });
    const okEv = toTraceEvent(completed({ result: okStr }), 10);
    const arrStr = JSON.stringify([{ ok: false, reason: "ignored" }]);
    const arrEv = toTraceEvent(completed({ result: arrStr }), 11);
    if (okEv?.kind !== "tool-call-end" || arrEv?.kind !== "tool-call-end") {
      throw new Error("expected tool-call-end");
    }
    expect(okEv.ok).toBe(true);
    expect(okEv.error).toBeUndefined();
    expect(okEv.result).toBe(okStr);
    expect(arrEv.ok).toBe(true);
    expect(arrEv.error).toBeUndefined();
    expect(arrEv.result).toBe(arrStr);
  });
});
