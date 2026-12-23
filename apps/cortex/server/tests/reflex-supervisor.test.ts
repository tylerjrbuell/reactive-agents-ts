import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../db/schema.js";
import { createGatewayAgent } from "../db/queries.js";
import { triggersRouter } from "../api/triggers.js";
import { createTrigger, listTriggerFirings } from "../services/triggers.js";
import { ReflexSupervisor } from "../services/reflex-supervisor.js";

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
  return db;
}

describe("ReflexSupervisor (live stimulus & schedule dispatcher)", () => {
  let tmpDir: string;
  let db: Database;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ra-reflex-sup-"));
    db = makeDb();
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("syncs schedule triggers with 12h graceMs, fires on tickSchedules, and records run_id", async () => {
    const fired: Array<{ autonomicId: string; prompt: string }> = [];
    let runSeq = 0;
    const supervisor = new ReflexSupervisor(db, {
      scheduleDbPath: join(tmpDir, "sched.db"),
      runStorePath: join(tmpDir, "runs.db"),
      defaultGraceMs: 12 * 60 * 60_000,
      fireTrigger: async (autonomicId, prompt) => {
        fired.push({ autonomicId, prompt });
        runSeq += 1;
        return { runId: `run-${runSeq}`, agentId: autonomicId };
      },
    });

    try {
      const created = await Effect.runPromise(
        createTrigger(db, {
          id: "hourly-audit",
          autonomicId: "ci-bot",
          name: "Hourly Audit",
          kind: "schedule",
          config: {
            cron: "0 * * * *",
            catchUp: { mode: "fire-once", graceMs: 12 * 60 * 60_000 },
          },
          promptTemplate: "Run hourly audit ({{event.name}})",
        }),
      );
      expect(created.ok).toBe(true);

      await supervisor.sync();
      const schedules = await Effect.runPromise(supervisor.scheduleRegistry.list());
      expect(schedules).toHaveLength(1);
      expect(schedules[0]!.graceMs).toBe(12 * 60 * 60_000);

      // Tick 30 minutes after the first hourly slot, so exactly one slot is due whatever the
      // wall-clock minute. A fixed offset from now can span two slots. The fire is past the
      // registry's 5 minute default grace, so it is on time only because the 12h graceMs applies.
      const dueAt = schedules[0]!.nextFireAt!;
      const results = await supervisor.tickSchedules(dueAt + 30 * 60_000);
      expect(results).toHaveLength(1);
      expect(results[0]!.fired).toBe(true);
      expect(results[0]!.runId).toBe("run-1");
      expect(fired).toHaveLength(1);
      expect(fired[0]!.autonomicId).toBe("ci-bot");
      expect(fired[0]!.prompt).toContain("Run hourly audit");

      const firings = await Effect.runPromise(listTriggerFirings(db, { triggerId: "hourly-audit" }));
      expect(firings).toHaveLength(1);
      expect(firings[0]!.runId).toBe("run-1");
      expect(firings[0]!.eventName).toBe("schedule.tick");
    } finally {
      await supervisor.stop();
    }
  });

  test("enforces zero-token shell precheckCommand before waking Autonomic", async () => {
    const fired: string[] = [];
    const supervisor = new ReflexSupervisor(db, {
      scheduleDbPath: join(tmpDir, "sched.db"),
      runStorePath: join(tmpDir, "runs.db"),
      fireTrigger: async (_id, prompt) => {
        fired.push(prompt);
        return { runId: "run-precheck", agentId: "ci-bot" };
      },
    });

    try {
      await Effect.runPromise(
        createTrigger(db, {
          id: "precheck-skip",
          autonomicId: "ci-bot",
          name: "Precheck Skip",
          kind: "event",
          config: { eventName: "github.ci.*" },
          flowControl: {
            precheckEnabled: true,
            precheckCommand: "exit 1",
            precheckTimeoutMs: 2_000,
          },
          promptTemplate: "Should not fire",
        }),
      );

      await Effect.runPromise(
        createTrigger(db, {
          id: "precheck-pass",
          autonomicId: "ci-bot",
          name: "Precheck Pass",
          kind: "event",
          config: { eventName: "github.ci.*" },
          flowControl: {
            precheckEnabled: true,
            precheckCommand: "printf ok",
            precheckTimeoutMs: 2_000,
          },
          promptTemplate: "Handle CI failure on {{event.payload.branch}}",
        }),
      );

      const results = await supervisor.dispatchEvent("github.ci.failed", { branch: "dev" });
      expect(results).toHaveLength(2);
      const skipped = results.find((r) => !r.fired);
      const passed = results.find((r) => r.fired);
      expect(skipped?.outcome).toBe("suppressed");
      expect(passed?.outcome).toBe("matched");
      expect(passed?.runId).toBe("run-precheck");
      expect(fired).toEqual(["Handle CI failure on dev"]);
    } finally {
      await supervisor.stop();
    }
  });

  test("deduplicates repeated events via persistent RunStoreLive across dispatchEvent calls", async () => {
    const fired: string[] = [];
    const supervisor = new ReflexSupervisor(db, {
      scheduleDbPath: join(tmpDir, "sched.db"),
      runStorePath: join(tmpDir, "runs.db"),
      fireTrigger: async (_id, prompt) => {
        fired.push(prompt);
        return { runId: `run-${fired.length}`, agentId: "ci-bot" };
      },
    });

    try {
      await Effect.runPromise(
        createTrigger(db, {
          id: "ci-dedupe",
          autonomicId: "ci-bot",
          name: "CI Dedupe",
          kind: "event",
          config: { eventName: "github.ci.failed" },
          flowControl: {
            cooldownSeconds: 300,
            dedupeKeyTemplate: "{{event.payload.sha}}",
          },
          promptTemplate: "Investigate {{event.payload.sha}}",
        }),
      );

      const r1 = await supervisor.dispatchEvent("github.ci.failed", { sha: "abc123" }, 1_000_000);
      const r2 = await supervisor.dispatchEvent("github.ci.failed", { sha: "abc123" }, 1_005_000);
      expect(r1[0]!.fired).toBe(true);
      expect(r2[0]!.fired).toBe(false);
      expect(r2[0]!.outcome).toBe("deduped");
      expect(fired).toHaveLength(1);
    } finally {
      await supervisor.stop();
    }
  });

  test("wakes Autonomic when triggersRouter webhook ingress emits Stimulus", async () => {
    const fired: string[] = [];
    const supervisor = new ReflexSupervisor(db, {
      scheduleDbPath: join(tmpDir, "sched.db"),
      runStorePath: join(tmpDir, "runs.db"),
      fireTrigger: async (_id, prompt) => {
        fired.push(prompt);
        return { runId: "run-wh-1", agentId: "ci-bot" };
      },
    });

    try {
      await Effect.runPromise(
        createTrigger(db, {
          id: "gh-webhook",
          autonomicId: "ci-bot",
          name: "GH Webhook",
          kind: "webhook",
          config: {
            webhook: {
              signatureHeader: "x-hub-signature-256",
              hmacAlgorithm: "sha256",
              secretRef: "TEST_WH_SECRET",
              eventTypePath: "action",
            },
          },
          promptTemplate: "Webhook {{event.name}} for {{event.payload.repo}}",
        }),
      );

      const app = triggersRouter(
        db,
        { db, env: { TEST_WH_SECRET: "topsecret" } },
        {
          secretResolver: (k) => (k === "TEST_WH_SECRET" ? "topsecret" : undefined),
          onStimulus: supervisor.onStimulus,
        },
      );

      const body = JSON.stringify({ action: "workflow_run.failed", repo: "reactive-agents-ts" });
      const sig = `sha256=${crypto.createHmac("sha256", "topsecret").update(body).digest("hex")}`;
      const res = await app.handle(
        new Request("http://localhost/api/triggers/webhook/gh-webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": sig,
          },
          body,
        }),
      );
      expect(res.status).toBe(200);

      // Wait briefly for async handleStimulus spawned by onStimulus
      await new Promise((r) => setTimeout(r, 50));
      expect(fired).toEqual(["Webhook workflow_run.failed for reactive-agents-ts"]);
    } finally {
      await supervisor.stop();
    }
  });
});
