// Run: bun run repo test packages/trace/tests/run-started-continuation.test.ts
//
// P-5: RunStartedEvent carries additive optional `isContinuation` and
// `continuedFrom` fields, populated from AgentStarted (top-level or config),
// and validated by event-schemas.ts.
import { describe, expect, it } from "bun:test";
import type { AgentEvent } from "@reactive-agents/core";
import { checkTraceEvent, parseTrace } from "../src/index.js";
import { toTraceEvent } from "../src/normalize.js";

type AgentStartedEvent = Extract<AgentEvent, { _tag: "AgentStarted" }>;
type AgentStartedWithContinuation = AgentStartedEvent & {
  readonly isContinuation?: boolean;
  readonly continuedFrom?: string;
};

const started = (extra: Partial<AgentStartedWithContinuation>): AgentStartedEvent => {
  const event: AgentStartedWithContinuation = {
    _tag: "AgentStarted",
    taskId: "child-2",
    agentId: "a",
    provider: "ollama",
    model: "m",
    timestamp: 1,
    task: "follow up",
    parentRunId: "root",
    rootRunId: "root",
    depth: 1,
    ...extra,
  };
  return event;
};

describe("run-started continuation identity (P-5)", () => {
  it("populates isContinuation and continuedFrom from top-level AgentStarted.continuedFrom", () => {
    const ev = toTraceEvent(started({ continuedFrom: "child-1" }), 0);
    expect(ev?.kind).toBe("run-started");
    if (ev?.kind !== "run-started") throw new Error("expected run-started");
    expect(ev.isContinuation).toBe(true);
    expect(ev.continuedFrom).toBe("child-1");
    expect(checkTraceEvent(ev).ok).toBe(true);
  });

  it("populates isContinuation and continuedFrom from config.continuedFrom", () => {
    const ev = toTraceEvent(started({ config: { continuedFrom: "worker-a" } }), 1);
    if (ev?.kind !== "run-started") throw new Error("expected run-started");
    expect(ev.isContinuation).toBe(true);
    expect(ev.continuedFrom).toBe("worker-a");
    expect(checkTraceEvent(ev).ok).toBe(true);
  });

  it("populates isContinuation when AgentStarted.isContinuation is true without continuedFrom", () => {
    const ev = toTraceEvent(started({ isContinuation: true }), 2);
    if (ev?.kind !== "run-started") throw new Error("expected run-started");
    expect(ev.isContinuation).toBe(true);
    expect(ev.continuedFrom).toBeUndefined();
    expect(checkTraceEvent(ev).ok).toBe(true);
  });

  it("omits both fields on fresh runs (replay-compatible)", () => {
    const ev = toTraceEvent(started({}), 3);
    if (ev?.kind !== "run-started") throw new Error("expected run-started");
    expect("isContinuation" in ev).toBe(false);
    expect("continuedFrom" in ev).toBe(false);
  });

  it("parseTrace accepts valid continuation fields and rejects wrong types", () => {
    const base = {
      kind: "run-started",
      runId: "c2",
      timestamp: 1,
      iter: -1,
      seq: 0,
      task: "t",
      model: "m",
      provider: "p",
      config: {},
    };
    const valid = parseTrace(JSON.stringify({ ...base, isContinuation: true, continuedFrom: "c1" }));
    expect(valid.events).toHaveLength(1);
    expect(valid.skipped).toEqual({});
    expect(valid.events[0]?.kind === "run-started" && valid.events[0].isContinuation).toBe(true);
    expect(valid.events[0]?.kind === "run-started" && valid.events[0].continuedFrom).toBe("c1");

    const badBool = checkTraceEvent({ ...base, isContinuation: "yes" });
    expect(badBool.ok).toBe(false);
    const badFrom = checkTraceEvent({ ...base, continuedFrom: 42 });
    expect(badFrom.ok).toBe(false);
  });
});
