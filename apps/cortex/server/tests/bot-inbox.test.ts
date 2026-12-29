import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { RunStoreLive, RunStoreService } from "@reactive-agents/runtime";
import { openDatabase } from "../db/schema.js";
import {
  clampInboxLimit,
  discoverRunLedgerDbPaths,
  getBotInboxWorkItemDetail,
  projectBotInbox,
} from "../services/bot-inbox.js";
import { botInboxRouter } from "../api/bot-inbox.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

afterAll(() => {
  rmTmpDirs();
});

async function seedAgentLedger(baseDir: string, agentDirName: string): Promise<string> {
  const dir = join(baseDir, agentDirName);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "runs.db");
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* RunStoreService;
      yield* store.createWorkItem({
        workItemId: "wi-1",
        agentId: "bot-alpha",
        title: "Rotate staging secrets",
        description: "Quarterly key rotation",
        status: "planned",
        runId: "run-alpha-1",
        timestamp: 1_000,
      });
      yield* store.transitionWorkItem({
        workItemId: "wi-1",
        expectedVersion: 1,
        toStatus: "in_progress",
        reason: "cron woke bot",
        actor: "bot-alpha",
        timestamp: 2_000,
      });
      yield* store.transitionWorkItem({
        workItemId: "wi-1",
        expectedVersion: 2,
        toStatus: "needs_you",
        reason: "needs production approval",
        actor: "bot-alpha",
        timestamp: 3_000,
      });
      yield* store.openDecisionGate({
        gateId: "gate-1",
        workItemId: "wi-1",
        kind: "approval",
        prompt: "Approve staging secret rotation?",
        options: ["Approve", "Deny"],
        runId: "run-alpha-1",
        timestamp: 3_100,
      });

      yield* store.createWorkItem({
        workItemId: "wi-2",
        agentId: "bot-alpha",
        title: "Archive old logs",
        status: "in_progress",
        runId: "run-alpha-2",
        timestamp: 1_500,
      });
      yield* store.openDecisionGate({
        gateId: "gate-2",
        workItemId: "wi-2",
        kind: "interaction",
        prompt: "Keep 30 or 90 days?",
        options: ["30d", "90d"],
        runId: "run-alpha-2",
        timestamp: 1_600,
      });
      yield* store.answerDecisionGate({
        gateId: "gate-2",
        answer: "90d",
        decidedBy: "operator",
        reason: "compliance window",
        timestamp: 1_700,
      });
      yield* store.transitionWorkItem({
        workItemId: "wi-2",
        expectedVersion: 1,
        toStatus: "done",
        reason: "archived",
        timestamp: 1_800,
      });

      yield* store.recordStimulusEvaluated({
        evaluationId: "stim-1",
        ruleId: "rule-secrets",
        entityKey: "staging-kms",
        stateHash: "hash-a",
        outcome: "fired",
        reason: "ttl below 7d",
        timestamp: 2_500,
        workItemId: "wi-1",
        runId: "run-alpha-1",
      });
      yield* store.recordStimulusEvaluated({
        evaluationId: "stim-2",
        ruleId: "rule-secrets",
        entityKey: "staging-kms",
        stateHash: "hash-a",
        outcome: "deduped",
        reason: "same state hash within cooldown",
        timestamp: 2_800,
        workItemId: "wi-1",
      });
      yield* store.recordStimulusEvaluated({
        evaluationId: "stim-3",
        ruleId: "rule-nightly",
        entityKey: "logs-bucket",
        stateHash: "hash-b",
        outcome: "quiet_hours_deferred",
        reason: "inside quiet hours 22:00-07:00",
        timestamp: 4_000,
        metadata: { agentId: "bot-alpha" },
      });
    }).pipe(Effect.provide(RunStoreLive(dbPath))),
  );
  return dbPath;
}

async function seedSecondAgentLedger(baseDir: string, agentDirName: string): Promise<string> {
  const dir = join(baseDir, agentDirName);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "runs.db");
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* RunStoreService;
      yield* store.createWorkItem({
        workItemId: "wi-beta-1",
        agentId: "bot-beta",
        title: "Triage incoming PRs",
        status: "waiting",
        runId: "run-beta-1",
        timestamp: 5_000,
      });
      yield* store.openDecisionGate({
        gateId: "gate-beta-1",
        workItemId: "wi-beta-1",
        kind: "decision",
        prompt: "Which release branch?",
        options: ["dev", "release/1.0"],
        timestamp: 5_100,
      });
      yield* store.recordStimulusEvaluated({
        evaluationId: "stim-beta-1",
        ruleId: "rule-pr-watcher",
        entityKey: "repo/pr#42",
        stateHash: "hash-pr-42",
        outcome: "edge_suppressed",
        reason: "draft PR ignored",
        timestamp: 5_200,
        workItemId: "wi-beta-1",
      });
    }).pipe(Effect.provide(RunStoreLive(dbPath))),
  );
  return dbPath;
}

