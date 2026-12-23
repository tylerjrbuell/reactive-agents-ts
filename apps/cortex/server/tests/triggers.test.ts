// Run: bun run repo test apps/cortex/server/tests/triggers.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, TestClock, TestContext } from "effect";
import { applySchema } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import {
  EVENT_CATALOG,
  createTrigger,
  deleteTrigger,
  evaluateMatchers,
  evaluateTriggerWithStimulusPipeline,
  getTrigger,
  listTriggerFirings,
  listTriggers,
  recordTriggerFiring,
  renderTriggerPromptTemplate,
  simulateTrigger,
  toggleTrigger,
  updateTrigger,
  type TriggerMatcherGroup,
} from "../services/triggers.js";
import { triggersRouter } from "../api/triggers.js";
import { installResourceEventEmitter } from "../services/resource-events.js";
import { listAutonomics, type AutonomicsGateway } from "../services/autonomics.js";

function stubGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: `run-${agentId}-1`, agentId }),
  };
}

function seedAutonomic(db: Database, id: string, name: string, schedule: string | null = null, trigger?: Record<string, unknown>): void {
  const config: Record<string, unknown> = {
    provider: "anthropic",
    model: "claude-sonnet-4-20250514",
    prompt: "Run check",
    autonomic: {
      manifest: {
        schemaVersion: "1",
        id,
        name,
        autonomy: { defaultAction: "deny" },
      },
      ...(trigger ? { trigger } : {}),
    },
  };
  createGatewayAgent(db, id, name, JSON.stringify(config), schedule, "gateway");
}

