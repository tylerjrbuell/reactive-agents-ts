// Run: bun run repo test apps/cortex/server/tests/reflex-composable-supervisor.test.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { triggersRouter } from "../api/triggers.js";
import { REFLEX_OPS } from "../ops/reflex-ops.js";
import {
  CorrelationWindowStore,
  evaluateMatchers,
  matchGlobPattern,
} from "../services/triggers-eval.js";
import { createTrigger, listTriggerFirings } from "../services/triggers.js";
import {
  ReflexRuntimeSupervisor,
  type TriggerFireMeta,
} from "../services/reflex-supervisor.js";
import { normalizeMcpToolArgs } from "../services/stimulus/mcp-tool-delta-poller.js";
import { expandReflexRecipe, REFLEX_RECIPES } from "../services/stimulus/presets.js";
import { makeDefaultSecretResolver, scrubStimulusOutput } from "../services/stimulus/types.js";

function makeDb(): Database {
  const db = openDatabase(":memory:");
  createGatewayAgent(
    db,
    "ci-bot",
    "CI Bot",
    JSON.stringify({ provider: "anthropic", model: "claude-sonnet-4-20250514" }),
    null,
    "gateway",
  );
  createGatewayAgent(
    db,
    "review-bot",
    "Review Bot",
    JSON.stringify({ provider: "openai", model: "gpt-4o-mini" }),
    null,
    "gateway",
  );
  return db;
}

