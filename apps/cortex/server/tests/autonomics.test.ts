import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { Effect } from "effect";
import { RunStoreLive, RunStoreService } from "@reactive-agents/runtime";
import { applySchema } from "../db/schema.js";
import { autonomicsRouter } from "../api/autonomics.js";
import type { AutonomicsGateway } from "../services/autonomics.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

const dirs: string[] = [];
afterAll(() => rmTmpDirs());

function makeStubGateway() {
  const started: Array<{ agentId: string; name: string; schedule: string | null }> = [];
  const stopped: string[] = [];
  const removed: string[] = [];
  const triggered: string[] = [];
  const gateway: AutonomicsGateway = {
    listProcesses: () =>
      started.map((s) => ({ agentId: s.agentId, running: false, lastFiredAt: null })),
    startProcess: (agentId, name, schedule) => {
      const idx = started.findIndex((s) => s.agentId === agentId);
      if (idx >= 0) started[idx] = { agentId, name, schedule };
      else started.push({ agentId, name, schedule });
    },
    stopProcess: (agentId) => {
      stopped.push(agentId);
      const idx = started.findIndex((s) => s.agentId === agentId);
      if (idx >= 0) started.splice(idx, 1);
    },
    agentRemoved: (agentId) => {
      removed.push(agentId);
    },
    triggerNow: async (agentId) => {
      if (agentId === "missing-bot") return { error: `Agent ${agentId} not found in DB` };
      triggered.push(agentId);
      return { runId: `run-${agentId}-1`, agentId };
    },
  };
  return { gateway, started, stopped, removed, triggered };
}

function makeTestApp() {
  const base = tmpDir("cortex-autonomics-");
  dirs.push(base);
  const db = new Database(":memory:");
  applySchema(db);
  const stub = makeStubGateway();
  const app = autonomicsRouter(db, stub.gateway, { runsBaseDir: base, home: base, env: {} });
  return { app, db, base, stub };
}

async function req(app: ReturnType<typeof makeTestApp>["app"], method: string, path: string, body?: unknown) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