describe("triggers service (shared multi-trigger backend)", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    applySchema(db);
    seedAutonomic(db, "pr-bot", "PR Bot");
  });

  afterEach(() => {
    installResourceEventEmitter(null);
    db.close();
  });

  describe("multi-trigger CRUD & legacy backfill", () => {
    it("supports multiple triggers per autonomic with full kind configs", async () => {
      const sched = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Morning Sweep",
          kind: "schedule",
          config: { cron: "0 9 * * 1-5", timezone: "America/New_York", quietHoursStart: "22:00", quietHoursEnd: "07:00" },
          promptTemplate: "Review open PRs at {{now}} for {{trigger.name}}",
        }),
      );
      expect(sched.ok).toBe(true);
      if (!sched.ok) return;

      const evt = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "PR Opened",
          kind: "event",
          config: { eventName: "github.pr.opened" },
          matchers: {
            logic: "and",
            conditions: [
              { field: "pull_request.draft", op: "eq", value: false },
              { field: "pull_request.base.ref", op: "in", value: ["main", "dev"] },
            ],
          },
          flowControl: { cooldownSeconds: 60, dedupeKeyTemplate: "pr-{{event.payload.pull_request.number}}", rateLimitPerHour: 20 },
          promptTemplate: "Triage PR #{{event.payload.pull_request.number}}: {{event.payload.pull_request.title}}",
        }),
      );
      expect(evt.ok).toBe(true);
      if (!evt.ok) return;

      const wh = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Deploy Hook",
          kind: "webhook",
          config: { webhookSecretHint: "gh-secret" },
        }),
      );
      expect(wh.ok).toBe(true);
      if (!wh.ok) return;
      expect(wh.trigger.config.webhookPath).toContain(wh.trigger.id);

      const list = await Effect.runPromise(listTriggers(db, { autonomicId: "pr-bot" }));
      expect(list.length).toBe(3);
      expect(list.map((t) => t.kind).sort()).toEqual(["event", "schedule", "webhook"]);
    });

    it("rejects invalid cron expressions and missing event names", async () => {
      const badCron = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Bad Cron",
          kind: "schedule",
          config: { cron: "not-a-cron" },
        }),
      );
      expect(badCron.ok).toBe(false);

      const badEvent = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Missing Event",
          kind: "event",
          config: {},
        }),
      );
      expect(badEvent.ok).toBe(false);
    });

    it("updates, toggles, and deletes triggers cleanly", async () => {
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "CI Failure Watcher",
          kind: "event",
          config: { eventName: "github.ci.failed" },
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const updated = await Effect.runPromise(
        updateTrigger(db, created.trigger.id, {
          name: "CI Failure Triage",
          flowControl: { cooldownSeconds: 120 },
        }),
      );
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;
      expect(updated.trigger.name).toBe("CI Failure Triage");
      expect(updated.trigger.flowControl.cooldownSeconds).toBe(120);

      const paused = await Effect.runPromise(toggleTrigger(db, created.trigger.id, false));
      expect(paused.ok).toBe(true);
      if (!paused.ok) return;
      expect(paused.trigger.enabled).toBe(false);

      const removed = await Effect.runPromise(deleteTrigger(db, created.trigger.id));
      expect(removed.ok).toBe(true);
      const after = await Effect.runPromise(listTriggers(db, { autonomicId: "pr-bot" }));
      expect(after.length).toBe(0);
    });

    it("backfills legacy scheduled bot (like crypto-bot) as schedule trigger, never manual", async () => {
      // Simulate legacy crypto-bot row with schedule set in cortex_agents but missing trigger metadata
      seedAutonomic(db, "crypto-bot", "Crypto Bot", "*/15 * * * *");

      const autonomics = await listAutonomics(db, stubGateway(), { db, env: {} });
      const crypto = autonomics.autonomics.find((a) => a.id === "crypto-bot");
      expect(crypto).toBeDefined();
      expect(crypto?.trigger?.mode).toBe("schedule");
      expect(crypto?.trigger?.schedule).toBe("*/15 * * * *");

      const triggers = await Effect.runPromise(listTriggers(db, { autonomicId: "crypto-bot" }));
      expect(triggers.length).toBe(1);
      expect(triggers[0]!.kind).toBe("schedule");
      expect(triggers[0]!.config.cron).toBe("*/15 * * * *");
    });
  });

  describe("matcher evaluation (AND/OR + all 8 operators)", () => {
    const payload = {
      severity: "critical",
      score: 92,
      repo: "tylerjrbuell/reactive-agents-ts",
      labels: ["bug", "p0"],
      author: { login: "tyler", bot: false },
    };

    it("evaluates eq, neq, contains, matches, gt, lt, in, exists under AND", () => {
      const group: TriggerMatcherGroup = {
        logic: "and",
        conditions: [
          { field: "severity", op: "eq", value: "critical" },
          { field: "author.bot", op: "neq", value: true },
          { field: "repo", op: "contains", value: "reactive-agents" },
          { field: "repo", op: "matches", value: "^tylerjrbuell/.*-ts$" },
          { field: "score", op: "gt", value: 80 },
          { field: "score", op: "lt", value: 100 },
          { field: "severity", op: "in", value: ["high", "critical"] },
          { field: "author.login", op: "exists" },
        ],
      };
      const res = evaluateMatchers(group, payload);
      expect(res.matched).toBe(true);
      expect(res.failedConditions).toEqual([]);
    });

    it("reports exact failing condition on AND mismatch", () => {
      const group: TriggerMatcherGroup = {
        logic: "and",
        conditions: [
          { field: "severity", op: "eq", value: "critical" },
          { field: "score", op: "gt", value: 95 },
        ],
      };
      const res = evaluateMatchers(group, payload);
      expect(res.matched).toBe(false);
      expect(res.failedConditions.length).toBe(1);
      expect(res.failedConditions[0]).toContain("score");
    });

    it("succeeds under OR when at least one condition matches", () => {
      const group: TriggerMatcherGroup = {
        logic: "or",
        conditions: [
          { field: "severity", op: "eq", value: "low" },
          { field: "labels", op: "contains", value: "p0" },
        ],
      };
      const res = evaluateMatchers(group, payload);
      expect(res.matched).toBe(true);
    });
  });

  describe("prompt template interpolation", () => {
    it("renders event, payload dot-paths, trigger metadata, and now", () => {
      const rendered = renderTriggerPromptTemplate(
        "Event {{event.name}} on {{trigger.name}} for PR #{{event.payload.pr.number}} at {{now}}",
        {
          eventName: "github.pr.opened",
          payload: { pr: { number: 464, title: "Triggers" } },
          trigger: { id: "trig-1", name: "PR Triage", kind: "event", autonomicId: "pr-bot" },
          nowIso: "2026-12-20T18:00:00.000Z",
        },
      );
      expect(rendered.rendered).toBe("Event github.pr.opened on PR Triage for PR #464 at 2026-12-20T18:00:00.000Z");
      expect(rendered.unresolved).toEqual([]);
    });

    it("tracks unresolved placeholders without throwing", () => {
      const rendered = renderTriggerPromptTemplate("Missing {{event.payload.nope}} here", {
        eventName: "run.failed",
        payload: {},
        trigger: { id: "trig-1", name: "Watcher", kind: "event", autonomicId: "pr-bot" },
      });
      expect(rendered.unresolved).toEqual(["event.payload.nope"]);
    });
  });

  describe("0-token Test-Fire (simulateTrigger) & flow control suppression", () => {
    it("matches wildcard event + matchers and returns rendered prompt with 0 tokens", async () => {
      const sim = await Effect.runPromise(
        simulateTrigger(db, {
          draft: {
            autonomicId: "pr-bot",
            name: "GitHub PR Watcher",
            kind: "event",
            enabled: true,
            config: { eventName: "github.pr.*" },
            matchers: {
              logic: "and",
              conditions: [{ field: "action", op: "eq", value: "opened" }],
            },
            flowControl: {},
            promptTemplate: "Inspect {{event.name}} #{{event.payload.number}}",
          },
          sampleEvent: {
            name: "github.pr.opened",
            payload: { action: "opened", number: 42 },
          },
        }),
      );

      expect(sim.ok).toBe(true);
      if (!sim.ok) return;
      expect(sim.result.matched).toBe(true);
      expect(sim.result.outcome).toBe("matched");
      expect(sim.result.tokensUsed).toBe(0);
      expect(sim.result.readOnly).toBe(true);
      expect(sim.result.renderedPrompt).toBe("Inspect github.pr.opened #42");
    });

    it("suppresses when cooldown or dedupe key is active from firing log", async () => {
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Deduped Watcher",
          kind: "event",
          config: { eventName: "github.ci.failed" },
          flowControl: { cooldownSeconds: 300, dedupeKeyTemplate: "ci-{{event.payload.sha}}" },
          promptTemplate: "Fix CI for {{event.payload.sha}}",
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      // Record a recent firing with the same dedupe key
      await Effect.runPromise(
        recordTriggerFiring(db, {
          triggerId: created.trigger.id,
          autonomicId: "pr-bot",
          outcome: "matched",
          reason: "Matched event github.ci.failed",
          eventName: "github.ci.failed",
          dedupeKey: "ci-abc123",
          renderedPrompt: "Fix CI for abc123",
          runId: "run-1",
        }),
      );

      const simCooldown = await Effect.runPromise(
        simulateTrigger(db, {
          triggerId: created.trigger.id,
          sampleEvent: { name: "github.ci.failed", payload: { sha: "def456" } },
        }),
      );
      expect(simCooldown.ok).toBe(true);
      if (!simCooldown.ok) return;
      expect(simCooldown.result.matched).toBe(false);
      expect(simCooldown.result.outcome).toBe("cooldown");
      expect(simCooldown.result.reason).toContain("Cooldown");

      const firings = await Effect.runPromise(listTriggerFirings(db, { autonomicId: "pr-bot" }));
      expect(firings.length).toBe(1);
      expect(firings[0]!.runId).toBe("run-1");
    });

    it("suppresses on exact dedupe key match when cooldown is 0", async () => {
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Dedupe Only",
          kind: "event",
          config: { eventName: "linear.issue.created" },
          flowControl: { dedupeKeyTemplate: "issue-{{event.payload.id}}" },
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      await Effect.runPromise(
        recordTriggerFiring(db, {
          triggerId: created.trigger.id,
          autonomicId: "pr-bot",
          outcome: "matched",
          reason: "Matched",
          eventName: "linear.issue.created",
          dedupeKey: "issue-LIN-99",
        }),
      );

      const sim = await Effect.runPromise(
        simulateTrigger(db, {
          triggerId: created.trigger.id,
          sampleEvent: { name: "linear.issue.created", payload: { id: "LIN-99" } },
        }),
      );
      expect(sim.ok).toBe(true);
      if (!sim.ok) return;
      expect(sim.result.matched).toBe(false);
      expect(sim.result.outcome).toBe("deduped");
    });
  });

  describe("REST API /api/triggers + cortex.resource.changed emission", () => {
    it("emits cortex.resource.changed (resource: autonomics) on create, toggle, update, delete", async () => {
      const events: Array<{ resource: string; action?: string | undefined; id?: string | undefined }> = [];
      installResourceEventEmitter((resource, action, id) => {
        events.push({ resource, action, id });
      });

      const app = triggersRouter(db, { db, env: {} });

      // Create
      const createRes = await app.handle(
        new Request("http://localhost/api/triggers", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            autonomicId: "pr-bot",
            name: "Run Failed Alert",
            kind: "event",
            config: { eventName: "run.failed" },
          }),
        }),
      );
      expect(createRes.status).toBe(201);
      const createdBody = (await createRes.json()) as { trigger: { id: string } };
      const triggerId = createdBody.trigger.id;

      // Toggle
      const toggleRes = await app.handle(
        new Request(`http://localhost/api/triggers/${triggerId}/toggle`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        }),
      );
      expect(toggleRes.status).toBe(200);

      // Simulate (read-only, should NOT emit resource changed)
      const simRes = await app.handle(
        new Request("http://localhost/api/triggers/simulate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            triggerId,
            sampleEvent: { name: "run.failed", payload: { runId: "r-1" } },
          }),
        }),
      );
      expect(simRes.status).toBe(200);
      const simBody = (await simRes.json()) as { matched: boolean; outcome: string };
      expect(simBody.matched).toBe(false);
      expect(simBody.outcome).toBe("disabled");

      // Delete
      const delRes = await app.handle(
        new Request(`http://localhost/api/triggers/${triggerId}`, { method: "DELETE" }),
      );
      expect(delRes.status).toBe(200);

      expect(events.map((e) => `${e.resource}:${e.action}`)).toEqual([
        "autonomics:trigger-create",
        "autonomics:trigger-toggle",
        "autonomics:trigger-delete",
      ]);

      // Catalog
      expect(EVENT_CATALOG.some((e) => e.name === "github.pr.opened")).toBe(true);
      expect(EVENT_CATALOG.some((e) => e.name === "cortex.resource.changed")).toBe(true);
    });

    it("interpolates shorthand {{event.*}} payload paths alongside {{event.payload.*}}", () => {
      const { rendered, unresolved } = renderTriggerPromptTemplate(
        "Review PR #{{event.pull_request.number}} ({{event.action}}) on {{event.name}} [{{event.payload.pull_request.draft}}]",
        {
          eventName: "github.pr.opened",
          payload: { action: "opened", pull_request: { number: 464, draft: false } },
          trigger: { id: "t-1", name: "PR Watcher", kind: "event", autonomicId: "qa-bot" },
        },
      );
      expect(rendered).toBe("Review PR #464 (opened) on github.pr.opened [false]");
      expect(unresolved).toEqual([]);
    });
  });

  describe("StimulusPipeline integration (unified Bot Runtime Layer)", () => {
    it("evaluates a trigger through StimulusPipeline and returns rendered prompt + fact", async () => {
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Deploy Watcher",
          kind: "event",
          config: { eventName: "deploy.succeeded" },
          flowControl: { dedupeKeyTemplate: "deploy-{{event.payload.id}}" },
          promptTemplate: "Verify deploy {{event.payload.id}} for {{trigger.name}}",
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const res = await Effect.runPromise(
        evaluateTriggerWithStimulusPipeline({
          trigger: created.trigger,
          eventName: "deploy.succeeded",
          payload: { id: "dep-42" },
          timestamp: Date.UTC(2026, 11, 21, 12, 0, 0),
        }),
      );

      expect(res.fired).toBe(true);
      expect(res.outcome).toBe("fired");
      expect(res.triggerOutcome).toBe("matched");
      expect(res.dedupeKey).toBe("deploy-dep-42");
      expect(res.renderedPrompt).toBe("Verify deploy dep-42 for Deploy Watcher");
      expect(res.evaluation.ruleId).toBe(created.trigger.id);
      expect(res.evaluation.outcome).toBe("fired");
    });

    it("defers evaluation during configured quiet hours via StimulusPipeline", async () => {
      const created = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Nightly Quiet",
          kind: "schedule",
          config: { cron: "0 * * * *", quietHoursStart: "00:00", quietHoursEnd: "23:59", timezone: "UTC" },
          promptTemplate: "Run check",
        }),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const evalAtMs = Date.UTC(2026, 11, 21, 23, 30, 0);
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(evalAtMs);
          return yield* evaluateTriggerWithStimulusPipeline({
            trigger: created.trigger,
            eventName: "schedule.tick",
            payload: {},
            timestamp: evalAtMs,
          });
        }).pipe(Effect.provide(TestContext.TestContext)),
      );

      expect(res.fired).toBe(false);
      expect(res.deferred).toBe(true);
      expect(res.outcome).toBe("quiet_hours_deferred");
      expect(res.triggerOutcome).toBe("quiet_hours");
    });

    it("handles UTC midnight and 23:59 quiet-hours boundaries deterministically with TestClock", async () => {
      const sameDayTrigger = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Same-Day Quiet",
          kind: "schedule",
          config: { cron: "0 * * * *", quietHoursStart: "00:00", quietHoursEnd: "23:59", timezone: "UTC" },
          promptTemplate: "Run check",
        }),
      );
      expect(sameDayTrigger.ok).toBe(true);
      if (!sameDayTrigger.ok) return;

      const evalWithClock = (trigger: typeof sameDayTrigger.trigger, timestampMs: number) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* TestClock.setTime(timestampMs);
            return yield* evaluateTriggerWithStimulusPipeline({
              trigger,
              eventName: "schedule.tick",
              payload: {},
              timestamp: timestampMs,
            });
          }).pipe(Effect.provide(TestContext.TestContext)),
        );

      // 23:59:17Z is outside [00:00, 23:59) because end is exclusive.
      const at2359 = await evalWithClock(sameDayTrigger.trigger, Date.UTC(2026, 11, 21, 23, 59, 17));
      expect(at2359.fired).toBe(true);
      expect(at2359.deferred).toBe(false);
      expect(at2359.outcome).toBe("fired");
      expect(at2359.triggerOutcome).toBe("matched");

      const overnightTrigger = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: "pr-bot",
          name: "Overnight Quiet",
          kind: "schedule",
          config: { cron: "0 * * * *", quietHoursStart: "23:00", quietHoursEnd: "01:00", timezone: "UTC" },
          promptTemplate: "Run check",
        }),
      );
      expect(overnightTrigger.ok).toBe(true);
      if (!overnightTrigger.ok) return;

      // Both sides of UTC midnight fall inside [23:00, 01:00).
      const beforeMidnight = await evalWithClock(overnightTrigger.trigger, Date.UTC(2026, 11, 21, 23, 59, 17));
      expect(beforeMidnight.fired).toBe(false);
      expect(beforeMidnight.deferred).toBe(true);
      expect(beforeMidnight.outcome).toBe("quiet_hours_deferred");
      expect(beforeMidnight.triggerOutcome).toBe("quiet_hours");

      const afterMidnight = await evalWithClock(overnightTrigger.trigger, Date.UTC(2026, 11, 22, 0, 30, 0));
      expect(afterMidnight.fired).toBe(false);
      expect(afterMidnight.deferred).toBe(true);
      expect(afterMidnight.outcome).toBe("quiet_hours_deferred");
      expect(afterMidnight.triggerOutcome).toBe("quiet_hours");

      // 01:00:00Z is the exclusive end of [23:00, 01:00).
      const atEnd = await evalWithClock(overnightTrigger.trigger, Date.UTC(2026, 11, 22, 1, 0, 0));
      expect(atEnd.fired).toBe(true);
      expect(atEnd.deferred).toBe(false);
      expect(atEnd.outcome).toBe("fired");
      expect(atEnd.triggerOutcome).toBe("matched");
    });

    it("simulateTrigger enforces zero-token shell precheckCommand and timeout", async () => {
      const suppressed = await Effect.runPromise(
        simulateTrigger(db, {
          draft: {
            autonomicId: "pr-bot",
            name: "Precheck Fail",
            kind: "manual",
            flowControl: { precheckEnabled: true, precheckCommand: "exit 1", precheckTimeoutMs: 2_000 },
            promptTemplate: "Run task",
          },
        }),
      );
      expect(suppressed.ok).toBe(true);
      if (suppressed.ok) {
        expect(suppressed.result.matched).toBe(false);
        expect(suppressed.result.outcome).toBe("suppressed");
        expect(suppressed.result.reason).toContain("Precheck command suppressed");
        expect(suppressed.result.tokensUsed).toBe(0);
      }

      const timedOut = await Effect.runPromise(
        simulateTrigger(db, {
          draft: {
            autonomicId: "pr-bot",
            name: "Precheck Timeout",
            kind: "manual",
            flowControl: { precheckEnabled: true, precheckCommand: "sleep 2", precheckTimeoutMs: 50 },
            promptTemplate: "Run task",
          },
        }),
      );
      expect(timedOut.ok).toBe(true);
      if (timedOut.ok) {
        expect(timedOut.result.matched).toBe(false);
        expect(timedOut.result.outcome).toBe("suppressed");
        expect(timedOut.result.reason).toContain("precheck-timeout");
      }

      const passed = await Effect.runPromise(
        simulateTrigger(db, {
          draft: {
            autonomicId: "pr-bot",
            name: "Precheck Pass",
            kind: "manual",
            flowControl: { precheckEnabled: true, precheckCommand: "printf ok", precheckTimeoutMs: 2_000 },
            promptTemplate: "Run task",
          },
        }),
      );
      expect(passed.ok).toBe(true);
      if (passed.ok) {
        expect(passed.result.matched).toBe(true);
        expect(passed.result.outcome).toBe("matched");
        expect(passed.result.tokensUsed).toBe(0);
      }
    });

    it("computes per-trigger cumulative/24h token & spend rollups and joins run telemetry in listTriggerFirings", async () => {
      const created = await Effect.runPromise(
        createTrigger(db, {
          id: "spend-trig",
          autonomicId: "pr-bot",
          name: "Spend Tracker",
          kind: "manual",
          promptTemplate: "Run",
        }),
      );
      expect(created.ok).toBe(true);

      const now = Date.now();
      const twoDaysAgo = now - 2 * 86_400_000;
      db.prepare(
        `INSERT INTO cortex_runs (run_id, agent_id, status, started_at, completed_at, tokens_used, cost_usd, error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("run-old", "pr-bot", "failed", twoDaysAgo, twoDaysAgo + 2500, 800, 0.008, "timeout");
      db.prepare(
        `INSERT INTO cortex_runs (run_id, agent_id, status, started_at, completed_at, tokens_used, cost_usd, error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("run-new", "pr-bot", "completed", now - 5_000, now - 3_500, 1200, 0.012, null);

      await Effect.runPromise(
        recordTriggerFiring(db, {
          triggerId: "spend-trig",
          autonomicId: "pr-bot",
          outcome: "matched",
          reason: "old run",
          runId: "run-old",
          createdAt: twoDaysAgo,
        }),
      );
      await Effect.runPromise(
        recordTriggerFiring(db, {
          triggerId: "spend-trig",
          autonomicId: "pr-bot",
          outcome: "matched",
          reason: "new run",
          runId: "run-new",
          createdAt: now - 5_000,
        }),
      );

      const loaded = await Effect.runPromise(getTrigger(db, "spend-trig"));
      expect(loaded?.totalTokensUsed).toBe(2000);
      expect(loaded?.totalCostUsd).toBeCloseTo(0.02, 6);
      expect(loaded?.spend24hUsd).toBeCloseTo(0.012, 6);
      expect(loaded?.lastCostUsd).toBeCloseTo(0.012, 6);

      const firings = await Effect.runPromise(listTriggerFirings(db, { triggerId: "spend-trig" }));
      expect(firings).toHaveLength(2);
      expect(firings[0]!.runId).toBe("run-new");
      expect(firings[0]!.runStatus).toBe("completed");
      expect(firings[0]!.durationMs).toBe(1500);
      expect(firings[0]!.tokensUsed).toBe(1200);
      expect(firings[0]!.costUsd).toBeCloseTo(0.012, 6);

      expect(firings[1]!.runId).toBe("run-old");
      expect(firings[1]!.runStatus).toBe("failed");
      expect(firings[1]!.durationMs).toBe(2500);
      expect(firings[1]!.errorMessage).toBe("timeout");
    });
  });
});