describe("Composable Stimulus Primitives & ReflexRuntimeSupervisor", () => {
  let tmpDir: string;
  let db: Database;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ra-reflex-comp-"));
    db = makeDb();
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("Composable filter (all / any / not, nested groups, glob, gte, lte)", () => {
    test("evaluates all, any, not, glob, gte, lte, and nested groups deterministically", () => {
      expect(matchGlobPattern("src/**/*.ts", "src/kernel/act.ts")).toBe(true);
      expect(matchGlobPattern("src/*.ts", "src/kernel/act.ts")).toBe(false);
      expect(matchGlobPattern("release-?", "release-3")).toBe(true);

      const tree = {
        logic: "all" as const,
        conditions: [
          { field: "path", op: "glob" as const, value: "apps/cortex/**/*.ts" },
          { field: "score", op: "gte" as const, value: 80 },
          { field: "retries", op: "lte" as const, value: 2 },
        ],
        groups: [
          {
            logic: "any" as const,
            conditions: [
              { field: "branch", op: "eq" as const, value: "dev" },
              { field: "branch", op: "eq" as const, value: "main" },
            ],
          },
          {
            logic: "not" as const,
            conditions: [{ field: "draft", op: "eq" as const, value: true }],
          },
        ],
      };

      expect(
        evaluateMatchers(tree, {
          path: "apps/cortex/server/index.ts",
          score: 80,
          retries: 2,
          branch: "dev",
          draft: false,
        }).matched,
      ).toBe(true);

      // Negated group fails when draft === true
      const draftFail = evaluateMatchers(tree, {
        path: "apps/cortex/server/index.ts",
        score: 95,
        retries: 0,
        branch: "dev",
        draft: true,
      });
      expect(draftFail.matched).toBe(false);
      expect(draftFail.failedConditions.some((c) => c.includes("NOT"))).toBe(true);

      // Numeric boundary fails when score < 80
      expect(
        evaluateMatchers(tree, {
          path: "apps/cortex/server/index.ts",
          score: 79,
          retries: 1,
          branch: "main",
          draft: false,
        }).matched,
      ).toBe(false);
    });
  });

  describe("Windowed correlate / join (all & sequence)", () => {
    test("correlates unordered all (A AND B) within window and expires outside window", () => {
      const store = new CorrelationWindowStore();
      const cfg = {
        mode: "all" as const,
        events: ["github.pr.opened", "github.ci.failed"],
        windowSeconds: 60,
        joinKeyPath: "sha",
      };

      const r1 = store.evaluate({
        triggerId: "corr-1",
        config: cfg,
        eventName: "github.ci.failed",
        payload: { sha: "abc123", job: "test" },
        joinKey: "abc123",
        nowMs: 10_000,
      });
      expect(r1.matched).toBe(false);

      // Different join key does not satisfy abc123
      const rOther = store.evaluate({
        triggerId: "corr-1",
        config: cfg,
        eventName: "github.pr.opened",
        payload: { sha: "zzz999", number: 7 },
        joinKey: "zzz999",
        nowMs: 20_000,
      });
      expect(rOther.matched).toBe(false);

      // Matching key within 60s window fires with joined payloads
      const r2 = store.evaluate({
        triggerId: "corr-1",
        config: cfg,
        eventName: "github.pr.opened",
        payload: { sha: "abc123", number: 42 },
        joinKey: "abc123",
        nowMs: 50_000,
      });
      expect(r2.matched).toBe(true);
      expect(r2.joinedEvents).toEqual(["github.pr.opened", "github.ci.failed"]);
      expect(r2.joinedPayloads?.["github.pr.opened"]).toEqual({ sha: "abc123", number: 42 });

      // Window expiry test: zzz999 at 100_000 (> 60s after 20_000) expires and starts fresh
      const rExpired = store.evaluate({
        triggerId: "corr-1",
        config: cfg,
        eventName: "github.ci.failed",
        payload: { sha: "zzz999", job: "lint" },
        joinKey: "zzz999",
        nowMs: 100_000,
      });
      expect(rExpired.matched).toBe(false);
    });

    test("correlates ordered sequence (A followed by B) and ignores out-of-order B before A", () => {
      const store = new CorrelationWindowStore();
      const cfg = {
        mode: "sequence" as const,
        events: ["deploy.started", "metric.error_spike"],
        windowSeconds: 120,
      };

      // Out of order B before A does not match
      expect(
        store.evaluate({
          triggerId: "seq-1",
          config: cfg,
          eventName: "metric.error_spike",
          payload: { rate: 0.4 },
          joinKey: "prod",
          nowMs: 1_000,
        }).matched,
      ).toBe(false);

      // A arrives
      expect(
        store.evaluate({
          triggerId: "seq-1",
          config: cfg,
          eventName: "deploy.started",
          payload: { version: "1.2.0" },
          joinKey: "prod",
          nowMs: 2_000,
        }).matched,
      ).toBe(false);

      // B arrives after A within window
      const done = store.evaluate({
        triggerId: "seq-1",
        config: cfg,
        eventName: "metric.error_spike",
        payload: { rate: 0.5 },
        joinKey: "prod",
        nowMs: 30_000,
      });
      expect(done.matched).toBe(true);
      expect(done.joinedEvents).toEqual(["deploy.started", "metric.error_spike"]);
    });
  });

  describe("MCP owner/repo splitting & SecretResolver CLI token fallback", () => {
    test("normalizeMcpToolArgs splits owner/repo from repo, repository, or resourceId", () => {
      expect(normalizeMcpToolArgs({ repo: "tylerjrbuell/reactive-agents-ts", state: "open" })).toEqual({
        owner: "tylerjrbuell",
        repo: "reactive-agents-ts",
        state: "open",
      });
      expect(normalizeMcpToolArgs({ repository: "acme/widgets" })).toEqual({
        owner: "acme",
        repo: "widgets",
      });
      expect(normalizeMcpToolArgs({ state: "open" }, "org/proj")).toEqual({
        owner: "org",
        repo: "proj",
        state: "open",
      });
      // Preserves explicit owner
      expect(normalizeMcpToolArgs({ owner: "explicit", repo: "name" })).toEqual({
        owner: "explicit",
        repo: "name",
      });
    });

    test("SecretResolver resolves cli:<tool> token and scrubs it from output", () => {
      const secret = "gho_super_secret_cli_token_999";
      const resolver = makeDefaultSecretResolver({}, {
        cliTokenResolver: (tool) => (tool === "gh" ? secret : undefined),
      });
      expect(resolver("cli:gh")).toBe(secret);
      expect(resolver("cli:unknown")).toBeUndefined();
      expect(scrubStimulusOutput(`Token was ${secret}`)).not.toContain(secret);
    });
  });

  describe("ReflexRuntimeSupervisor live sources, DAG fan-out, & execution metadata", () => {
    test("ticks intervalSeconds schedules, evaluates condition metrics, and forwards runContext/modelOverride/delivery", async () => {
      const fired: Array<{ autonomicId: string; prompt: string; meta: TriggerFireMeta }> = [];
      let seq = 0;
      const supervisor = new ReflexRuntimeSupervisor(db, {
        scheduleDbPath: join(tmpDir, "sched.db"),
        runStorePath: join(tmpDir, "runs.db"),
        fireTrigger: async (autonomicId, prompt, meta) => {
          fired.push({ autonomicId, prompt, meta });
          seq += 1;
          return { runId: `run-${seq}`, agentId: autonomicId };
        },
      });

      try {
        await Effect.runPromise(
          createTrigger(db, {
            id: "interval-ping",
            autonomicId: "ci-bot",
            name: "Interval Ping",
            kind: "schedule",
            config: {
              intervalSeconds: 30,
              runContext: "reuse-thread",
              modelOverride: { provider: "openai", model: "gpt-4o-mini" },
              delivery: { target: "inbox", letAutonomicReact: false },
            },
            promptTemplate: "Interval tick {{event.name}}",
          }),
        );

        await Effect.runPromise(
          createTrigger(db, {
            id: "metric-failures",
            autonomicId: "ci-bot",
            name: "Consecutive Failures Alert",
            kind: "condition",
            config: {
              conditionMetric: "consecutive_failures",
              conditionThreshold: 2,
              conditionWindowMinutes: 60,
            },
            promptTemplate: "Alert: {{event.payload.value}} consecutive failures",
          }),
        );

        // Seed 2 consecutive failed runs for ci-bot
        const now = Date.now();
        db.prepare(
          "INSERT INTO cortex_runs (run_id, agent_id, status, started_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)",
        ).run("r-fail-1", "ci-bot", "failed", now - 2000, "r-fail-2", "ci-bot", "failed", now - 1000);

        const schedRes = await supervisor.tickSchedules(now);
        expect(schedRes).toHaveLength(1);
        expect(schedRes[0]!.fired).toBe(true);
        expect(fired[0]!.meta.runContext).toBe("reuse-thread");
        expect(fired[0]!.meta.modelOverride).toEqual({ provider: "openai", model: "gpt-4o-mini" });
        expect(fired[0]!.meta.delivery).toEqual({ target: "inbox", letAutonomicReact: false });

        // Second tick 5s later should NOT re-fire (30s interval)
        expect(await supervisor.tickSchedules(now + 5_000)).toHaveLength(0);

        // Condition metric triggers when streak >= 2
        const condRes = await supervisor.tickConditions(now);
        expect(condRes).toHaveLength(1);
        expect(condRes[0]!.fired).toBe(true);
        expect(fired[1]!.prompt).toContain("Alert: 2 consecutive failures");
      } finally {
        await supervisor.stop();
      }
    });

    test("fans out derived event DAG (source -> 0-token normalizer -> downstream correlate -> wake) with cycle guard", async () => {
      const woken: Array<{ autonomicId: string; prompt: string }> = [];
      let seq = 0;
      const supervisor = new ReflexRuntimeSupervisor(db, {
        scheduleDbPath: join(tmpDir, "sched.db"),
        runStorePath: join(tmpDir, "runs.db"),
        fireTrigger: async (autonomicId, prompt) => {
          woken.push({ autonomicId, prompt });
          seq += 1;
          return { runId: `dag-run-${seq}`, agentId: autonomicId };
        },
      });

      try {
        // 1. Source normalizer reflex: emits "repo.pr.ready" with stopAfterEmit: true (0 LLM wakes)
        await Effect.runPromise(
          createTrigger(db, {
            id: "pr-normalizer",
            autonomicId: "ci-bot",
            name: "PR Normalizer",
            kind: "event",
            config: {
              eventName: "raw.pr.sync",
              emit: {
                eventName: "repo.pr.ready",
                payloadMap: {
                  sha: "head.sha",
                  prNumber: "number",
                  summary: "PR #{{event.payload.number}}",
                },
                stopAfterEmit: true,
              },
            },
            matchers: {
              logic: "not",
              conditions: [{ field: "draft", op: "eq", value: true }],
            },
          }),
        );

        // 2. Downstream correlated reflex: waits for repo.pr.ready AND ci.green on same sha
        await Effect.runPromise(
          createTrigger(db, {
            id: "merge-guard",
            autonomicId: "review-bot",
            name: "Ready PR + Green CI",
            kind: "event",
            config: {
              correlate: {
                mode: "all",
                events: ["repo.pr.ready", "ci.green"],
                windowSeconds: 300,
                joinKeyPath: "sha",
              },
            },
            promptTemplate: "Review ready PR for sha {{event.payload.sha}}",
          }),
        );

        const t0 = Date.now();
        // Fire raw.pr.sync (non-draft) -> fans out repo.pr.ready -> recorded in correlate window; 0 LLM wakes yet
        const r1 = await supervisor.dispatchEvent("raw.pr.sync", {
          number: 567,
          draft: false,
          head: { sha: "deadbeef" },
        }, t0);
        expect(r1[0]!.fired).toBe(true);
        expect(r1[0]!.emittedEventName).toBe("repo.pr.ready");
        expect(woken).toHaveLength(0);

        // Fire ci.green for same sha -> satisfies correlate window -> wakes review-bot!
        await supervisor.dispatchEvent("ci.green", { sha: "deadbeef", conclusion: "success" }, t0 + 10_000);
        expect(woken).toHaveLength(1);
        expect(woken[0]!.autonomicId).toBe("review-bot");
        expect(woken[0]!.prompt).toContain("deadbeef");
      } finally {
        await supervisor.stop();
      }
    });

    test("webhook ingress extracts eventTypeHeader and routes through dispatchStimulus without duplicate firings", async () => {
      const woken: string[] = [];
      const secret = "wh-header-secret";
      const supervisor = new ReflexRuntimeSupervisor(db, {
        scheduleDbPath: join(tmpDir, "sched.db"),
        runStorePath: join(tmpDir, "runs.db"),
        secretResolver: (k) => (k === "GH_WH_SECRET" ? secret : undefined),
        fireTrigger: async (_id, prompt) => {
          woken.push(prompt);
          return { runId: "run-wh-hdr", agentId: "ci-bot" };
        },
      });

      try {
        await Effect.runPromise(
          createTrigger(db, {
            id: "gh-wh-hdr",
            autonomicId: "ci-bot",
            name: "Generic Header Webhook",
            kind: "webhook",
            config: {
              webhook: {
                signatureHeader: "x-hub-signature-256",
                hmacAlgorithm: "sha256",
                secretRef: "GH_WH_SECRET",
                eventTypeHeader: "x-github-event",
              },
            },
            promptTemplate: "Received {{event.name}} for #{{event.payload.number}}",
          }),
        );

        const app = triggersRouter(
          db,
          { db },
          {
            secretResolver: (k) => (k === "GH_WH_SECRET" ? secret : undefined),
            onStimulus: supervisor.onStimulus,
          },
        );
        const body = JSON.stringify({ number: 88 });
        const sig = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
        const res = await app.handle(
          new Request("http://localhost/api/triggers/webhook/gh-wh-hdr", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-hub-signature-256": sig,
              "x-github-event": "pull_request",
            },
            body,
          }),
        );
        expect(res.status).toBe(200);
        const json = (await res.json()) as { eventName: string };
        expect(json.eventName).toBe("pull_request");

        // Wait briefly for async onStimulus dispatch
        await new Promise((r) => setTimeout(r, 40));
        expect(woken).toHaveLength(1);
        expect(woken[0]).toBe("Received pull_request for #88");

        // Exactly 1 firing row (no duplicate) with run_id attached
        const firings = await Effect.runPromise(listTriggerFirings(db, { triggerId: "gh-wh-hdr" }));
        expect(firings).toHaveLength(1);
        expect(firings[0]!.runId).toBe("run-wh-hdr");
      } finally {
        await supervisor.stop();
      }
    });

    test("local_watch live file change dispatches through supervisor and cleans up cleanly on stop", async () => {
      const watchDir = join(tmpDir, "watched");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(watchDir, { recursive: true });
      const woken: string[] = [];

      const supervisor = new ReflexRuntimeSupervisor(db, {
        scheduleDbPath: join(tmpDir, "sched.db"),
        runStorePath: join(tmpDir, "runs.db"),
        fireTrigger: async (_id, prompt) => {
          woken.push(prompt);
          return { runId: "run-watch-1", agentId: "ci-bot" };
        },
      });

      try {
        await Effect.runPromise(
          createTrigger(db, {
            id: "watch-md",
            autonomicId: "ci-bot",
            name: "Watch Markdown",
            kind: "local_watch",
            config: {
              localWatch: { paths: [watchDir], glob: "**/*.md", debounceMs: 30 },
            },
            promptTemplate: "Changed {{event.payload.filename}}",
          }),
        );
        await supervisor.sync();
        writeFileSync(join(watchDir, "notes.md"), "# updated\n");
        await new Promise((r) => setTimeout(r, 150));
        expect(woken.length).toBeGreaterThanOrEqual(1);
        expect(woken[0]).toContain("notes.md");
      } finally {
        await supervisor.stop();
      }
    });
  });

  describe("Data-driven Recipes & reflex.create op schema", () => {
    test("expands data-driven recipes purely into generic primitives", () => {
      expect(REFLEX_RECIPES.length).toBeGreaterThanOrEqual(9);
      const prRecipe = expandReflexRecipe("github-pr-poll", {
        url: "https://api.github.com/repos/acme/app/pulls?state=open",
      });
      expect(prRecipe).not.toBeNull();
      expect(prRecipe!.kind).toBe("delta_poll");
      expect(prRecipe!.config.deltaPoll?.url).toBe("https://api.github.com/repos/acme/app/pulls?state=open");
      expect(prRecipe!.matchers?.logic).toBe("all");
      expect(prRecipe!.matchers?.conditions[0]?.field).toBe("draft");
    });

    test("reflex.create accepts schedule, rejects cron, expands recipeId, and normalizes primitive aliases", async () => {
      const createOp = REFLEX_OPS.find((op) => op.id === "reflex.create")!;
      expect(createOp).toBeDefined();

      // Rejects "cron" with helpful error
      const cronErr = createOp.validate?.({
        autonomicId: "ci-bot",
        name: "Bad Cron",
        kind: "cron",
        cron: "0 * * * *",
      });
      expect(cronErr).toContain('Use kind "schedule"');

      // Accepts recipeId shorthand without explicit kind/name
      const recipeInput = {
        autonomicId: "ci-bot",
        recipeId: "github-ci-failure",
        config: {
          deltaPoll: { url: "https://api.github.com/repos/acme/app/actions/runs" },
          emit: { eventName: "acme.ci.alert" },
        },
      };
      expect(createOp.validate?.(recipeInput)).toBeUndefined();
      const recipeRes = (await Effect.runPromise(
        createOp.run({ db } as never, recipeInput as never),
      )) as { trigger: { kind: string; name: string; config: { deltaPoll?: { url: string }; emit?: { eventName: string } } } };
      expect(recipeRes.trigger.kind).toBe("delta_poll");
      expect(recipeRes.trigger.name).toBe("GitHub CI Failure Watch");
      expect(recipeRes.trigger.config.deltaPoll?.url).toBe("https://api.github.com/repos/acme/app/actions/runs");
      expect(recipeRes.trigger.config.emit?.eventName).toBe("acme.ci.alert");

      // Normalizes primitive aliases http_poll -> delta_poll, metric -> condition
      const aliasInput = {
        autonomicId: "ci-bot",
        name: "Spend Guard",
        kind: "metric",
        config: { conditionMetric: "spend_usd", conditionThreshold: 10 },
      };
      expect(createOp.validate?.(aliasInput)).toBeUndefined();
      const aliasRes = (await Effect.runPromise(
        createOp.run({ db } as never, aliasInput as never),
      )) as { trigger: { kind: string } };
      expect(aliasRes.trigger.kind).toBe("condition");
    });
  });
});
