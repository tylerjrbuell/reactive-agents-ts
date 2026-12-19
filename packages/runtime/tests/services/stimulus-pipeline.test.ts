import { describe, it, expect } from "bun:test";
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  TestClock,
  TestContext,
} from "effect";
import { createStimulusEnvelope, type StimulusEnvelope } from "../../src/stimulus-envelope.js";
import {
  STIMULUS_OUTCOMES,
  type StimulusOutcome,
} from "../../src/services/run-ledger-facts.js";
import { RunStoreLive, RunStoreService } from "../../src/services/run-store.js";
import {
  StimulusPipelineLive,
  StimulusPipelineService,
  isWithinQuietHours,
} from "../../src/services/stimulus-pipeline.js";

const makeTestLayer = () => {
  const storeLayer = RunStoreLive(":memory:");
  const pipelineLayer = StimulusPipelineLive.pipe(Layer.provide(storeLayer));
  return Layer.mergeAll(TestContext.TestContext, storeLayer, pipelineLayer);
};

const makeStimulus = (overrides: {
  ruleId?: string;
  entityKey?: string;
  wakeupId: string;
  payload?: unknown;
  timestamp?: number;
  workItemId?: string;
  runId?: string;
}): Effect.Effect<StimulusEnvelope> =>
  createStimulusEnvelope({
    vouched: {
      ruleId: overrides.ruleId ?? "rule-ci",
      source: "webhook:github",
      entityKey: overrides.entityKey ?? "repo#1",
      wakeupId: overrides.wakeupId,
      timestamp: overrides.timestamp ?? 1_000,
      trusted: false,
      ...(overrides.workItemId !== undefined ? { workItemId: overrides.workItemId } : {}),
      ...(overrides.runId !== undefined ? { runId: overrides.runId } : {}),
    },
    payload: overrides.payload ?? "status=failed",
  }).pipe(Effect.orDie);

