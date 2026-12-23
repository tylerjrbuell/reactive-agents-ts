import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import * as crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { Database } from "bun:sqlite";
import { openDatabase } from "../db/schema.js";
import { getChatTurns } from "../db/chat-queries.js";
import { createGatewayAgent } from "../db/queries.js";
import { ensureBotHomeSession } from "../services/bot-home-chat.js";
import { triggersRouter } from "../api/triggers.js";
import { createTrigger, getTrigger, listTriggerFirings } from "../services/triggers.js";
import { ReflexSupervisor, type TriggerFireOverrides } from "../services/reflex-supervisor.js";

function makeDb(): Database {
  const db = openDatabase(":memory:");
  createGatewayAgent(
    db,
    "ci-bot",
    "CI Bot",
    JSON.stringify({
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      autonomic: {
        manifest: {
          schemaVersion: "1",
          id: "ci-bot",
          name: "CI Bot",
          autonomy: { defaultAction: "deny" },
        },
      },
    }),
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
    setSystemTime();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("syncs schedule triggers with 12h graceMs, fires on tickSchedules, and records run_id", async () => {
    // Pin clock to :05 past the hour so +65m crosses exactly one hourly boundary (19:00Z)
    const baseNow = Date.UTC(2026, 11, 23, 18, 5, 0);
    setSystemTime(new Date(baseNow));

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

      // Advance 65 minutes past pinned creation (:05 -> :10 next hour) so exactly one hourly slot is due
      const futureMs = baseNow + 65 * 60_000;
      const results = await supervisor.tickSchedules(futureMs);
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0]!.fired).toBe(true);
      expect(results[0]!.runId).toBe("run-1");
      expect(fired).toHaveLength(1);
      expect(fired[0]!.autonomicId).toBe("ci-bot");
      expect(fired[0]!.prompt).toContain("Run hourly audit");

      const firings = await Effect.runPromise(listTriggerFirings(db, { triggerId: "hourly-audit" }));
      expect(firings).toHaveLength(1);
      expect(firings[0]!.runId).toBe("run-1");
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

  test("routes runContext (home-chat vs reuse-thread) and forwards target overrides", async () => {
    const newThreadCalls: Array<{ prompt: string; overrides?: TriggerFireOverrides | undefined }> = [];
    const sessionCalls: Array<{ sessionId: string; message: string }> = [];
    let seq = 0;

    const supervisor = new ReflexSupervisor(db, {
      scheduleDbPath: join(tmpDir, "sched.db"),
      runStorePath: join(tmpDir, "runs.db"),
      fireTrigger: async (autonomicId, prompt, meta) => {
        newThreadCalls.push({
          prompt,
          ...(meta.overrides !== undefined ? { overrides: meta.overrides } : {}),
        });
        seq += 1;
        return { runId: `run-${seq}`, agentId: autonomicId };
      },
      runSessionTurn: async (sessionId, message) => {
        sessionCalls.push({ sessionId, message });
        seq += 1;
        return { runId: `sess-run-${seq}` };
      },
    });

    try {
      await Effect.runPromise(
        createTrigger(db, {
          id: "t-override",
          autonomicId: "ci-bot",
          name: "Override Reflex",
          kind: "event",
          config: {
            eventName: "override.test",
            runContext: "new-thread",
            modelOverride: { provider: "openai", model: "gpt-4o-mini" },
            effortOverride: "high",
            workspaceOverride: "/tmp/ws-a",
          },
          promptTemplate: "Run with overrides",
        }),
      );

      await Effect.runPromise(
        createTrigger(db, {
          id: "t-home",
          autonomicId: "ci-bot",
          name: "Home Chat Reflex",
          kind: "event",
          config: { eventName: "home.test", runContext: "home-chat" },
          promptTemplate: "Run in home chat",
        }),
      );

      await Effect.runPromise(
        createTrigger(db, {
          id: "t-reuse",
          autonomicId: "ci-bot",
          name: "Reuse Thread Reflex",
          kind: "event",
          config: { eventName: "reuse.test", runContext: "reuse-thread" },
          promptTemplate: "Run in dedicated thread",
        }),
      );

      await supervisor.dispatchEvent("override.test", {});
      expect(newThreadCalls).toHaveLength(1);
      expect(newThreadCalls[0]!.overrides).toEqual({
        modelOverride: { provider: "openai", model: "gpt-4o-mini" },
        effortOverride: "high",
        workspaceOverride: "/tmp/ws-a",
      });

      const home = ensureBotHomeSession(db, "ci-bot");
      expect(home.ok).toBe(true);
      await supervisor.dispatchEvent("home.test", {});
      expect(sessionCalls).toHaveLength(1);
      expect(sessionCalls[0]!.sessionId).toBe(home.ok ? home.homeSessionId : "");
      expect(sessionCalls[0]!.message).toBe("Run in home chat");

      await supervisor.dispatchEvent("reuse.test", {}, 10_000);
      await supervisor.dispatchEvent("reuse.test", {}, 20_000);
      expect(sessionCalls).toHaveLength(3);
      const dedicated1 = sessionCalls[1]!.sessionId;
      const dedicated2 = sessionCalls[2]!.sessionId;
      expect(dedicated1).toBe(dedicated2);
      expect(dedicated1).not.toBe(home.ok ? home.homeSessionId : "");

      const reloaded = await Effect.runPromise(getTrigger(db, "t-reuse"));
      expect(reloaded?.dedicatedSessionId).toBe(dedicated1);
    } finally {
      await supervisor.stop();
    }
  });

  test("routes delivery targets (home-chat passive vs react, silent-unless-alert, inbox)", async () => {
    const sessionReactCalls: Array<{ sessionId: string; message: string }> = [];
    const inboxAlerts: Array<{ summary: string; isAlert: boolean }> = [];
    let shouldFail = false;

    const supervisor = new ReflexSupervisor(db, {
      scheduleDbPath: join(tmpDir, "sched.db"),
      runStorePath: join(tmpDir, "runs.db"),
      fireTrigger: async (autonomicId) =>
        shouldFail ? { error: "boom" } : { runId: "run-deliv-1", agentId: autonomicId },
      runSessionTurn: async (sessionId, message) => {
        sessionReactCalls.push({ sessionId, message });
      },
      onInboxDelivery: (entry) => {
        inboxAlerts.push({ summary: entry.summary, isAlert: entry.isAlert });
      },
    });

    try {
      const home = ensureBotHomeSession(db, "ci-bot");
      expect(home.ok).toBe(true);
      const homeId = home.ok ? home.homeSessionId : "";

      await Effect.runPromise(
        createTrigger(db, {
          id: "d-passive",
          autonomicId: "ci-bot",
          name: "Passive Delivery",
          kind: "event",
          config: {
            eventName: "deliv.passive",
            delivery: { target: "home-chat", letAutonomicReact: false },
          },
          promptTemplate: "Check status",
        }),
      );

      await Effect.runPromise(
        createTrigger(db, {
          id: "d-react",
          autonomicId: "ci-bot",
          name: "React Delivery",
          kind: "event",
          config: {
            eventName: "deliv.react",
            delivery: { target: "home-chat", letAutonomicReact: true },
          },
          promptTemplate: "Check status",
        }),
      );

      await Effect.runPromise(
        createTrigger(db, {
          id: "d-silent",
          autonomicId: "ci-bot",
          name: "Silent Delivery",
          kind: "event",
          config: {
            eventName: "deliv.silent",
            delivery: { target: "silent-unless-alert", letAutonomicReact: false },
          },
          promptTemplate: "Quiet check",
        }),
      );

      await Effect.runPromise(
        createTrigger(db, {
          id: "d-inbox",
          autonomicId: "ci-bot",
          name: "Inbox Delivery",
          kind: "event",
          config: {
            eventName: "deliv.inbox",
            delivery: { target: "inbox", letAutonomicReact: false },
          },
          promptTemplate: "Inbox check",
        }),
      );

      // 1) Passive delivery appends 0-token turn without waking runSessionTurn
      await supervisor.dispatchEvent("deliv.passive", {});
      expect(sessionReactCalls).toHaveLength(0);
      expect(getChatTurns(db, homeId).some((t) => t.content.includes("Passive Delivery"))).toBe(true);

      // 2) React delivery wakes runSessionTurn on Home Chat
      await supervisor.dispatchEvent("deliv.react", {});
      expect(sessionReactCalls).toHaveLength(1);
      expect(sessionReactCalls[0]!.sessionId).toBe(homeId);
      expect(sessionReactCalls[0]!.message).toContain("React Delivery");

      // 3) Silent-unless-alert suppresses on success, delivers on failure
      const turnsBefore = getChatTurns(db, homeId).length;
      await supervisor.dispatchEvent("deliv.silent", {}, 10_000);
      expect(getChatTurns(db, homeId).length).toBe(turnsBefore);

      shouldFail = true;
      await supervisor.dispatchEvent("deliv.silent", {}, 20_000);
      expect(getChatTurns(db, homeId).length).toBe(turnsBefore + 1);
      expect(getChatTurns(db, homeId).at(-1)?.content).toContain("Alert:");

      // 4) Inbox delivery invokes onInboxDelivery
      shouldFail = false;
      await supervisor.dispatchEvent("deliv.inbox", {});
      expect(inboxAlerts).toHaveLength(1);
      expect(inboxAlerts[0]!.isAlert).toBe(false);
    } finally {
      await supervisor.stop();
    }
  });
});
