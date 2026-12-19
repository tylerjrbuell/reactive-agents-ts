import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  STIMULUS_OUTCOMES,
  type StimulusEvaluated,
  type StimulusOutcome,
  simulateTriggerRule,
} from "../../src/index.js";

function makeEvent(
  overrides: Partial<StimulusEvaluated> & {
    readonly evaluationId: string;
    readonly timestamp: number;
  },
): StimulusEvaluated {
  return {
    ruleId: "rule-a",
    entityKey: "entity-1",
    stateHash: `hash-${overrides.evaluationId}`,
    outcome: "fired",
    reason: `recorded-${overrides.evaluationId}`,
    ...overrides,
  };
}

function sumCounts(result: {
  readonly wouldFire: number;
  readonly deduped: number;
  readonly debounced: number;
  readonly edgeSuppressed: number;
  readonly precheckSkipped: number;
  readonly quietHoursDeferred: number;
  readonly cancelled: number;
}): number {
  return (
    result.wouldFire +
    result.deduped +
    result.debounced +
    result.edgeSuppressed +
    result.precheckSkipped +
    result.quietHoursDeferred +
    result.cancelled
  );
}

describe("simulateTriggerRule", () => {
  it("handles empty history", () => {
    const result = simulateTriggerRule([]);
    expect(result.totalEvaluated).toBe(0);
    expect(sumCounts(result)).toBe(0);
    expect(result.byRule).toEqual([]);
    expect(result.byEntity).toEqual([]);
    expect(result.samples.fired).toEqual([]);
    expect(result.samples.suppressed).toEqual([]);
  });

  it("replays all 7 recorded StimulusOutcome kinds verbatim when ruleConfig is omitted", () => {
    const events: StimulusEvaluated[] = STIMULUS_OUTCOMES.map(
      (outcome: StimulusOutcome, idx: number) =>
        makeEvent({
          evaluationId: `ev-${idx}`,
          ruleId: idx % 2 === 0 ? "rule-b" : "rule-a",
          entityKey: idx % 3 === 0 ? "entity-z" : "entity-a",
          timestamp: 1_000 + idx * 100,
          outcome,
          reason: `reason-${outcome}`,
        }),
    );

    const result = simulateTriggerRule(events);
    expect(result.totalEvaluated).toBe(7);
    expect(sumCounts(result)).toBe(7);
    expect(result.wouldFire).toBe(1);
    expect(result.deduped).toBe(1);
    expect(result.debounced).toBe(1);
    expect(result.edgeSuppressed).toBe(1);
    expect(result.precheckSkipped).toBe(1);
    expect(result.quietHoursDeferred).toBe(1);
    expect(result.cancelled).toBe(1);
    expect(result.samples.fired).toHaveLength(1);
    expect(result.samples.fired[0]?.recordedOutcome).toBe("fired");
    // Default maxSamples is 5 per bucket
    expect(result.samples.suppressed).toHaveLength(5);

    // Deterministic key ordering
    expect(result.byRule.map((r) => r.key)).toEqual(["rule-a", "rule-b"]);
    expect(result.byEntity.map((e) => e.key)).toEqual(["entity-a", "entity-z"]);
  });

  it("replays recorded outcomes when ruleConfig has no active combinators", () => {
    const events = [
      makeEvent({ evaluationId: "e1", timestamp: 10, outcome: "deduped" }),
      makeEvent({ evaluationId: "e2", timestamp: 20, outcome: "fired" }),
    ];

    const result = simulateTriggerRule(events, {});
    expect(result.totalEvaluated).toBe(2);
    expect(result.deduped).toBe(1);
    expect(result.wouldFire).toBe(1);
  });

  it("simulates dedupe TTL window", () => {
    const events = [
      makeEvent({ evaluationId: "e1", timestamp: 1_000, stateHash: "s1" }),
      makeEvent({ evaluationId: "e2", timestamp: 1_500, stateHash: "s1" }),
      makeEvent({ evaluationId: "e3", timestamp: 2_100, stateHash: "s1" }),
      makeEvent({ evaluationId: "e4", timestamp: 2_200, stateHash: "s2" }),
    ];

    const result = simulateTriggerRule(events, { dedupe: { ttlMs: 1_000 } });
    expect(result.totalEvaluated).toBe(4);
    expect(result.wouldFire).toBe(3);
    expect(result.deduped).toBe(1);
    expect(result.samples.suppressed[0]?.evaluationId).toBe("e2");
    expect(result.samples.suppressed[0]?.outcome).toBe("deduped");
  });

  it("simulates debounce burst coalescing with mid-stream and end-of-stream flushes", () => {
    const events = [
      makeEvent({ evaluationId: "b1", timestamp: 100 }),
      makeEvent({ evaluationId: "b2", timestamp: 200 }),
      makeEvent({ evaluationId: "b3", timestamp: 300 }),
      // arrives well after b3's window (300 + 250 = 550)
      makeEvent({ evaluationId: "b4", timestamp: 1_000 }),
    ];

    const result = simulateTriggerRule(events, { debounce: { windowMs: 250 } });
    expect(result.totalEvaluated).toBe(4);
    expect(sumCounts(result)).toBe(4);
    expect(result.debounced).toBe(2);
    expect(result.wouldFire).toBe(2);
    expect(result.samples.fired.map((s) => s.evaluationId)).toEqual(["b3", "b4"]);
    expect(result.samples.suppressed.map((s) => s.evaluationId)).toEqual(["b1", "b2"]);
  });

  it("simulates edgeTrigger unchanged stateHash and cooldown", () => {
    const events = [
      makeEvent({ evaluationId: "e1", timestamp: 1_000, stateHash: "h1" }),
      makeEvent({ evaluationId: "e2", timestamp: 1_200, stateHash: "h1" }),
      makeEvent({ evaluationId: "e3", timestamp: 1_300, stateHash: "h2" }),
      makeEvent({ evaluationId: "e4", timestamp: 2_000, stateHash: "h2" }),
    ];

    const result = simulateTriggerRule(events, {
      edgeTrigger: { cooldownMs: 500 },
    });
    expect(result.totalEvaluated).toBe(4);
    expect(result.wouldFire).toBe(2);
    expect(result.edgeSuppressed).toBe(2);
    expect(result.samples.suppressed[0]?.reason).toContain("unchanged");
    expect(result.samples.suppressed[1]?.reason).toContain("cooldown");
  });

  it("simulates precheck returning boolean, reason object, and Effect", () => {
    const events = [
      makeEvent({
        evaluationId: "p1",
        timestamp: 100,
        metadata: { allow: true },
      }),
      makeEvent({
        evaluationId: "p2",
        timestamp: 200,
        metadata: { allow: false, why: "low priority" },
      }),
      makeEvent({
        evaluationId: "p3",
        timestamp: 300,
        metadata: { allow: false },
      }),
    ];

    const boolResult = simulateTriggerRule(events, {
      precheck: (env) => {
        const data = env.untrusted.data as { allow?: boolean };
        return Boolean(data.allow);
      },
    });
    expect(boolResult.wouldFire).toBe(1);
    expect(boolResult.precheckSkipped).toBe(2);

    const effectResult = simulateTriggerRule(events, {
      precheck: (env) =>
        Effect.sync(() => {
          const data = env.untrusted.data as { allow?: boolean; why?: string };
          return data.allow
            ? { pass: true }
            : { pass: false, reason: data.why ?? "blocked" };
        }),
    });
    expect(effectResult.wouldFire).toBe(1);
    expect(effectResult.precheckSkipped).toBe(2);
    expect(effectResult.samples.suppressed[0]?.reason).toBe("low priority");
    expect(effectResult.samples.suppressed[1]?.reason).toBe("blocked");
  });

  it("simulates quietHours reusing StimulusPipeline helper", () => {
    const insideQuiet = Date.UTC(2026, 5, 1, 23, 30, 0);
    const outsideQuiet = Date.UTC(2026, 5, 2, 12, 0, 0);
    const events = [
      makeEvent({ evaluationId: "q1", timestamp: insideQuiet }),
      makeEvent({ evaluationId: "q2", timestamp: outsideQuiet }),
    ];

    const result = simulateTriggerRule(events, {
      quietHours: {
        start: "22:00",
        end: "07:00",
        timezone: "UTC",
        policy: "defer",
      },
    });
    expect(result.wouldFire).toBe(1);
    expect(result.quietHoursDeferred).toBe(1);
    expect(result.samples.suppressed[0]?.evaluationId).toBe("q1");
    expect(result.samples.suppressed[0]?.reason).toContain("policy=defer");

    const dropResult = simulateTriggerRule(events, {
      quietHours: {
        start: "22:00",
        end: "07:00",
        timezone: "UTC",
        policy: "drop",
      },
    });
    expect(dropResult.quietHoursDeferred).toBe(1);
    expect(dropResult.samples.suppressed[0]?.reason).toContain("dropped");
  });

  it("simulates cancelOn transitioning earlier fired tally and breakdowns to cancelled", () => {
    const events = [
      makeEvent({
        evaluationId: "c1",
        ruleId: "rule-x",
        entityKey: "ent-1",
        timestamp: 100,
        metadata: { wakeupId: "w1", priority: 1 },
      }),
      makeEvent({
        evaluationId: "c2",
        ruleId: "rule-x",
        entityKey: "ent-1",
        timestamp: 200,
        metadata: { wakeupId: "w2", priority: 2 },
      }),
      makeEvent({
        evaluationId: "c3",
        ruleId: "rule-x",
        entityKey: "ent-1",
        timestamp: 300,
        metadata: { wakeupId: "w3", priority: 1 },
      }),
    ];

    const result = simulateTriggerRule(events, {
      cancelOn: {
        match: (incoming, active) => {
          const inP = (incoming.untrusted.data as { priority?: number }).priority ?? 0;
          const actP = (active.untrusted.data as { priority?: number }).priority ?? 0;
          return inP >= actP;
        },
      },
    });

    // c1 fired -> cancelled by c2; c2 fired -> NOT cancelled by c3 (priority 1 < 2); c3 fired
    expect(result.totalEvaluated).toBe(3);
    expect(sumCounts(result)).toBe(3);
    expect(result.cancelled).toBe(1);
    expect(result.wouldFire).toBe(2);

    expect(result.byRule[0]).toEqual({
      key: "rule-x",
      totalEvaluated: 3,
      wouldFire: 2,
      deduped: 0,
      debounced: 0,
      edgeSuppressed: 0,
      precheckSkipped: 0,
      quietHoursDeferred: 0,
      cancelled: 1,
    });
    expect(result.byEntity[0]).toEqual({
      key: "ent-1",
      totalEvaluated: 3,
      wouldFire: 2,
      deduped: 0,
      debounced: 0,
      edgeSuppressed: 0,
      precheckSkipped: 0,
      quietHoursDeferred: 0,
      cancelled: 1,
    });

    expect(result.samples.fired.map((s) => s.evaluationId)).toEqual(["c2", "c3"]);
    expect(result.samples.suppressed).toHaveLength(1);
    expect(result.samples.suppressed[0]?.evaluationId).toBe("c1");
    expect(result.samples.suppressed[0]?.outcome).toBe("cancelled");
  });

  it("is deterministic regardless of input order and does not mutate input", () => {
    const ordered = [
      makeEvent({ evaluationId: "a", timestamp: 1_000, stateHash: "h1" }),
      makeEvent({ evaluationId: "b", timestamp: 1_200, stateHash: "h1" }),
      makeEvent({ evaluationId: "c", timestamp: 2_000, stateHash: "h2" }),
      makeEvent({ evaluationId: "d", timestamp: 2_000, stateHash: "h2" }),
    ];
    const shuffled = [ordered[3]!, ordered[1]!, ordered[0]!, ordered[2]!];
    const shuffledCopy = [...shuffled];

    const rule = {
      dedupe: { ttlMs: 500 },
      edgeTrigger: { cooldownMs: 200 },
    };

    const r1 = simulateTriggerRule(ordered, rule);
    const r2 = simulateTriggerRule(shuffled, rule);
    expect(r2).toEqual(r1);
    expect(shuffled).toEqual(shuffledCopy);
  });

  it("respects custom maxSamples", () => {
    const events = Array.from({ length: 10 }, (_, i) =>
      makeEvent({ evaluationId: `m-${i}`, timestamp: i * 10 }),
    );
    const result = simulateTriggerRule(events, undefined, { maxSamples: 2 });
    expect(result.wouldFire).toBe(10);
    expect(result.samples.fired).toHaveLength(2);
    expect(result.samples.suppressed).toHaveLength(0);

    const zeroResult = simulateTriggerRule(events, undefined, { maxSamples: 0 });
    expect(zeroResult.samples.fired).toHaveLength(0);
  });
});
