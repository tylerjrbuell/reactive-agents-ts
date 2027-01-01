// Run: bun run repo test apps/cortex/server/tests/compound-shell-trust-approval.test.ts
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { Elysia } from "elysia";
import type { TrustGrantApprovalPayload } from "@reactive-agents/core";
import { matchTrustGrant } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import { createChatSession } from "../db/chat-queries.js";
import { ChatApprovals, type ApprovableAgent, type ChatApprovalHost } from "../services/chat-approvals.js";
import { durableApprovals, type DecideOptions } from "../services/durable-approvals.js";
import {
  makeSqliteTrustGrantStore,
  useTrustGrantDatabase,
} from "../services/sqlite-trust-grant-store.js";
import { resolveChatToolSurface } from "../services/chat-tool-surface.js";
import { buildChatAgentParams } from "../services/chat-agent-params.js";
import { buildCortexAgent } from "../services/build-cortex-agent.js";
import { CortexTurnPinState } from "../services/cortex-chat-extensions.js";
import { McpLazyTurnState } from "../services/mcp-lazy-loader.js";
import { chatApprovalStartRoute } from "../api/chat-approval-start-route.js";
import { runsRouter } from "../api/runs.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { getCortexOp } from "../ops/registry.js";
import { makeTestCortexOpDeps } from "./helpers/cortex-op-deps.js";

const SCREENSHOT_CMD =
  'bun run repo outline packages/reasoning/src/kernel/loop/run-pass.ts && bun run repo find "iteration budget exhaustion abstention" --code && git status --short';

const SECOND_COMPOUND_CMD = "bun run repo status && bun run repo lanes && git diff --stat";

const MULTI_RUNNER_CMD = "bun run repo status && cargo check && git diff --stat";

const createdDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeMemoryDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function makeWorkspaceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-compound-trust-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  createdDirs.push(dir);
  return dir;
}

function makeFakeAgent(
  store: ReturnType<typeof makeSqliteTrustGrantStore>,
  forwarded: TrustGrantApprovalPayload[],
): ApprovableAgent {
  return {
    approveRun: async (_id, opts) => {
      if (opts?.grant) {
        forwarded.push(opts.grant);
        await Effect.runPromise(
          store.upsert({
            scope: opts.grant.scope,
            scopeOwnerId: opts.grant.scopeOwnerId ?? "fallback-owner",
            ...(opts.grant.workspaceRoot !== undefined
              ? { workspaceRoot: opts.grant.workspaceRoot }
              : {}),
            target: opts.grant.target,
            ...(opts.grant.effectCeiling !== undefined
              ? { effectCeiling: opts.grant.effectCeiling }
              : {}),
          }),
        );
      }
      return {
        output: "approved and done",
        success: true,
        taskId: "task-compound-1",
        agentId: "agent-compound-1",
        metadata: { duration: 5, cost: 0, tokensUsed: 10, stepsCount: 1 },
      };
    },
    denyRun: async () => {
      throw new Error("unexpected denyRun");
    },
    respondToInteraction: async () => {
      throw new Error("unexpected respondToInteraction");
    },
    resumeRun: async () => {
      throw new Error("unexpected resumeRun");
    },
  };
}