describe("/api/autonomics", () => {
  it("creates, validates, lists, updates, runs, and deletes an autonomic", async () => {
    const { app, stub } = makeTestApp();

    // Create valid autonomic
    const createRes = await req(app, "POST", "/api/autonomics", {
      id: "pr-triage",
      name: "PR Triage",
      description: "Watches incoming PRs",
      systemPrompt: "Summarize risky diffs concisely.",
      provider: "ollama",
      model: "qwen3:8b",
      autonomy: {
        defaultAction: "deny",
        tools: {
          allow: ["file-read", "web-search"],
          requireApproval: ["file-write"],
        },
      },
      trigger: {
        mode: "schedule",
        schedule: "0 9 * * 1-5",
      },
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as {
      autonomic: {
        id: string;
        name: string;
        status: string;
        configured: boolean;
        schedule: string | null;
        policySummary: { defaultAction: string; allowedTools: string[]; requireApprovalTools: string[] };
      };
    };
    expect(createdBody.autonomic.id).toBe("pr-triage");
    expect(createdBody.autonomic.status).toBe("active");
    expect(createdBody.autonomic.configured).toBe(true);
    expect(createdBody.autonomic.schedule).toBe("0 9 * * 1-5");
    expect(createdBody.autonomic.policySummary.defaultAction).toBe("deny");
    expect(createdBody.autonomic.policySummary.allowedTools).toEqual(["file-read", "web-search"]);
    expect(createdBody.autonomic.policySummary.requireApprovalTools).toEqual(["file-write"]);
    expect(stub.started.length).toBe(1);

    // Duplicate id → 409
    const dupRes = await req(app, "POST", "/api/autonomics", {
      id: "pr-triage",
      name: "Duplicate",
    });
    expect(dupRes.status).toBe(409);

    // List
    const listRes = await req(app, "GET", "/api/autonomics");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { autonomics: Array<{ id: string }> };
    expect(listBody.autonomics.map((a) => a.id)).toEqual(["pr-triage"]);

    // Pause via PATCH
    const patchRes = await req(app, "PATCH", "/api/autonomics/pr-triage", {
      enabled: false,
      trigger: { mode: "event", event: "github.pr.opened", ruleId: "pr-opened" },
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      autonomic: { status: string; schedule: string | null; trigger: { mode: string; event: string; ruleId: string } };
    };
    expect(patchBody.autonomic.status).toBe("paused");
    expect(patchBody.autonomic.schedule).toBeNull();
    expect(patchBody.autonomic.trigger).toEqual({
      mode: "event",
      event: "github.pr.opened",
      ruleId: "pr-opened",
    });
    expect(stub.stopped).toContain("pr-triage");

    // Manual run
    const runRes = await req(app, "POST", "/api/autonomics/pr-triage/run");
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as { triggered: boolean; runId: string; agentId: string };
    expect(runBody.triggered).toBe(true);
    expect(runBody.agentId).toBe("pr-triage");
    expect(stub.triggered).toEqual(["pr-triage"]);

    // Missing run target → 404
    const missRun = await req(app, "POST", "/api/autonomics/missing-bot/run");
    expect(missRun.status).toBe(404);

    // Delete
    const delRes = await req(app, "DELETE", "/api/autonomics/pr-triage");
    expect(delRes.status).toBe(200);
    expect(stub.removed).toEqual(["pr-triage"]);

    const afterDel = await req(app, "GET", "/api/autonomics");
    const afterBody = (await afterDel.json()) as { autonomics: unknown[] };
    expect(afterBody.autonomics).toEqual([]);
  });

  it("rejects invalid id, conflicting BotHome policy rules, and invalid cron with 400", async () => {
    const { app } = makeTestApp();

    const badId = await req(app, "POST", "/api/autonomics", {
      id: "Bad ID!",
      name: "Bad",
    });
    expect(badId.status).toBe(400);

    const badPolicy = await req(app, "POST", "/api/autonomics", {
      id: "conflict-bot",
      name: "Conflict",
      autonomy: {
        defaultAction: "deny",
        tools: {
          allow: ["file-write"],
          deny: ["file-write"],
        },
      },
    });
    expect(badPolicy.status).toBe(400);
    const badPolicyBody = (await badPolicy.json()) as { code: string };
    expect(badPolicyBody.code).toBe("conflicting-rules");

    const badCron = await req(app, "POST", "/api/autonomics", {
      id: "cron-bot",
      name: "Cron Bot",
      trigger: { mode: "schedule", schedule: "not a cron" },
    });
    expect(badCron.status).toBe(400);
    const badCronBody = (await badCron.json()) as { code: string };
    expect(badCronBody.code).toBe("invalid-trigger");

    const badEvent = await req(app, "POST", "/api/autonomics", {
      id: "event-bot",
      name: "Event Bot",
      trigger: { mode: "event", event: "   " },
    });
    expect(badEvent.status).toBe(400);
  });

  it("merges live runs.db summaries for configured and external agents", async () => {
    const { app, base } = makeTestApp();
    const dbPath = join(base, "runs.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.createWorkItem({
          workItemId: "wi-1",
          agentId: "ext-watcher",
          title: "Check alerts",
          status: "needs_you",
        });
        yield* store.openDecisionGate({
          gateId: "gate-1",
          workItemId: "wi-1",
          kind: "approval",
          prompt: "Proceed?",
        });
      }).pipe(Effect.provide(RunStoreLive(dbPath))),
    );

    await req(app, "POST", "/api/autonomics", {
      id: "cfg-bot",
      name: "Configured Bot",
      provider: "ollama",
    });

    const res = await req(app, "GET", "/api/autonomics");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      autonomics: Array<{
        id: string;
        configured: boolean;
        status: string;
        summary: { workItemCount: number; pendingGateCount: number; needsYouCount: number };
      }>;
    };
    expect(body.autonomics.length).toBe(2);
    // Attention-bearing external agent sorts first
    expect(body.autonomics[0]?.id).toBe("ext-watcher");
    expect(body.autonomics[0]?.configured).toBe(false);
    expect(body.autonomics[0]?.status).toBe("external");
    expect(body.autonomics[0]?.summary.workItemCount).toBe(1);
    expect(body.autonomics[0]?.summary.pendingGateCount).toBe(1);
    expect(body.autonomics[1]?.id).toBe("cfg-bot");
    expect(body.autonomics[1]?.configured).toBe(true);
    expect(body.autonomics[1]?.status).toBe("active");
  });

  it("persists Bot Settings fields (maxIterations, Soul, askBeforeRiskyTools, budget, notifications.muted)", async () => {
    const { app } = makeTestApp();

    const createRes = await req(app, "POST", "/api/autonomics", {
      id: "crypto-bot",
      name: "Crypto Bot",
      provider: "ollama",
      model: "qwen3:8b",
      systemPrompt: "Initial soul instructions.",
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      autonomic: {
        maxIterations: number;
        askBeforeRiskyTools: boolean;
        systemPrompt: string | null;
        budget: { costLimit?: number; tokenLimit?: number } | null;
        notifications: { muted: boolean };
      };
    };
    expect(created.autonomic.maxIterations).toBe(25);
    expect(created.autonomic.askBeforeRiskyTools).toBe(true);
    expect(created.autonomic.systemPrompt).toBe("Initial soul instructions.");
    expect(created.autonomic.budget).toBeNull();
    expect(created.autonomic.notifications).toEqual({ muted: false });

    // Invalid maxIterations → 400
    const badIter = await req(app, "PATCH", "/api/autonomics/crypto-bot", { maxIterations: 0 });
    expect(badIter.status).toBe(400);

    // Update Soul, maxIterations, askBeforeRiskyTools, budget, and notifications.muted
    const patchRes = await req(app, "PATCH", "/api/autonomics/crypto-bot", {
      maxIterations: 40,
      systemPrompt: "Track BTC & ETH spot prices using live web search; never rely on stale notes.",
      askBeforeRiskyTools: false,
      budget: { costLimit: 1.5, tokenLimit: 64000 },
      notifications: { muted: true },
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      autonomic: {
        maxIterations: number;
        askBeforeRiskyTools: boolean;
        systemPrompt: string | null;
        budget: { costLimit?: number; tokenLimit?: number } | null;
        notifications: { muted: boolean };
      };
    };
    expect(patched.autonomic.maxIterations).toBe(40);
    expect(patched.autonomic.askBeforeRiskyTools).toBe(false);
    expect(patched.autonomic.systemPrompt).toBe(
      "Track BTC & ETH spot prices using live web search; never rely on stale notes.",
    );
    expect(patched.autonomic.budget).toEqual({ costLimit: 1.5, tokenLimit: 64000 });
    expect(patched.autonomic.notifications).toEqual({ muted: true });

    // Re-read via GET to verify SQLite config JSON persistence
    const listRes = await req(app, "GET", "/api/autonomics");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      autonomics: Array<{
        id: string;
        maxIterations: number;
        askBeforeRiskyTools: boolean;
        systemPrompt: string | null;
        budget: { costLimit?: number; tokenLimit?: number } | null;
        notifications: { muted: boolean };
      }>;
    };
    const found = listBody.autonomics.find((a) => a.id === "crypto-bot");
    expect(found?.maxIterations).toBe(40);
    expect(found?.askBeforeRiskyTools).toBe(false);
    expect(found?.systemPrompt).toBe(
      "Track BTC & ETH spot prices using live web search; never rely on stale notes.",
    );
    expect(found?.budget).toEqual({ costLimit: 1.5, tokenLimit: 64000 });
    expect(found?.notifications).toEqual({ muted: true });

    // Unmute notifications without clobbering other fields
    const unmuteRes = await req(app, "PATCH", "/api/autonomics/crypto-bot", {
      notifications: { muted: false },
    });
    expect(unmuteRes.status).toBe(200);
    const unmuted = (await unmuteRes.json()) as {
      autonomic: { maxIterations: number; notifications: { muted: boolean } };
    };
    expect(unmuted.autonomic.maxIterations).toBe(40);
    expect(unmuted.autonomic.notifications).toEqual({ muted: false });
  });
});