describe("bot-inbox service", () => {
  test("empty / missing ledger state returns empty projection and never creates runs.db", async () => {
    const root = tmpDir("bot-inbox-empty");
    const missingBase = join(root, "does-not-exist");
    const missingDb = join(root, "never-create", "runs.db");

    const fromMissingDir = await Effect.runPromise(projectBotInbox({ runsBaseDir: missingBase }));
    expect(fromMissingDir.readOnly).toBe(true);
    expect(fromMissingDir.warnings).toEqual([]);
    expect(fromMissingDir.workItems).toEqual([]);
    expect(fromMissingDir.decisionGates).toEqual([]);
    expect(fromMissingDir.stimuli).toEqual([]);
    expect(fromMissingDir.summary).toEqual({
      workItemsTotal: 0,
      needsYouCount: 0,
      pendingGatesCount: 0,
      pendingWaitsCount: 0,
      activeWorkItemsCount: 0,
      recentStimuliCount: 0,
      firedCount: 0,
      suppressedCount: 0,
      agents: [],
      ledgerCount: 0,
    });
    expect(existsSync(missingBase)).toBe(false);

    const fromMissingPaths = await Effect.runPromise(projectBotInbox({ dbPaths: [missingDb] }));
    expect(fromMissingPaths.summary.ledgerCount).toBe(0);
    expect(existsSync(missingDb)).toBe(false);
  });

  test("projects WorkItems, DecisionGates, and StimulusEvaluated across multiple ledgers with deterministic ordering", async () => {
    const base = tmpDir("bot-inbox-happy");
    await seedAgentLedger(base, "bot-alpha");
    await seedSecondAgentLedger(base, "bot-beta");

    const projection = await Effect.runPromise(projectBotInbox({ runsBaseDir: base }));

    expect(projection.readOnly).toBe(true);
    expect(projection.warnings).toEqual([]);
    expect(projection.summary).toEqual({
      workItemsTotal: 3,
      needsYouCount: 1,
      pendingGatesCount: 2,
      pendingWaitsCount: 0,
      activeWorkItemsCount: 2,
      recentStimuliCount: 4,
      firedCount: 1,
      suppressedCount: 3,
      agents: ["bot-alpha", "bot-beta"],
      ledgerCount: 2,
    });

    // WorkItems sorted updatedAt DESC, workItemId ASC
    expect(projection.workItems.map((w) => w.workItemId)).toEqual(["wi-beta-1", "wi-1", "wi-2"]);
    expect(projection.workItems[0]?.activeGateId).toBe("gate-beta-1");
    expect(projection.workItems[0]?.pendingGateCount).toBe(1);
    expect(projection.workItems[1]?.activeGateId).toBe("gate-1");
    expect(projection.workItems[1]?.pendingGateCount).toBe(1);
    expect(projection.workItems[2]?.activeGateId).toBeUndefined();
    expect(projection.workItems[2]?.pendingGateCount).toBe(0);

    // DecisionGates sorted pending first, then createdAt DESC, gateId ASC
    expect(projection.decisionGates.map((g) => g.gateId)).toEqual(["gate-beta-1", "gate-1", "gate-2"]);

    // Stimuli sorted timestamp DESC, evaluationId ASC
    expect(projection.stimuli.map((s) => s.evaluationId)).toEqual(["stim-beta-1", "stim-3", "stim-2", "stim-1"]);
  });

  test("discovers custom durableRuns.dir paths from cortex_agents and cortex_runs", async () => {
    const base = tmpDir("bot-inbox-custom-base");
    const customDir = tmpDir("bot-inbox-custom-dir");
    await seedSecondAgentLedger(customDir, "custom-agent");
    const customAgentDir = join(customDir, "custom-agent");

    const db = openDatabase(":memory:");
    db.prepare(
      `INSERT INTO cortex_agents (agent_id, name, config, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("bot-beta", "Bot Beta", JSON.stringify({ durableRuns: { enabled: true, dir: customAgentDir } }), 1, 1);

    const paths = discoverRunLedgerDbPaths({ db, runsBaseDir: base });
    expect(paths).toEqual([join(customAgentDir, "runs.db")]);

    const projection = await Effect.runPromise(projectBotInbox({ db, runsBaseDir: base }));
    expect(projection.workItems.map((w) => w.workItemId)).toEqual(["wi-beta-1"]);
    db.close();
  });

  test("filters by agentId, status, gateStatus, outcome, and limit", async () => {
    const base = tmpDir("bot-inbox-filter");
    await seedAgentLedger(base, "bot-alpha");
    await seedSecondAgentLedger(base, "bot-beta");

    const alphaOnly = await Effect.runPromise(
      projectBotInbox({ runsBaseDir: base }, { agentId: "bot-alpha", status: "needs_you", gateStatus: "pending", outcome: "deduped" }),
    );
    expect(alphaOnly.workItems.map((w) => w.workItemId)).toEqual(["wi-1"]);
    expect(alphaOnly.decisionGates.map((g) => g.gateId)).toEqual(["gate-1"]);
    expect(alphaOnly.stimuli.map((s) => s.evaluationId)).toEqual(["stim-2"]);
    // All discovered agents stay available in summary.agents for filter UI
    expect(alphaOnly.summary.agents).toEqual(["bot-alpha", "bot-beta"]);
    expect(alphaOnly.summary.workItemsTotal).toBe(2);

    const limited = await Effect.runPromise(projectBotInbox({ runsBaseDir: base }, { limit: 1 }));
    expect(limited.workItems).toHaveLength(1);
    expect(limited.decisionGates).toHaveLength(1);
    expect(limited.stimuli).toHaveLength(1);

    expect(clampInboxLimit("0")).toBe(100);
    expect(clampInboxLimit("9999")).toBe(500);
    expect(clampInboxLimit("25")).toBe(25);
  });

  test("loads work item detail with ordered transitions, linked gates, and linked stimuli", async () => {
    const base = tmpDir("bot-inbox-detail");
    await seedAgentLedger(base, "bot-alpha");

    const detail = await Effect.runPromise(getBotInboxWorkItemDetail("wi-1", { runsBaseDir: base }));
    expect(detail).toBeDefined();
    expect(detail?.readOnly).toBe(true);
    expect(detail?.workItem.workItemId).toBe("wi-1");
    expect(detail?.workItem.activeGateId).toBe("gate-1");
    expect(detail?.transitions.map((t) => `${t.version}:${t.fromStatus ?? "init"}->${t.toStatus}`)).toEqual([
      "1:init->planned",
      "2:planned->in_progress",
      "3:in_progress->needs_you",
    ]);
    expect(detail?.decisionGates.map((g) => g.gateId)).toEqual(["gate-1"]);
    expect(detail?.stimuli.map((s) => s.evaluationId)).toEqual(["stim-2", "stim-1"]);

    const missing = await Effect.runPromise(getBotInboxWorkItemDetail("does-not-exist", { runsBaseDir: base }));
    expect(missing).toBeUndefined();
  });

  test("tolerates corrupted runs.db files and malformed rows gracefully with non-fatal warnings", async () => {
    const base = tmpDir("bot-inbox-malformed");
    const healthyPath = await seedAgentLedger(base, "bot-alpha");

    // 1. Completely corrupted non-SQLite file
    const corruptDir = join(base, "bot-corrupt");
    mkdirSync(corruptDir, { recursive: true });
    const corruptPath = join(corruptDir, "runs.db");
    writeFileSync(corruptPath, "not a sqlite database at all");

    // 2. SQLite file with malformed JSON in decision_gates and invalid status enum in work_items
    const partialPath = await seedSecondAgentLedger(base, "bot-partial");
    const raw = new Database(partialPath);
    raw.exec(`
      UPDATE decision_gates SET options_json = '{not-valid-json' WHERE gate_id = 'gate-beta-1';
      INSERT INTO work_items (work_item_id, agent_id, title, status, version, created_at, updated_at)
      VALUES ('wi-bad-status', 'bot-beta', 'Bad status row', 'bogus_status', 1, 9000, 9000);
    `);
    raw.close();

    const projection = await Effect.runPromise(projectBotInbox({ dbPaths: [healthyPath, corruptPath, partialPath] }));

    expect(projection.readOnly).toBe(true);
    // Healthy ledger items + valid item from partial ledger survived; bogus_status row skipped
    expect(projection.workItems.map((w) => w.workItemId)).toEqual(["wi-beta-1", "wi-1", "wi-2"]);
    // Healthy ledger decision gates survived even though partial ledger's decision_gates failed JSON.parse
    expect(projection.decisionGates.map((g) => g.gateId)).toEqual(["gate-1", "gate-2"]);
    // Stimuli from both healthy and partial ledgers survived
    expect(projection.stimuli.map((s) => s.evaluationId)).toEqual(["stim-beta-1", "stim-3", "stim-2", "stim-1"]);

    // Warnings captured for corrupt DB, partial decision_gates, and skipped bogus work_item row
    expect(projection.warnings.length).toBeGreaterThanOrEqual(3);
    expect(projection.warnings.some((w) => w.dbPath === corruptPath)).toBe(true);
    expect(projection.warnings.some((w) => w.dbPath === partialPath && w.message.includes("decision_gates"))).toBe(true);
    expect(projection.warnings.some((w) => w.dbPath === partialPath && w.message.includes("skipped 1 malformed"))).toBe(true);
  });
});

describe("bot-inbox HTTP routes (strictly read-only)", () => {
  test("GET /api/bot-inbox and GET /api/bot-inbox/work-items/:id return expected payloads and status codes", async () => {
    const base = tmpDir("bot-inbox-http");
    await seedAgentLedger(base, "bot-alpha");
    const app = botInboxRouter({ runsBaseDir: base });

    const res = await app.handle(new Request("http://localhost/api/bot-inbox?agentId=bot-alpha"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      readOnly: boolean;
      summary: { workItemsTotal: number; needsYouCount: number; pendingGatesCount: number };
      workItems: { workItemId: string }[];
    };
    expect(body.readOnly).toBe(true);
    expect(body.summary.workItemsTotal).toBe(2);
    expect(body.summary.needsYouCount).toBe(1);
    expect(body.summary.pendingGatesCount).toBe(1);
    expect(body.workItems.map((w) => w.workItemId)).toEqual(["wi-1", "wi-2"]);

    const detailRes = await app.handle(new Request("http://localhost/api/bot-inbox/work-items/wi-1"));
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      readOnly: boolean;
      workItem: { workItemId: string };
      transitions: unknown[];
    };
    expect(detailBody.readOnly).toBe(true);
    expect(detailBody.workItem.workItemId).toBe("wi-1");
    expect(detailBody.transitions).toHaveLength(3);

    const notFound = await app.handle(new Request("http://localhost/api/bot-inbox/work-items/missing-id"));
    expect(notFound.status).toBe(404);

    const badStatus = await app.handle(new Request("http://localhost/api/bot-inbox?status=invalid"));
    expect(badStatus.status).toBe(400);

    const badGateStatus = await app.handle(new Request("http://localhost/api/bot-inbox?gateStatus=invalid"));
    expect(badGateStatus.status).toBe(400);

    const badOutcome = await app.handle(new Request("http://localhost/api/bot-inbox?outcome=invalid"));
    expect(badOutcome.status).toBe(400);
  });

  test("rejects all mutation methods (POST, PUT, PATCH, DELETE) and leaves runs.db unmodified", async () => {
    const base = tmpDir("bot-inbox-readonly");
    const dbPath = await seedAgentLedger(base, "bot-alpha");
    const app = botInboxRouter({ runsBaseDir: base });

    const countRows = (): { items: number; gates: number; stimuli: number } => {
      const db = new Database(dbPath, { readonly: true });
      const items = (db.query("SELECT COUNT(*) as c FROM work_items").get() as { c: number }).c;
      const gates = (db.query("SELECT COUNT(*) as c FROM decision_gates").get() as { c: number }).c;
      const stimuli = (db.query("SELECT COUNT(*) as c FROM stimulus_evaluations").get() as { c: number }).c;
      db.close();
      return { items, gates, stimuli };
    };

    const before = countRows();

    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const r1 = await app.handle(
        new Request("http://localhost/api/bot-inbox", {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "approve" }),
        }),
      );
      expect([404, 405]).toContain(r1.status);

      const r2 = await app.handle(
        new Request("http://localhost/api/bot-inbox/work-items/wi-1", {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status: "done" }),
        }),
      );
      expect([404, 405]).toContain(r2.status);
    }

    const after = countRows();
    expect(after).toEqual(before);
  });

  test("projects durable_waits sorted pending-first by deadlineAt and filters by agentId", async () => {
    const base = tmpDir("bot-inbox-waits");
    const dir = join(base, "bot-wait");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "runs.db");

    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId: "wi-wait-1",
          agentId: "bot-wait",
          title: "Deploy release",
          status: "waiting",
          timestamp: 1_000,
        });
        yield* store.createOrGetDurableWait({
          waitId: "wait-late",
          dedupKey: "dk-late",
          eventName: "canary.ok",
          workItemId: "wi-wait-1",
          deadlineAt: 90_000,
          createdAt: 1_100,
        });
        yield* store.createOrGetDurableWait({
          waitId: "wait-soon",
          dedupKey: "dk-soon",
          eventName: "ci.green",
          workItemId: "wi-wait-1",
          deadlineAt: 50_000,
          createdAt: 1_200,
        });
        yield* store.createOrGetDurableWait({
          waitId: "wait-done",
          dedupKey: "dk-done",
          eventName: "pr.merged",
          workItemId: "wi-wait-1",
          deadlineAt: 10_000,
          createdAt: 1_000,
        });
        yield* store.resolveDurableWaitEvent({
          waitId: "wait-done",
          resolvedAt: 2_000,
        });
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );

    const projection = await Effect.runPromise(projectBotInbox({ runsBaseDir: base }, { agentId: "bot-wait" }));
    expect(projection.summary.pendingWaitsCount).toBe(2);
    expect(projection.waits.map((w) => w.waitId)).toEqual(["wait-soon", "wait-late", "wait-done"]);

    const detail = await Effect.runPromise(getBotInboxWorkItemDetail("wi-wait-1", { runsBaseDir: base }));
    expect(detail?.waits.map((w) => w.waitId)).toEqual(["wait-soon", "wait-late", "wait-done"]);

    const other = await Effect.runPromise(projectBotInbox({ runsBaseDir: base }, { agentId: "bot-other" }));
    expect(other.summary.pendingWaitsCount).toBe(0);
    expect(other.waits).toEqual([]);
  });
});

describe("POST /api/bot-inbox/gates/:gateId/answer (UX Slice 3)", () => {
  test("approves pending gate, supports idempotent repeat, and returns 409 on conflict", async () => {
    const base = tmpDir("bot-inbox-answer-approve");
    await seedAgentLedger(base, "bot-alpha");
    const app = botInboxRouter({ runsBaseDir: base });

    const approveRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-1/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          decision: "approved",
          expectedVersion: 3,
          note: "Approved in triage",
        }),
      }),
    );
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as {
      gate: { gateId: string; status: string; decision: string; reason: string };
      idempotent: boolean;
      workItemVersion: number;
    };
    expect(approveBody.idempotent).toBe(false);
    expect(approveBody.gate.gateId).toBe("gate-1");
    expect(approveBody.gate.status).toBe("answered");
    expect(approveBody.gate.decision).toBe("approved");
    expect(approveBody.gate.reason).toBe("Approved in triage");
    expect(approveBody.workItemVersion).toBe(3);

    // Idempotent repeat returns 200 with idempotent: true
    const replayRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-1/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved", expectedVersion: 3 }),
      }),
    );
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { idempotent: boolean; gate: { status: string } };
    expect(replayBody.idempotent).toBe(true);
    expect(replayBody.gate.status).toBe("answered");

    // Different decision returns 409 conflict with current gate
    const conflictRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-1/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "denied", expectedVersion: 3 }),
      }),
    );
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as {
      code: string;
      gate: { status: string; decision: string };
    };
    expect(conflictBody.code).toBe("already-answered-differently");
    expect(conflictBody.gate.status).toBe("answered");
    expect(conflictBody.gate.decision).toBe("approved");

    // Projection reflects updated counts
    const inboxRes = await app.handle(new Request("http://localhost/api/bot-inbox?agentId=bot-alpha"));
    const inboxBody = (await inboxRes.json()) as { summary: { pendingGatesCount: number } };
    expect(inboxBody.summary.pendingGatesCount).toBe(0);
  });

  test("returns 409 on stale expectedVersion without mutating pending gate", async () => {
    const base = tmpDir("bot-inbox-answer-stale");
    await seedAgentLedger(base, "bot-alpha");
    const app = botInboxRouter({ runsBaseDir: base });

    const staleRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-1/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "denied", expectedVersion: 1 }),
      }),
    );
    expect(staleRes.status).toBe(409);
    const staleBody = (await staleRes.json()) as {
      code: string;
      expectedVersion: number;
      actualVersion: number;
      gate: { status: string };
    };
    expect(staleBody.code).toBe("version-conflict");
    expect(staleBody.expectedVersion).toBe(1);
    expect(staleBody.actualVersion).toBe(3);
    expect(staleBody.gate.status).toBe("pending");
  });

  test("supports deny and freeform answer, and rejects invalid payload (400) or missing gate (404)", async () => {
    const base = tmpDir("bot-inbox-answer-misc");
    const dir = join(base, "bot-gamma");
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "runs.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId: "wi-d1",
          agentId: "bot-gamma",
          title: "Deny check",
          status: "needs_you",
          timestamp: 1_000,
        });
        yield* store.openDecisionGate({
          gateId: "gate-deny",
          workItemId: "wi-d1",
          kind: "approval",
          prompt: "Delete temp files?",
          timestamp: 1_100,
        });
        yield* store.createWorkItem({
          workItemId: "wi-q1",
          agentId: "bot-gamma",
          title: "Question check",
          status: "needs_you",
          timestamp: 1_200,
        });
        yield* store.openDecisionGate({
          gateId: "gate-ask",
          workItemId: "wi-q1",
          kind: "interaction",
          prompt: "Which region?",
          options: ["us-east", "eu-west"],
          timestamp: 1_300,
        });
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );

    const app = botInboxRouter({ runsBaseDir: base });

    const denyRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-deny/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "denied", expectedVersion: 1 }),
      }),
    );
    expect(denyRes.status).toBe(200);
    expect(((await denyRes.json()) as { gate: { decision: string } }).gate.decision).toBe("denied");

    const answerRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-ask/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answer: "eu-west", expectedVersion: 1 }),
      }),
    );
    expect(answerRes.status).toBe(200);
    expect(((await answerRes.json()) as { gate: { answer: string } }).gate.answer).toBe("eu-west");

    const missingRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/no-such-gate/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(missingRes.status).toBe(404);

    const emptyRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-ask/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(emptyRes.status).toBe(400);

    const badDecisionRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-ask/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "maybe" }),
      }),
    );
    expect(badDecisionRes.status).toBe(400);

    const badVersionRes = await app.handle(
      new Request("http://localhost/api/bot-inbox/gates/gate-ask/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answer: "us-east", expectedVersion: 0 }),
      }),
    );
    expect(badVersionRes.status).toBe(400);
  });

  test("resolves run ledgers via REACTIVE_AGENTS_HOME when explicit runsBaseDir/home/REACTIVE_AGENTS_RUNS_DIR are absent", async () => {
    const isolatedHome = tmpDir("bot-inbox-ra-home");
    const runsOverride = tmpDir("bot-inbox-runs-override");
    const explicitHome = tmpDir("bot-inbox-explicit-home");

    const isoDb = await seedSecondAgentLedger(isolatedHome, "iso-bot");
    const overrideDb = await seedSecondAgentLedger(runsOverride, "override-bot");
    const explicitHomeDb = await seedSecondAgentLedger(join(explicitHome, ".reactive-agents"), "home-bot");

    expect(discoverRunLedgerDbPaths({ env: { REACTIVE_AGENTS_HOME: isolatedHome } })).toEqual([isoDb]);
    expect(
      discoverRunLedgerDbPaths({
        env: { REACTIVE_AGENTS_HOME: isolatedHome, REACTIVE_AGENTS_RUNS_DIR: runsOverride },
      }),
    ).toEqual([overrideDb]);
    expect(
      discoverRunLedgerDbPaths({
        home: explicitHome,
        env: { REACTIVE_AGENTS_HOME: isolatedHome },
      }),
    ).toEqual([explicitHomeDb]);

    const prev = process.env.REACTIVE_AGENTS_HOME;
    try {
      process.env.REACTIVE_AGENTS_HOME = isolatedHome;
      expect(discoverRunLedgerDbPaths()).toEqual([isoDb]);
    } finally {
      if (prev === undefined) delete process.env.REACTIVE_AGENTS_HOME;
      else process.env.REACTIVE_AGENTS_HOME = prev;
    }
  });
});
