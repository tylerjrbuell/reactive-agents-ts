import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import {
  PrecheckResultSchema,
  evaluatePrecheck,
  getJsonPath,
  ConcurrencyPolicySchema,
  CoalescePolicySchema,
  makeCoalesceBuffer,
  makeAutomationGate,
  ThresholdWatchRuleSchema,
  evaluateThresholdWatch,
  ChainedTriggerSchema,
  matchesChainedTrigger,
  AutomationCircuitPolicySchema,
  makeAutomationCircuitBreaker,
} from "../src/automation/index.js";

describe("Automation Primitives", () => {
  // ─── 1. Zero-Token Precheck Gate ───────────────────────────────────────────

  describe("precheck", () => {
    it("decodes valid PrecheckResult with Schema", () => {
      const decoded = Schema.decodeUnknownSync(PrecheckResultSchema)({
        wake: false,
        reason: "no-change",
        durationMs: 2,
      });
      expect(decoded.wake).toBe(false);
      expect(decoded.reason).toBe("no-change");
      expect(decoded.durationMs).toBe(2);
    });

    it("extracts nested dot and bracket paths via getJsonPath", () => {
      const sample = { a: { b: [{ c: 42 }, { c: 99 }] }, flag: true };
      expect(getJsonPath(sample, "a.b[0].c")).toBe(42);
      expect(getJsonPath(sample, "a.b.1.c")).toBe(99);
      expect(getJsonPath(sample, "flag")).toBe(true);
      expect(getJsonPath(sample, "a.missing.path")).toBeUndefined();
      expect(getJsonPath(null, "a")).toBeUndefined();
    });

    it("skips waking when watched paths are unchanged", async () => {
      let now = 100;
      const result = await Effect.runPromise(
        evaluatePrecheck({
          priorState: { status: "ok", count: 5, noise: "a" },
          currentState: { status: "ok", count: 5, noise: "b" },
          watchPaths: ["status", "count"],
          now: () => {
            const t = now;
            now += 4;
            return t;
          },
        }),
      );
      expect(result.wake).toBe(false);
      expect(result.reason).toBe("no-change");
      expect(result.durationMs).toBe(4);
    });

    it("wakes with diffPayload when a watched path changes", async () => {
      const result = await Effect.runPromise(
        evaluatePrecheck({
          priorState: { status: "ok", metrics: { errors: 0 } },
          currentState: { status: "degraded", metrics: { errors: 3 } },
          watchPaths: ["status", "metrics.errors"],
        }),
      );
      expect(result.wake).toBe(true);
      expect(result.reason).toBe("state-changed");
      expect(result.diffPayload).toEqual({
        status: { before: "ok", after: "degraded" },
        "metrics.errors": { before: 0, after: 3 },
      });
    });

    it("supports path equality and negated comparison", async () => {
      const eqSkip = await Effect.runPromise(
        evaluatePrecheck({
          currentState: { health: { ok: false } },
          path: "health.ok",
          expected: true,
        }),
      );
      expect(eqSkip.wake).toBe(false);

      const neqWake = await Effect.runPromise(
        evaluatePrecheck({
          currentState: { health: { ok: false } },
          path: "health.ok",
          expected: true,
          negate: true,
        }),
      );
      expect(neqWake.wake).toBe(true);
      expect(neqWake.diffPayload).toEqual({ path: "health.ok", expected: true, actual: false });
    });

    it("supports deterministic predicate returning boolean or structured decision", async () => {
      const skip = await Effect.runPromise(
        evaluatePrecheck({
          priorState: 10,
          currentState: 12,
          predicate: ({ priorState, currentState }) =>
            currentState - (priorState ?? 0) > 5,
        }),
      );
      expect(skip.wake).toBe(false);

      const wake = await Effect.runPromise(
        evaluatePrecheck({
          priorState: 10,
          currentState: 20,
          predicate: ({ priorState, currentState }) => ({
            wake: currentState > (priorState ?? 0),
            reason: "delta-exceeded",
            diffPayload: { delta: currentState - (priorState ?? 0) },
          }),
        }),
      );
      expect(wake.wake).toBe(true);
      expect(wake.reason).toBe("delta-exceeded");
      expect(wake.diffPayload).toEqual({ delta: 10 });
    });

    it("guards slow Effect predicates with timeoutMs and defaults to skip", async () => {
      const timedOut = await Effect.runPromise(
        evaluatePrecheck({
          currentState: { id: 1 },
          predicate: () => Effect.sleep("200 millis").pipe(Effect.as(true)),
          timeoutMs: 25,
        }),
      );
      expect(timedOut.wake).toBe(false);
      expect(timedOut.reason).toBe("precheck-timeout");
    });

    it("does not crash when a predicate fails inside Effect", async () => {
      const failed = await Effect.runPromise(
        evaluatePrecheck({
          currentState: { id: 1 },
          predicate: () => Effect.fail("boom"),
        }),
      );
      expect(failed.wake).toBe(false);
      expect(failed.reason).toBe("precheck-error");
    });
  });

  // ─── 2. Debounce, Coalesce & Concurrency Policy ────────────────────────────

  describe("coalesce", () => {
    it("validates ConcurrencyPolicySchema and CoalescePolicySchema", () => {
      expect(Schema.decodeUnknownSync(ConcurrencyPolicySchema)("skip-if-running")).toBe("skip-if-running");
      expect(Schema.decodeUnknownSync(ConcurrencyPolicySchema)("queue-latest")).toBe("queue-latest");
      expect(Schema.decodeUnknownSync(ConcurrencyPolicySchema)("cancel-previous")).toBe("cancel-previous");

      const policy = Schema.decodeUnknownSync(CoalescePolicySchema)({
        windowMs: 500,
        dedupeKey: "github:push",
        maxBatchSize: 3,
      });
      expect(policy.windowMs).toBe(500);
      expect(policy.dedupeKey).toBe("github:push");
      expect(policy.maxBatchSize).toBe(3);
    });

    it("collapses rapid bursts under the same dedupeKey and flushes after windowMs", async () => {
      let now = 1_000;
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const buffer = yield* makeCoalesceBuffer<string>(
            { windowMs: 500, dedupeKey: "alerts" },
            { nowMs: () => now },
          );

          yield* buffer.enqueue("e1");
          now = 1_200;
          yield* buffer.enqueue("e2");
          now = 1_400;
          yield* buffer.enqueue("e3");

          const tooEarly = yield* buffer.flushReady();
          now = 1_500;
          const ready = yield* buffer.flushReady();
          const remaining = yield* buffer.pendingCount();

          return { tooEarly, ready, remaining };
        }),
      );

      expect(result.tooEarly).toHaveLength(0);
      expect(result.ready).toHaveLength(1);
      expect(result.ready[0]?.dedupeKey).toBe("alerts");
      expect(result.ready[0]?.items).toEqual(["e1", "e2", "e3"]);
      expect(result.ready[0]?.droppedCount).toBe(0);
      expect(result.ready[0]?.firstTimestampMs).toBe(1_000);
      expect(result.ready[0]?.lastTimestampMs).toBe(1_400);
      expect(result.remaining).toBe(0);
    });

    it("caps batch size at maxBatchSize and counts dropped items", async () => {
      const batches = await Effect.runPromise(
        Effect.gen(function* () {
          const buffer = yield* makeCoalesceBuffer<number>(
            { windowMs: 5_000, dedupeKey: "burst", maxBatchSize: 2 },
            { nowMs: () => 100 },
          );
          yield* buffer.enqueue(1);
          yield* buffer.enqueue(2);
          yield* buffer.enqueue(3);
          yield* buffer.enqueue(4);
          return yield* buffer.flushAll();
        }),
      );

      expect(batches).toHaveLength(1);
      expect(batches[0]?.items).toEqual([3, 4]);
      expect(batches[0]?.droppedCount).toBe(2);
    });

    it("enforces skip-if-running concurrency policy", async () => {
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const gate = yield* makeAutomationGate<string>("skip-if-running");
          const first = yield* gate.tryAcquire("a");
          const second = yield* gate.tryAcquire("b");
          const firstRunId = first.action === "run" ? first.runId : -1;
          yield* gate.complete(firstRunId);
          const third = yield* gate.tryAcquire("c");
          return { first, second, third };
        }),
      );

      expect(res.first.action).toBe("run");
      expect(res.second).toEqual({ action: "skip", reason: "already-running" });
      expect(res.third.action).toBe("run");
    });

    it("enforces queue-latest concurrency policy", async () => {
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const gate = yield* makeAutomationGate<string>("queue-latest");
          const r1 = yield* gate.tryAcquire("first");
          const q1 = yield* gate.tryAcquire("second");
          const q2 = yield* gate.tryAcquire("third");
          const runId = r1.action === "run" ? r1.runId : -1;
          const after = yield* gate.complete(runId);
          const afterSecond = after.next ? yield* gate.complete(after.next.runId) : { next: null };
          return { r1, q1, q2, after, afterSecond };
        }),
      );

      expect(res.r1.action).toBe("run");
      expect(res.q1).toEqual({ action: "queued", payload: "second", replacedPrevious: false });
      expect(res.q2).toEqual({ action: "queued", payload: "third", replacedPrevious: true });
      expect(res.after.next?.payload).toBe("third");
      expect(res.afterSecond.next).toBeNull();
    });

    it("enforces cancel-previous concurrency policy", async () => {
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const gate = yield* makeAutomationGate<string>("cancel-previous");
          const r1 = yield* gate.tryAcquire("v1");
          const id1 = r1.action === "run" ? r1.runId : -1;
          const r2 = yield* gate.tryAcquire("v2");
          const id2 = r2.action === "run" ? r2.runId : -1;
          const r1Cancelled = yield* gate.isCancelled(id1);
          const r2Cancelled = yield* gate.isCancelled(id2);
          // Completing a cancelled run must not release the active run.
          yield* gate.complete(id1);
          const statusAfterStaleComplete = yield* gate.status();
          yield* gate.complete(id2);
          const statusAfterActiveComplete = yield* gate.status();
          return { r1, r2, r1Cancelled, r2Cancelled, statusAfterStaleComplete, statusAfterActiveComplete };
        }),
      );

      expect(res.r1.action).toBe("run");
      expect(res.r2.action).toBe("run");
      if (res.r2.action === "run" && res.r1.action === "run") {
        expect(res.r2.cancelledRunId).toBe(res.r1.runId);
      }
      expect(res.r1Cancelled).toBe(true);
      expect(res.r2Cancelled).toBe(false);
      expect(res.statusAfterStaleComplete.running).toBe(true);
      expect(res.statusAfterActiveComplete.running).toBe(false);
    });
  });

  // ─── 3. Edge-Triggered Threshold Watcher with Hysteresis ───────────────────

  describe("threshold-watch", () => {
    it("decodes ThresholdWatchRuleSchema", () => {
      const rule = Schema.decodeUnknownSync(ThresholdWatchRuleSchema)({
        metricPath: "cpu.usage",
        operator: "gt",
        threshold: 80,
        hysteresis: 5,
        cooldownMs: 60_000,
      });
      expect(rule.metricPath).toBe("cpu.usage");
      expect(rule.operator).toBe("gt");
    });

    it("fires only on rising edge and respects hysteresis deadband", () => {
      const rule = {
        metricPath: "cpu.usage",
        operator: "gt" as const,
        threshold: 80,
        hysteresis: 10,
      };

      const s0 = evaluateThresholdWatch(rule, undefined, 50, 1_000);
      expect(s0.fire).toBe(false);
      expect(s0.edge).toBe("none");

      const s1 = evaluateThresholdWatch(rule, s0.nextState, 85, 2_000);
      expect(s1.fire).toBe(true);
      expect(s1.edge).toBe("rising");

      // Remains high: must NOT re-fire.
      const s2 = evaluateThresholdWatch(rule, s1.nextState, 90, 3_000);
      expect(s2.fire).toBe(false);
      expect(s2.edge).toBe("none");

      // Drops into deadband (70, 80]: stays active, no falling edge yet.
      const s3 = evaluateThresholdWatch(rule, s2.nextState, 75, 4_000);
      expect(s3.fire).toBe(false);
      expect(s3.edge).toBe("none");
      expect(s3.nextState.active).toBe(true);

      // Rises back above 80 from deadband: must NOT re-fire.
      const s4 = evaluateThresholdWatch(rule, s3.nextState, 82, 5_000);
      expect(s4.fire).toBe(false);
      expect(s4.edge).toBe("none");

      // Drops to 70 (<= 80 - 10): clears active state (falling edge).
      const s5 = evaluateThresholdWatch(rule, s4.nextState, 70, 6_000);
      expect(s5.fire).toBe(false);
      expect(s5.edge).toBe("falling");
      expect(s5.nextState.active).toBe(false);

      // Crosses above 80 again: fires fresh rising edge!
      const s6 = evaluateThresholdWatch(rule, s5.nextState, 81, 7_000);
      expect(s6.fire).toBe(true);
      expect(s6.edge).toBe("rising");
    });

    it("enforces cooldownMs between rising-edge fires", () => {
      const rule = {
        metricPath: "disk.freePct",
        operator: "lt" as const,
        threshold: 20,
        hysteresis: 5,
        cooldownMs: 10_000,
      };

      const s1 = evaluateThresholdWatch(rule, undefined, 15, 1_000);
      expect(s1.fire).toBe(true);

      // Recover above 20 + 5 = 25.
      const s2 = evaluateThresholdWatch(rule, s1.nextState, 30, 2_000);
      expect(s2.edge).toBe("falling");

      // Trip again within cooldown window (5_000 - 1_000 < 10_000).
      const s3 = evaluateThresholdWatch(rule, s2.nextState, 10, 5_000);
      expect(s3.fire).toBe(false);
      expect(s3.reason).toBe("cooldown");

      // Recover and trip after cooldown expires.
      const s4 = evaluateThresholdWatch(rule, s3.nextState, 30, 6_000);
      const s5 = evaluateThresholdWatch(rule, s4.nextState, 10, 12_000);
      expect(s5.fire).toBe(true);
      expect(s5.edge).toBe("rising");
    });

    it("supports changed operator without firing on initial observation", () => {
      const rule = {
        metricPath: "deploy.sha",
        operator: "changed" as const,
        cooldownMs: 5_000,
      };

      const s0 = evaluateThresholdWatch(rule, undefined, "abc", 1_000);
      expect(s0.fire).toBe(false);
      expect(s0.reason).toBe("initialized");

      const s1 = evaluateThresholdWatch(rule, s0.nextState, "abc", 2_000);
      expect(s1.fire).toBe(false);

      const s2 = evaluateThresholdWatch(rule, s1.nextState, "def", 3_000);
      expect(s2.fire).toBe(true);
      expect(s2.edge).toBe("changed");

      // Immediate second change suppressed by cooldown.
      const s3 = evaluateThresholdWatch(rule, s2.nextState, "ghi", 4_000);
      expect(s3.fire).toBe(false);
      expect(s3.reason).toBe("cooldown");
    });
  });

  // ─── 4. Chained Bot/Outcome Trigger Contracts ──────────────────────────────

  describe("chained-triggers", () => {
    it("decodes ChainedTriggerSchema and matches declared filters", () => {
      const rule = Schema.decodeUnknownSync(ChainedTriggerSchema)({
        on: "run.completed",
        sourceBotId: "bot-alpha",
        verdict: "pass",
        triggerId: "nightly-audit",
      });

      expect(
        matchesChainedTrigger(rule, {
          type: "run.completed",
          sourceBotId: "bot-alpha",
          verdict: "pass",
          triggerId: "nightly-audit",
        }),
      ).toBe(true);

      expect(
        matchesChainedTrigger(rule, {
          type: "run.completed",
          sourceBotId: "bot-beta",
          verdict: "pass",
          triggerId: "nightly-audit",
        }),
      ).toBe(false);

      expect(
        matchesChainedTrigger(rule, {
          type: "run.completed",
          sourceBotId: "bot-alpha",
          verdict: "fail",
          triggerId: "nightly-audit",
        }),
      ).toBe(false);

      expect(
        matchesChainedTrigger(rule, {
          type: "run.failed",
          sourceBotId: "bot-alpha",
          verdict: "pass",
          triggerId: "nightly-audit",
        }),
      ).toBe(false);
    });

    it("supports wildcard matching when optional filters are omitted", () => {
      const rule = { on: "decision.rejected" as const };
      expect(
        matchesChainedTrigger(rule, {
          type: "decision.rejected",
          sourceBotId: "any-bot",
          triggerId: "any-trigger",
        }),
      ).toBe(true);
      expect(matchesChainedTrigger(rule, { type: "decision.approved" })).toBe(false);
    });
  });

  // ─── 5. Per-Automation Circuit Breaker & Rate Cap ──────────────────────────

  describe("circuit-breaker", () => {
    it("decodes AutomationCircuitPolicySchema", () => {
      const policy = Schema.decodeUnknownSync(AutomationCircuitPolicySchema)({
        maxConsecutiveFailures: 3,
        maxRunsPerHour: 10,
        maxRunsPerDay: 50,
        maxDailyCostUsd: 2.5,
      });
      expect(policy.maxConsecutiveFailures).toBe(3);
      expect(policy.maxDailyCostUsd).toBe(2.5);
    });

    it("trips open after consecutive failures and recovers on reset()", async () => {
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const breaker = yield* makeAutomationCircuitBreaker({
            maxConsecutiveFailures: 3,
          });
          const a0 = yield* breaker.checkAllowed(1_000);
          yield* breaker.recordFailure(0, 1_100);
          yield* breaker.recordFailure(0, 1_200);
          const a2 = yield* breaker.checkAllowed(1_300);
          yield* breaker.recordFailure(0, 1_400);
          const tripped = yield* breaker.checkAllowed(1_500);
          yield* breaker.reset();
          const afterReset = yield* breaker.checkAllowed(1_600);
          return { a0, a2, tripped, afterReset };
        }),
      );

      expect(res.a0.allowed).toBe(true);
      expect(res.a2.allowed).toBe(true);
      expect(res.a2.consecutiveFailures).toBe(2);
      expect(res.tripped.allowed).toBe(false);
      expect(res.tripped.state).toBe("open");
      expect(res.tripped.tripReason).toBe("consecutive-failures");
      expect(res.afterReset.allowed).toBe(true);
      expect(res.afterReset.state).toBe("closed");
      expect(res.afterReset.consecutiveFailures).toBe(0);
    });

    it("resets consecutiveFailures on success", async () => {
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const breaker = yield* makeAutomationCircuitBreaker({
            maxConsecutiveFailures: 2,
          });
          yield* breaker.recordFailure(0, 1_000);
          yield* breaker.recordSuccess(0, 1_100);
          yield* breaker.recordFailure(0, 1_200);
          return yield* breaker.checkAllowed(1_300);
        }),
      );

      expect(res.allowed).toBe(true);
      expect(res.consecutiveFailures).toBe(1);
    });

    it("enforces maxRunsPerHour sliding window cap", async () => {
      const HOUR = 60 * 60 * 1000;
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const breaker = yield* makeAutomationCircuitBreaker({
            maxConsecutiveFailures: 5,
            maxRunsPerHour: 2,
          });
          yield* breaker.recordSuccess(0, 1_000);
          yield* breaker.recordSuccess(0, 2_000);
          const blocked = yield* breaker.checkAllowed(3_000);
          yield* breaker.reset();
          yield* breaker.recordSuccess(0, 1_000);
          yield* breaker.recordSuccess(0, 2_000);
          const afterWindow = yield* breaker.checkAllowed(1_000 + HOUR + 1);
          return { blocked, afterWindow };
        }),
      );

      expect(res.blocked.allowed).toBe(false);
      expect(res.blocked.tripReason).toBe("hourly-rate-cap");
      expect(res.afterWindow.allowed).toBe(true);
      expect(res.afterWindow.runsLastHour).toBe(1);
    });

    it("enforces maxDailyCostUsd cap", async () => {
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const breaker = yield* makeAutomationCircuitBreaker({
            maxConsecutiveFailures: 5,
            maxDailyCostUsd: 1.0,
          });
          yield* breaker.recordSuccess(0.4, 1_000);
          const mid = yield* breaker.checkAllowed(2_000);
          const over = yield* breaker.recordSuccess(0.6, 3_000);
          const blocked = yield* breaker.checkAllowed(4_000);
          return { mid, over, blocked };
        }),
      );

      expect(res.mid.allowed).toBe(true);
      expect(res.mid.dailyCostUsd).toBeCloseTo(0.4);
      expect(res.over.state).toBe("open");
      expect(res.over.tripReason).toBe("daily-cost-cap");
      expect(res.blocked.allowed).toBe(false);
      expect(res.blocked.tripReason).toBe("daily-cost-cap");
    });
  });
});