describe("StimulusPipeline — zero-token combinators (TestClock driven)", () => {
  it("dedupe suppresses duplicates within TTL and allows firing after TTL expires", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const pipeline = yield* StimulusPipelineService;
        const store = yield* RunStoreService;
        const rule = { dedupe: { ttlMs: 5_000 } };

        const s1 = yield* makeStimulus({ wakeupId: "w-1", payload: "same" });
        const s2 = yield* makeStimulus({ wakeupId: "w-2", payload: "same" });
        const s3 = yield* makeStimulus({ wakeupId: "w-3", payload: "same" });

        const r1 = yield* pipeline.evaluate(s1, rule);
        yield* TestClock.adjust(Duration.millis(2_000));
        const r2 = yield* pipeline.evaluate(s2, rule);
        yield* TestClock.adjust(Duration.millis(3_000));
        const r3 = yield* pipeline.evaluate(s3, rule);

        const facts = yield* store.listStimulusEvaluations({ ruleId: "rule-ci" });
        return { r1, r2, r3, facts };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.r1.outcome).toBe("fired");
    expect(result.r2.outcome).toBe("deduped");
    expect(result.r3.outcome).toBe("fired");
    expect(result.facts.map((f) => f.outcome)).toEqual(["fired", "deduped", "fired"]);
  });

  it("debounce coalesces bursts per key, marks superseded stimuli debounced, and fires only the latest", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const pipeline = yield* StimulusPipelineService;
        const store = yield* RunStoreService;
        const rule = { debounce: { windowMs: 1_000 } };
        const firedWakeups: string[] = [];

        const s1 = yield* makeStimulus({ wakeupId: "w-1", payload: "v1" });
        const s2 = yield* makeStimulus({ wakeupId: "w-2", payload: "v2" });

        const f1 = yield* Effect.fork(
          pipeline.evaluate(s1, rule, (s) =>
            Effect.sync(() => {
              firedWakeups.push(s.vouched.wakeupId);
              return s.vouched.wakeupId;
            }),
          ),
        );
        yield* TestClock.adjust(Duration.millis(400));

        const f2 = yield* Effect.fork(
          pipeline.evaluate(s2, rule, (s) =>
            Effect.sync(() => {
              firedWakeups.push(s.vouched.wakeupId);
              return s.vouched.wakeupId;
            }),
          ),
        );

        // Superseded s1 resolves immediately upon s2 arrival
        const r1 = yield* Fiber.join(f1);

        // Advancing 700ms (total 1100ms since s1, only 700ms since s2) must not fire s2 yet
        yield* TestClock.adjust(Duration.millis(700));
        expect(firedWakeups).toEqual([]);

        // Advancing final 300ms (1000ms since s2) fires s2
        yield* TestClock.adjust(Duration.millis(300));
        const r2 = yield* Fiber.join(f2);

        const facts = yield* store.listStimulusEvaluations({ ruleId: "rule-ci" });
        return { r1, r2, firedWakeups, facts };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.r1.outcome).toBe("debounced");
    expect(result.r1.fired).toBe(false);
    expect(result.r2.outcome).toBe("fired");
    expect(result.r2.handlerResult).toBe("w-2");
    expect(result.firedWakeups).toEqual(["w-2"]);
    expect(result.facts.map((f) => f.outcome)).toEqual(["debounced", "fired"]);
  });

  it("edgeTrigger suppresses unchanged stateHash and enforces cooldown even on changed stateHash", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const pipeline = yield* StimulusPipelineService;
        const rule = { edgeTrigger: { cooldownMs: 10_000 } };

        const s1 = yield* makeStimulus({ wakeupId: "w-1", payload: "state=A" });
        const s2Same = yield* makeStimulus({ wakeupId: "w-2", payload: "state=A" });
        const s3ChangedTooSoon = yield* makeStimulus({ wakeupId: "w-3", payload: "state=B" });
        const s4ChangedAfterCooldown = yield* makeStimulus({
          wakeupId: "w-4",
          payload: "state=B",
        });

        const r1 = yield* pipeline.evaluate(s1, rule);
        yield* TestClock.adjust(Duration.millis(12_000));
        const r2 = yield* pipeline.evaluate(s2Same, rule);
        const r3 = yield* pipeline.evaluate(s3ChangedTooSoon, rule);

        // Reset: r3 fired because 12s >= 10s cooldown! Now test cooldown right after r3:
        yield* TestClock.adjust(Duration.millis(3_000));
        const s5CooldownBlocked = yield* makeStimulus({ wakeupId: "w-5", payload: "state=C" });
        const r5 = yield* pipeline.evaluate(s5CooldownBlocked, rule);

        yield* TestClock.adjust(Duration.millis(7_000));
        const r4 = yield* pipeline.evaluate(s4ChangedAfterCooldown, rule);

        return { r1, r2, r3, r5, r4 };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.r1.outcome).toBe("fired");
    expect(result.r2.outcome).toBe("edge_suppressed");
    expect(result.r3.outcome).toBe("fired");
    expect(result.r5.outcome).toBe("edge_suppressed");
    // state=B matches lastFired state=B, so still edge_suppressed even after cooldown
    expect(result.r4.outcome).toBe("edge_suppressed");
  });

  it("precheck skips deterministically when predicate returns false and fires when true", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const pipeline = yield* StimulusPipelineService;
        const rule = {
          precheck: (s: StimulusEnvelope) =>
            s.untrusted.raw.includes("severity=high")
              ? { pass: true }
              : { pass: false, reason: "low severity ignored" },
        };

        const low = yield* makeStimulus({ wakeupId: "w-low", payload: "severity=low" });
        const high = yield* makeStimulus({ wakeupId: "w-high", payload: "severity=high" });

        const r1 = yield* pipeline.evaluate(low, rule);
        const r2 = yield* pipeline.evaluate(high, rule);
        return { r1, r2 };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.r1.outcome).toBe("precheck_skipped");
    expect(result.r1.evaluation.reason).toBe("low severity ignored");
    expect(result.r2.outcome).toBe("fired");
  });

  it("quietHours handles overnight windows, IANA timezones, defer vs drop policies, and outside-window firing", async () => {
    // 2026-01-15T04:00:00Z is 23:00 EST in America/New_York (inside 22:00-07:00),
    // and 04:00 UTC (also inside 22:00-07:00 UTC).
    // 2026-01-15T15:00:00Z is 10:00 EST (outside 22:00-07:00 in both NY and UTC).
    const nyNightUtcMs = Date.parse("2026-01-15T04:00:00Z");
    const nyDayUtcMs = Date.parse("2026-01-15T15:00:00Z");
    // 2026-01-15T08:00:00Z is 03:00 EST (inside NY quiet hours) but 08:00 UTC (outside UTC quiet hours)
    const nyNightUtcDayMs = Date.parse("2026-01-15T08:00:00Z");

    expect(
      isWithinQuietHours(nyNightUtcDayMs, {
        start: "22:00",
        end: "07:00",
        timezone: "America/New_York",
      }),
    ).toBe(true);
    expect(
      isWithinQuietHours(nyNightUtcDayMs, {
        start: "22:00",
        end: "07:00",
        timezone: "UTC",
      }),
    ).toBe(false);
    expect(
      isWithinQuietHours(nyDayUtcMs, {
        start: "22:00",
        end: "07:00",
        timezone: "America/New_York",
      }),
    ).toBe(false);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const pipeline = yield* StimulusPipelineService;

        yield* TestClock.setTime(nyNightUtcMs);
        const sDefer = yield* makeStimulus({ wakeupId: "w-defer", payload: "p1" });
        const sDrop = yield* makeStimulus({ wakeupId: "w-drop", payload: "p2" });

        const rDefer = yield* pipeline.evaluate(sDefer, {
          quietHours: {
            enabled: true,
            start: "22:00",
            end: "07:00",
            timezone: "America/New_York",
            policy: "defer",
          },
        });
        const rDrop = yield* pipeline.evaluate(sDrop, {
          quietHours: {
            enabled: true,
            start: "22:00",
            end: "07:00",
            timezone: "America/New_York",
            policy: "drop",
          },
        });

        const deferredBeforeDrain = yield* pipeline.listDeferred("rule-ci");
        const drained = yield* pipeline.drainDeferred("rule-ci");
        const deferredAfterDrain = yield* pipeline.listDeferred("rule-ci");

        yield* TestClock.setTime(nyDayUtcMs);
        const sDay = yield* makeStimulus({ wakeupId: "w-day", payload: "p3" });
        const rDay = yield* pipeline.evaluate(sDay, {
          quietHours: {
            enabled: true,
            start: "22:00",
            end: "07:00",
            timezone: "America/New_York",
            policy: "defer",
          },
        });

        return { rDefer, rDrop, deferredBeforeDrain, drained, deferredAfterDrain, rDay };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.rDefer.outcome).toBe("quiet_hours_deferred");
    expect(result.rDefer.deferred).toBe(true);
    expect(result.rDrop.outcome).toBe("quiet_hours_deferred");
    expect(result.rDrop.deferred).toBe(false);
    expect(result.deferredBeforeDrain).toHaveLength(1);
    expect(result.drained).toHaveLength(1);
    expect(result.deferredAfterDrain).toHaveLength(0);
    expect(result.rDay.outcome).toBe("fired");
  });

  it("cancelOn interrupts obsolete in-flight handler fiber, persists cancelled, and executes superseding stimulus", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const pipeline = yield* StimulusPipelineService;
        const store = yield* RunStoreService;
        const rule = { cancelOn: {} };

        const startedFirst = yield* Deferred.make<void>();
        let firstInterrupted = false;

        const s1 = yield* makeStimulus({ wakeupId: "w-1", payload: "commit-1" });
        const s2 = yield* makeStimulus({ wakeupId: "w-2", payload: "commit-2" });

        const f1 = yield* Effect.fork(
          pipeline.evaluate(s1, rule, () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(startedFirst, undefined);
              yield* Effect.sleep(Duration.seconds(30));
              return "first-done";
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  firstInterrupted = true;
                }),
              ),
            ),
          ),
        );

        // Wait until first handler is actively running
        yield* Deferred.await(startedFirst);

        // Superseding stimulus arrives and cancels the first handler
        const r2 = yield* pipeline.evaluate(s2, rule, () => Effect.succeed("second-done"));
        const r1 = yield* Fiber.join(f1);

        const facts = yield* store.listStimulusEvaluations({ ruleId: "rule-ci" });
        return { r1, r2, firstInterrupted, facts };
      }).pipe(Effect.provide(makeTestLayer())),
    );

    expect(result.firstInterrupted).toBe(true);
    expect(result.r1.outcome).toBe("cancelled");
    expect(result.r1.fired).toBe(false);
    expect(result.r2.outcome).toBe("fired");
    expect(result.r2.handlerResult).toBe("second-done");
    expect(result.facts.map((f) => f.outcome)).toEqual(["cancelled", "fired"]);
  });

  it("persists all 7 StimulusOutcome values as StimulusEvaluated facts on C1 RunStore", async () => {
    const recordedOutcomes = await Effect.runPromise(
      Effect.gen(function* () {
        const pipeline = yield* StimulusPipelineService;
        const store = yield* RunStoreService;

        // 1. fired + 2. deduped
        const sFired = yield* makeStimulus({ ruleId: "r-all", wakeupId: "w-fired", payload: "a" });
        yield* pipeline.evaluate(sFired, { dedupe: { ttlMs: 5_000 } });
        const sDeduped = yield* makeStimulus({ ruleId: "r-all", wakeupId: "w-dedup", payload: "a" });
        yield* pipeline.evaluate(sDeduped, { dedupe: { ttlMs: 5_000 } });

        // 3. debounced
        const fDeb1 = yield* Effect.fork(
          pipeline.evaluate(
            yield* makeStimulus({ ruleId: "r-all", entityKey: "deb", wakeupId: "w-deb-1", payload: "1" }),
            { debounce: { windowMs: 1_000 } },
          ),
        );
        yield* TestClock.adjust(Duration.millis(200));
        const fDeb2 = yield* Effect.fork(
          pipeline.evaluate(
            yield* makeStimulus({ ruleId: "r-all", entityKey: "deb", wakeupId: "w-deb-2", payload: "2" }),
            { debounce: { windowMs: 1_000 } },
          ),
        );
        yield* Fiber.join(fDeb1);
        yield* TestClock.adjust(Duration.millis(1_000));
        yield* Fiber.join(fDeb2);

        // 4. edge_suppressed
        const sEdge1 = yield* makeStimulus({ ruleId: "r-all", entityKey: "edge", wakeupId: "w-edge-1", payload: "same" });
        const sEdge2 = yield* makeStimulus({ ruleId: "r-all", entityKey: "edge", wakeupId: "w-edge-2", payload: "same" });
        yield* pipeline.evaluate(sEdge1, { edgeTrigger: {} });
        yield* pipeline.evaluate(sEdge2, { edgeTrigger: {} });

        // 5. precheck_skipped
        const sSkip = yield* makeStimulus({ ruleId: "r-all", entityKey: "pre", wakeupId: "w-pre", payload: "skip" });
        yield* pipeline.evaluate(sSkip, { precheck: () => false });

        // 6. quiet_hours_deferred
        yield* TestClock.setTime(Date.parse("2026-01-15T02:00:00Z"));
        const sQuiet = yield* makeStimulus({ ruleId: "r-all", entityKey: "qh", wakeupId: "w-qh", payload: "night" });
        yield* pipeline.evaluate(sQuiet, {
          quietHours: { start: "22:00", end: "07:00", timezone: "UTC", policy: "defer" },
        });

        // 7. cancelled
        const started = yield* Deferred.make<void>();
        const fCancel = yield* Effect.fork(
          pipeline.evaluate(
            yield* makeStimulus({ ruleId: "r-all", entityKey: "can", wakeupId: "w-can-1", payload: "slow" }),
            { cancelOn: {} },
            () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.sleep(Duration.seconds(60))),
              ),
          ),
        );
        yield* Deferred.await(started);
        yield* pipeline.evaluate(
          yield* makeStimulus({ ruleId: "r-all", entityKey: "can", wakeupId: "w-can-2", payload: "fast" }),
          { cancelOn: {} },
          () => Effect.void,
        );
        yield* Fiber.join(fCancel);

        const facts = yield* store.listStimulusEvaluations({ ruleId: "r-all" });
        return new Set<StimulusOutcome>(facts.map((f) => f.outcome));
      }).pipe(Effect.provide(makeTestLayer())),
    );

    for (const outcome of STIMULUS_OUTCOMES) {
      expect(recordedOutcomes.has(outcome)).toBe(true);
    }
    expect(recordedOutcomes.size).toBe(7);
  });
});