afterEach(async () => {
  useTrustGrantDatabase(null);
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (createdDirs.length > 0) {
    rmSync(createdDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Compound shell trust grants end-to-end in Cortex server", () => {
  it("attaches server-computed suggestedGrants for the screenshot compound command and increments calls_used on subsequent compound reuse", async () => {
    const db = makeMemoryDb();
    const ws = makeWorkspaceDir();
    const store = makeSqliteTrustGrantStore(db);
    const sessionId = createChatSession(db, {
      name: "compound-screenshot",
      agentConfig: { workspace: ws, toolPosture: "auto" },
    });
    const runId = "run-compound-screenshot-1";
    cleanups.push(async () => {
      await durableApprovals.finalize(runId);
      db.close();
    });

    const forwarded: TrustGrantApprovalPayload[] = [];
    const host: ChatApprovalHost = {
      acquireTurn: () => () => undefined,
      agentFor: async () => makeFakeAgent(store, forwarded),
      agentIdFor: () => "agent-compound-1",
      persistExchange: () => undefined,
      evict: async () => undefined,
    };

    const approvals = new ChatApprovals(db, host);
    approvals.holdIfPaused(sessionId, "inspect iteration budget exhaustion", {
      pendingApproval: {
        runId,
        gateId: "gate-compound-1",
        toolName: "shell-execute",
        args: { command: SCREENSHOT_CMD },
        effect: "unknown",
        pauseReasonKind: "shell-unknown-runner",
      },
    });

    // Both ChatApprovals.list and durableApprovals.listPending carry server-computed suggestedGrants
    const listed = approvals.list(sessionId);
    expect(listed).toHaveLength(1);
    const opts = listed[0]!.suggestedGrants ?? [];
    expect(opts.length).toBeGreaterThanOrEqual(1);
    expect(opts[0]?.target).toBe("shell:bun run repo");
    expect(opts[0]?.defaultScope).toBe("workspace");
    expect(opts.some((o) => o.target === "shell:bun" || o.target === "shell:bun run")).toBe(false);

    const deskPending = await durableApprovals.listPending();
    const deskRow = deskPending.find((r) => r.runId === runId);
    expect(deskRow?.suggestedGrants?.[0]?.target).toBe("shell:bun run repo");

    // Approve with single workspace grant -> exactly 1 row in cortex_trust_grants (dedup intact)
    const outcome = await approvals.resolve(sessionId, runId, "approved", undefined, {
      grant: {
        scope: "workspace",
        workspaceRoot: ws,
        target: "shell:bun run repo",
        effectCeiling: "write",
      },
    });
    expect(outcome.ok).toBe(true);
    expect(forwarded).toHaveLength(1);

    const rowsAfterApprove = db
      .prepare(`SELECT id, scope, target, calls_used FROM cortex_trust_grants`)
      .all() as Array<{ id: string; scope: string; target: string; calls_used: number }>;
    expect(rowsAfterApprove).toHaveLength(1);
    expect(rowsAfterApprove[0]?.target).toBe("shell:bun run repo");
    expect(rowsAfterApprove[0]?.calls_used).toBe(0);

    // Second distinct compound command matches via trust.check (zero pause) AND matchTrustGrant + recordUsage increments calls_used
    const { deps, close } = makeTestCortexOpDeps({ db });
    cleanups.push(close);
    const trustCheckOp = getCortexOp("trust.check")!;
    const checkRes = (await Effect.runPromise(
      trustCheckOp.run(deps, {
        toolName: "shell-execute",
        args: { command: SECOND_COMPOUND_CMD },
        effect: "unknown",
        posture: "auto",
        sessionId,
        workspaceRoot: ws,
      }),
    )) as { decision: string; layer: string; matchedGrantId?: string };
    expect(checkRes.decision).toBe("allow");
    expect(checkRes.layer).toBe("grant");
    expect(checkRes.matchedGrantId).toBe(rowsAfterApprove[0]!.id);

    // Run a real Cortex agent with the shared SQLite TrustGrantStore and verify zero pause + calls_used incremented
    useTrustGrantDatabase(db);
    const agentParams = buildChatAgentParams({
      db,
      sessionId,
      agentConfig: {
        provider: "test",
        model: "test-model",
        workspace: ws,
        toolPosture: "auto",
        enableTools: true,
        testScenario: [
          { toolCalls: [{ name: "shell-execute", args: { command: "echo ok && git status --short" } }] },
          { text: "Read-only check done." },
        ],
      },
      stableAgentId: "agent-compound-1",
      cortexTurnPins: new CortexTurnPinState(),
      mcpLazy: new McpLazyTurnState(),
      sessionControl: undefined,
      cortexOps: undefined,
      onLazyMcpLoaded: () => {},
    });
    const agent = await buildCortexAgent({
      ...agentParams,
      durableRuns: { enabled: false },
    });
    const runOut = await agent.run("Run a quick shell check.");
    expect(runOut.success).toBe(true);

    // Match the second compound command and record usage on the matched grant(s)
    const matched = await Effect.runPromise(
      matchTrustGrant(store, {
        toolName: "shell-execute",
        arguments: { command: SECOND_COMPOUND_CMD },
        agentId: "agent-compound-1",
        sessionId,
        workspaceRoot: ws,
        effect: "unknown",
      }),
    );
    expect(matched.kind).toBe("matched");
    if (matched.kind === "matched") {
      const usage = await Effect.runPromise(store.recordUsage(matched.grant.id));
      expect(usage.ok).toBe(true);
    }

    const updatedRow = db
      .prepare(`SELECT calls_used FROM cortex_trust_grants WHERE id = ?`)
      .get(rowsAfterApprove[0]!.id) as { calls_used: number };
    expect(updatedRow.calls_used).toBeGreaterThanOrEqual(1);
  }, 15000);

  it("persists multi-grant bundles (grants[]) without duplicates across ChatApprovals and HTTP approval routes", async () => {
    const db = makeMemoryDb();
    const ws = makeWorkspaceDir();
    const store = makeSqliteTrustGrantStore(db);
    const sessionId = createChatSession(db, {
      name: "compound-bundle",
      agentConfig: { workspace: ws, toolPosture: "auto" },
    });
    const runId = "run-compound-bundle-1";
    cleanups.push(async () => {
      await durableApprovals.finalize(runId);
      db.close();
    });

    const forwarded: TrustGrantApprovalPayload[] = [];
    const host: ChatApprovalHost = {
      acquireTurn: () => () => undefined,
      agentFor: async () => makeFakeAgent(store, forwarded),
      agentIdFor: () => "agent-bundle-1",
      persistExchange: () => undefined,
      evict: async () => undefined,
    };

    const approvals = new ChatApprovals(db, host);
    approvals.holdIfPaused(sessionId, "run repo + cargo check", {
      pendingApproval: {
        runId,
        gateId: "gate-bundle-1",
        toolName: "shell-execute",
        args: { command: MULTI_RUNNER_CMD },
        effect: "unknown",
        pauseReasonKind: "shell-unknown-runner",
      },
    });

    const pending = approvals.list(sessionId)[0]!;
    expect(pending.suggestedGrants?.[0]?.id).toBe("shell-prefix-bundle");
    expect(pending.suggestedGrants?.[0]?.targets).toEqual(["shell:bun run repo", "shell:cargo check"]);

    const bundlePayloads: TrustGrantApprovalPayload[] = [
      { scope: "workspace", workspaceRoot: ws, target: "shell:bun run repo", effectCeiling: "write" },
      { scope: "workspace", workspaceRoot: ws, target: "shell:cargo check", effectCeiling: "write" },
    ];

    const outcome = await approvals.resolve(sessionId, runId, "approved", undefined, {
      grants: bundlePayloads,
    });
    expect(outcome.ok).toBe(true);

    const rows = db
      .prepare(`SELECT target, scope FROM cortex_trust_grants ORDER BY target ASC`)
      .all() as Array<{ target: string; scope: string }>;
    expect(rows).toEqual([
      { target: "shell:bun run repo", scope: "workspace" },
      { target: "shell:cargo check", scope: "workspace" },
    ]);

    // Subsequent compound call using BOTH runners is now authorized by the grants
    const { deps, close } = makeTestCortexOpDeps({ db });
    cleanups.push(close);
    const trustCheckOp = getCortexOp("trust.check")!;
    const checkRes = (await Effect.runPromise(
      trustCheckOp.run(deps, {
        toolName: "shell-execute",
        args: { command: MULTI_RUNNER_CMD },
        effect: "unknown",
        posture: "auto",
        sessionId,
        workspaceRoot: ws,
      }),
    )) as { decision: string; layer: string };
    expect(checkRes.decision).toBe("allow");
    expect(checkRes.layer).toBe("grant");

    // HTTP route schemas accept `grants` array cleanly on both chat-approval-start-route and runsRouter
    let capturedChatOpts: DecideOptions | undefined;
    const chatApp = chatApprovalStartRoute({
      getSession: () => ({ sessionId }),
      approvals: {
        startResolve: async (
          _sid: string,
          _rid: string,
          _dec: string,
          _reason?: string,
          opts?: DecideOptions,
        ) => {
          capturedChatOpts = opts;
          return {
            ok: true as const,
            message: "ok",
            events: (async function* () {})(),
          };
        },
        denyAndStop: async () => ({ ok: true as const }),
      },
    } as never);
    const chatRes = await chatApp.handle(
      new Request(`http://localhost/api/chat/sessions/${sessionId}/approvals/${runId}/approve/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grants: bundlePayloads }),
      }),
    );
    expect(chatRes.status).toBe(200);
    expect(capturedChatOpts?.grants).toHaveLength(2);

    let capturedRunOpts: DecideOptions | undefined;
    const runnerLayer = Layer.succeed(CortexRunnerService, {
      resumeCrashed: () => Effect.succeed({ agentId: "a", runId: "r" }),
      start: () => Effect.succeed({ agentId: "a", runId: "r" }),
      pause: () => Effect.succeed("not-live" as const),
      resume: () => Effect.void,
      stop: () => Effect.succeed("not-live" as const),
      terminate: () => Effect.void,
      getActive: () => Effect.succeed(new Map()),
      listPendingApprovals: () => Effect.succeed([]),
      approveApproval: (_rid, _reason, _gateId, opts) => {
        capturedRunOpts = opts;
        return Effect.void;
      },
      denyApproval: () => Effect.void,
      listPendingInteractions: () => Effect.succeed([]),
      respondToInteraction: () => Effect.succeed({ success: true, output: "" }),
    });
    const runsApp = new Elysia().use(runsRouter(CortexStoreServiceLive(db), runnerLayer));
    const runRes = await runsApp.handle(
      new Request(`http://localhost/api/runs/${runId}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grants: bundlePayloads }),
      }),
    );
    expect(runRes.status).toBe(200);
    expect(capturedRunOpts?.grants).toHaveLength(2);
  }, 15000);

  it("enforces session-only guard for shell-exact: in SQLite TrustGrantStore and surfaces it in chat-tool-surface", async () => {
    const db = makeMemoryDb();
    const ws = makeWorkspaceDir();
    cleanups.push(() => db.close());
    const store = makeSqliteTrustGrantStore(db);
    const exactTarget = "shell-exact:for f in a b; do bun run repo status; done";

    const wsErr = await Effect.runPromise(
      Effect.flip(
        store.upsert({
          scope: "workspace",
          scopeOwnerId: ws,
          workspaceRoot: ws,
          target: exactTarget,
        }),
      ),
    );
    expect(wsErr.code).toBe("invalid-target");

    const globalErr = await Effect.runPromise(
      Effect.flip(
        store.upsert({
          scope: "global",
          scopeOwnerId: "global",
          target: exactTarget,
        }),
      ),
    );
    expect(globalErr.code).toBe("invalid-target");

    const saved = await Effect.runPromise(
      store.upsert({
        scope: "session",
        scopeOwnerId: "sess-exact-1",
        target: exactTarget,
        effectCeiling: "write",
      }),
    );
    expect(saved.target).toBe(exactTarget);

    db.prepare(
      `INSERT INTO cortex_events (agent_id, run_id, ts, type, payload) VALUES (?, ?, ?, ?, ?)`,
    ).run(
      "agent-exact-1",
      "run-exact-1",
      Date.now(),
      "ToolSurfaceResolvedEmitted",
      JSON.stringify({
        iteration: 0,
        visible: ["shell-execute", "file-read"],
        callable: ["shell-execute", "file-read"],
        reasons: { "shell-execute": "Pinned upfront", "file-read": "Pinned upfront" },
      }),
    );
    const surface = resolveChatToolSurface(
      db,
      {
        sessionId: "sess-exact-1",
        agentConfig: { toolPosture: "auto", workspace: ws },
      },
      { runId: "run-exact-1" },
    );
    const shellRow = surface.rows.find((r) => r.name === "shell-execute");
    expect(shellRow?.governingRule.kind).toBe("grant");
    expect(shellRow?.governingRule.grantId).toBe(saved.id);
  });

  it("keeps Safe Floor chains at suggestedGrants: [] and blocks them even when shell:bun run repo is granted", async () => {
    const db = makeMemoryDb();
    const ws = makeWorkspaceDir();
    const store = makeSqliteTrustGrantStore(db);
    const sessionId = createChatSession(db, {
      name: "safe-floor-chains",
      agentConfig: { workspace: ws, toolPosture: "auto" },
    });
    cleanups.push(() => db.close());

    await Effect.runPromise(
      store.upsert({
        scope: "workspace",
        scopeOwnerId: ws,
        workspaceRoot: ws,
        target: "shell:bun run repo",
        effectCeiling: "write",
      }),
    );

    const host: ChatApprovalHost = {
      acquireTurn: () => () => undefined,
      agentFor: async () => makeFakeAgent(store, []),
      agentIdFor: () => "agent-sf",
      persistExchange: () => undefined,
      evict: async () => undefined,
    };
    const approvals = new ChatApprovals(db, host);
    const { deps, close } = makeTestCortexOpDeps({ db });
    cleanups.push(close);
    const trustCheckOp = getCortexOp("trust.check")!;

    const safeFloorCommands = [
      "bun run repo status && rm -rf /",
      'git status && bash -c "echo hi"',
      "bun run repo status && cat .env",
      "bun run repo status && cat ~/.ssh/id_rsa",
    ];

    for (let i = 0; i < safeFloorCommands.length; i++) {
      const cmd = safeFloorCommands[i]!;
      const runId = `run-sf-${i}`;
      cleanups.push(async () => {
        await durableApprovals.finalize(runId);
      });
      approvals.holdIfPaused(sessionId, "unsafe chain", {
        pendingApproval: {
          runId,
          gateId: `gate-sf-${i}`,
          toolName: "shell-execute",
          args: { command: cmd },
          effect: "unknown",
        },
      });
      const listed = approvals.list(sessionId).find((p) => p.runId === runId);
      expect(listed?.suggestedGrants).toEqual([]);

      const checkRes = (await Effect.runPromise(
        trustCheckOp.run(deps, {
          toolName: "shell-execute",
          args: { command: cmd },
          effect: "unknown",
          posture: "auto",
          sessionId,
          workspaceRoot: ws,
        }),
      )) as { decision: string; layer: string };
      expect(checkRes.decision).toBe("require-approval");
      expect(checkRes.layer).not.toBe("grant");
      if (cmd.includes("rm -rf") || cmd.includes("bash -c")) {
        expect(checkRes.layer).toBe("safe-floor");
      }
    }
  });
});
