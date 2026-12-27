// Run: bun run repo test apps/cortex/server/tests/trust-grants-wave-b.test.ts
import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect, Layer, Option } from "effect";
import {
  computeMCPAnnotationsHash,
  type TrustGrantApprovalPayload,
  type TrustGrantId,
} from "@reactive-agents/core";
import { applySchema } from "../db/schema.js";
import {
  insertMcpServer,
  listCachedToolsForServer,
  replaceMcpCachedTools,
} from "../db/mcp-queries.js";
import { buildToolCatalog } from "../services/tool-catalog.js";
import { makeSqliteTrustGrantStore } from "../services/sqlite-trust-grant-store.js";
import { getCortexOp, listCortexOps } from "../ops/registry.js";
import type { CortexOpDeps } from "../ops/types.js";
import { chatToolParams } from "../services/chat-tool-params.js";
import { chatApprovalStartRoute } from "../api/chat-approval-start-route.js";
import { runsRouter } from "../api/runs.js";
import { trustRouter } from "../api/trust.js";
import { CortexStoreServiceLive } from "../services/store-service.js";
import { CortexRunnerService } from "../services/runner-service.js";
import { tmpDbPath, rmDbFiles } from "./helpers/tmp-db.js";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const createdDbs: string[] = [];
const createdDirs: string[] = [];

function makeMemoryDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-trust-wave-b-"));
  createdDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const p of createdDbs) rmDbFiles(p);
  for (const d of createdDirs) rmSync(d, { recursive: true, force: true });
});

describe("Wave B SQLite schema & annotations_json migration", () => {
  it("creates cortex_trust_grants table and migrates legacy cortex_mcp_cached_tools to add annotations_json", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE cortex_mcp_servers (
        server_id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_status TEXT,
        last_error TEXT,
        last_checked_at INTEGER
      );
      CREATE TABLE cortex_mcp_cached_tools (
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        description TEXT,
        input_schema_json TEXT,
        PRIMARY KEY (server_id, tool_name)
      );
    `);

    applySchema(db);

    const grantTable = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='cortex_trust_grants'`)
      .get() as { name: string } | null;
    expect(grantTable?.name).toBe("cortex_trust_grants");

    const cols = db
      .prepare(`PRAGMA table_info(cortex_mcp_cached_tools)`)
      .all() as Array<{ name: string }>;
    expect(cols.some((c) => c.name === "annotations_json")).toBe(true);
    db.close();
  }, 15000);
});

describe("SQLite TrustGrantStore", () => {
  it("persists grants across DB reopen, deduplicates on (scope, owner, workspace, target), and revives revoked/expired grants", async () => {
    const dbPath = tmpDbPath("trust-grants-persist");
    createdDbs.push(dbPath);
    const wsA = makeTempDir();

    const db1 = new Database(dbPath, { create: true });
    applySchema(db1);
    const store1 = makeSqliteTrustGrantStore(db1);

    const g1 = await Effect.runPromise(
      store1.upsert(
        {
          scope: "workspace",
          scopeOwnerId: "ws-owner",
          workspaceRoot: wsA,
          target: "shell:bun test",
          maxCalls: 2,
          ttlMs: 60_000,
          reason: "Run test suite",
        },
        1_000,
      ),
    );
    expect(g1.callsUsed).toBe(0);
    expect(g1.expiresAt).toBe(61_000);

    // Dedup upsert updates metadata without duplicating row
    const g1Updated = await Effect.runPromise(
      store1.upsert(
        {
          scope: "workspace",
          scopeOwnerId: "ws-owner",
          workspaceRoot: wsA,
          target: "shell:bun test",
          maxCalls: 5,
        },
        2_000,
      ),
    );
    expect(g1Updated.id).toBe(g1.id);
    expect(g1Updated.maxCalls).toBe(5);
    db1.close();

    // Re-open DB and confirm persistence + atomic usage counters + exhaustion + revive
    const db2 = new Database(dbPath);
    const store2 = makeSqliteTrustGrantStore(db2);
    const loaded = await Effect.runPromise(store2.get(g1.id));
    expect(Option.isSome(loaded)).toBe(true);
    expect(Option.getOrThrow(loaded).maxCalls).toBe(5);

    const u1 = await Effect.runPromise(store2.recordUsage(g1.id, 0.01, 3_000));
    expect(u1.ok).toBe(true);
    if (u1.ok) {
      expect(u1.grant.callsUsed).toBe(1);
      expect(u1.grant.costUsed).toBe(0.01);
    }

    // TTL expiry blocks recordUsage
    const expired = await Effect.runPromise(store2.recordUsage(g1.id, 0, 70_000));
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.reason).toBe("ttl");

    // Revoke returns true once, false second time
    const rev1 = await Effect.runPromise(store2.revoke(g1.id, "operator revoked", 71_000));
    const rev2 = await Effect.runPromise(store2.revoke(g1.id, "again", 72_000));
    expect(rev1).toBe(true);
    expect(rev2).toBe(false);

    // Revive resets callsUsed/costUsed and clears revokedAt
    const revived = await Effect.runPromise(
      store2.upsert(
        {
          scope: "workspace",
          scopeOwnerId: "ws-owner",
          workspaceRoot: wsA,
          target: "shell:bun test",
          ttlMs: 120_000,
        },
        80_000,
      ),
    );
    expect(revived.id).toBe(g1.id);
    expect(revived.revokedAt).toBeUndefined();
    expect(revived.callsUsed).toBe(0);
    expect(revived.costUsed).toBe(0);
    expect(revived.expiresAt).toBe(200_000);
    db2.close();
  }, 15000);

  it("rejects bare shell interpreter prefixes and isolates grants by workspaceRoot", async () => {
    const db = makeMemoryDb();
    const store = makeSqliteTrustGrantStore(db);
    const wsA = makeTempDir();
    const wsB = makeTempDir();

    const err = await Effect.runPromise(
      store
        .upsert({
          scope: "global",
          scopeOwnerId: "global",
          target: "shell:bash",
        })
        .pipe(Effect.flip),
    );
    expect(err._tag).toBe("TrustGrantError");
    expect(err.code).toBe("invalid-target");

    await Effect.runPromise(
      store.upsert({
        scope: "workspace",
        scopeOwnerId: "ws",
        workspaceRoot: wsA,
        target: "path:file-write:src/**",
      }),
    );

    const listA = await Effect.runPromise(store.list({ workspaceRoot: wsA }));
    const listB = await Effect.runPromise(store.list({ workspaceRoot: wsB }));
    expect(listA).toHaveLength(1);
    expect(listB).toHaveLength(0);
    db.close();
  }, 15000);
});

describe("MCP annotations_json caching & classifyMCPToolMutation in buildToolCatalog", () => {
  it("stores annotations_json and classifies MCP tools using trustMode + annotations floor", () => {
    const db = makeMemoryDb();
    insertMcpServer(db, "srv-docs", {
      name: "docs",
      transport: "streamable-http",
      endpoint: "http://127.0.0.1:9999/mcp",
      trustMode: "trust-hints",
    });

    replaceMcpCachedTools(db, "srv-docs", [
      {
        toolName: "docs/search",
        description: "Search docs",
        annotations: { readOnlyHint: true },
      },
      {
        toolName: "docs/delete_page",
        description: "Delete a page",
        annotations: { destructiveHint: true, readOnlyHint: false },
      },
      {
        toolName: "docs/mystery",
        description: "Unannotated tool",
      },
    ]);

    const cached = listCachedToolsForServer(db, "srv-docs");
    expect(cached.find((t) => t.tool_name === "docs/search")?.annotations_json).toContain("readOnlyHint");

    const catalog = buildToolCatalog(db).filter((e) => e.serverId === "srv-docs");
    expect(catalog.find((e) => e.name === "docs/search")?.effect).toBe("read");
    expect(catalog.find((e) => e.name === "docs/delete_page")?.effect).toBe("destructive");
    expect(catalog.find((e) => e.name === "docs/mystery")?.effect).toBe("unknown");
    db.close();
  }, 15000);
});

describe("trust.* CortexOps & /api/trust routes", () => {
  function makeStubDeps(db: Database): CortexOpDeps {
    return {
      db,
      gateway: {} as CortexOpDeps["gateway"],
      storeLayer: CortexStoreServiceLive(db),
      runnerLayer: Layer.empty as unknown as CortexOpDeps["runnerLayer"],
      runCauseReader: (() => null) as unknown as CortexOpDeps["runCauseReader"],
      inboxOpts: {} as CortexOpDeps["inboxOpts"],
      providerKeys: {} as CortexOpDeps["providerKeys"],
      ollamaEndpoint: {} as CortexOpDeps["ollamaEndpoint"],
    };
  }

  it("registers trust.list, trust.grant, trust.revoke, and trust.check ops and detects rug-pull / match", async () => {
    const db = makeMemoryDb();
    const deps = makeStubDeps(db);

    const trustOps = listCortexOps({ noun: "trust" }).map((o) => o.id).sort();
    expect(trustOps).toEqual([
      "trust.check",
      "trust.grant",
      "trust.list",
      "trust.revoke",
      "trust.workspace.check",
      "trust.workspace.grant",
      "trust.workspace.list",
      "trust.workspace.revoke",
    ]);

    const grantOp = getCortexOp("trust.grant")!;
    const listOp = getCortexOp("trust.list")!;
    const checkOp = getCortexOp("trust.check")!;
    const revokeOp = getCortexOp("trust.revoke")!;

    const origHash = computeMCPAnnotationsHash({ readOnlyHint: true }, "read");
    const created = (await Effect.runPromise(
      grantOp.run(deps, {
        scope: "global",
        scopeOwnerId: "global",
        target: "mcp:docs:search",
        effectCeiling: "read",
        annotationsHash: origHash,
        mcpTrustMode: "trust-hints",
      }),
    )) as { grant: { id: string } };
    expect(created.grant.id).toBeTruthy();

    const listed = (await Effect.runPromise(listOp.run(deps, {}))) as { grants: Array<{ id: string }> };
    expect(listed.grants.map((g) => g.id)).toContain(created.grant.id);

    // Matching call with same annotations -> allow
    const allowed = (await Effect.runPromise(
      checkOp.run(deps, {
        toolName: "docs/search",
        args: { query: "trust" },
        effect: "read",
        annotations: { readOnlyHint: true },
        posture: "auto",
      }),
    )) as { decision: string; matchedGrantId?: string };
    expect(allowed.decision).toBe("allow");
    expect(allowed.matchedGrantId).toBe(created.grant.id);

    // Rug-pull: server changes annotations to destructiveHint: true -> pause with mcp-annotations-changed
    const rugPull = (await Effect.runPromise(
      checkOp.run(deps, {
        toolName: "docs/search",
        args: { query: "trust" },
        effect: "read",
        annotations: { destructiveHint: true },
        posture: "auto",
      }),
    )) as { decision: string; pauseReasonKind?: string };
    expect(rugPull.decision).toBe("require-approval");
    expect(rugPull.pauseReasonKind).toBe("mcp-annotations-changed");

    // Revoke
    const revoked = (await Effect.runPromise(
      revokeOp.run(deps, { id: created.grant.id, reason: "cleanup" }),
    )) as { revoked: boolean };
    expect(revoked.revoked).toBe(true);

    // HTTP router delegates cleanly to the exact same ops
    const app = trustRouter(deps);
    const res = await app.handle(new Request("http://localhost/api/trust/grants?includeRevoked=true"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { grants: Array<{ id: string; revokedAt?: number }> };
    expect(body.grants.find((g) => g.id === created.grant.id)?.revokedAt).toBeDefined();
    db.close();
  }, 15000);
});

describe("Approve routes with optional TrustGrant payload & batch item decisions", () => {
  it("forwards grant and batchItemDecisions through chat approval start route and runs approve route", async () => {
    const grantPayload: TrustGrantApprovalPayload = {
      scope: "session",
      scopeOwnerId: "s1",
      target: "mcp:docs:*",
      effectCeiling: "read",
      ttlMs: 1_800_000,
    };
    const batchItemDecisions = {
      g1: { approve: true },
      g2: { approve: false, reason: "skip second" },
    };

    const chatCalls: Array<Record<string, unknown>> = [];
    const fakeSvc = {
      getSession: (id: string) => (id === "s1" ? { sessionId: "s1" } : null),
      approvals: {
        startResolve: async (
          sessionId: string,
          runId: string,
          decision: string,
          reason?: string,
          opts?: { grant?: TrustGrantApprovalPayload; batchItemDecisions?: Record<string, { approve: boolean; reason?: string }> },
        ) => {
          chatCalls.push({ sessionId, runId, decision, reason, opts });
          async function* empty() {}
          return { ok: true as const, message: "ok", events: empty() };
        },
        denyAndStop: async () => ({ ok: true as const }),
      },
    };
    const chatApp = chatApprovalStartRoute(fakeSvc as never);
    const chatRes = await chatApp.handle(
      new Request("http://localhost/api/chat/sessions/s1/approvals/r1/approve/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Allow docs reads",
          grant: grantPayload,
          batchItemDecisions,
        }),
      }),
    );
    expect(chatRes.status).toBe(200);
    expect(chatCalls).toHaveLength(1);
    expect(chatCalls[0]?.opts).toEqual({ grant: grantPayload, batchItemDecisions });

    const db = makeMemoryDb();
    const runnerCalls: Array<Record<string, unknown>> = [];
    const runnerStub = Layer.succeed(CortexRunnerService, {
      start: () => Effect.die("unused"),
      resumeCrashed: () => Effect.die("unused"),
      pause: () => Effect.die("unused"),
      resume: () => Effect.die("unused"),
      stop: () => Effect.die("unused"),
      terminate: () => Effect.die("unused"),
      getActive: () => Effect.succeed(new Map()),
      onRunSettled: () => Effect.succeed(() => undefined),
      listPendingApprovals: () => Effect.succeed([]),
      approveApproval: (runId, reason, gateId, opts) => {
        runnerCalls.push({ runId: String(runId), reason, gateId, opts });
        return Effect.void;
      },
      denyApproval: () => Effect.void,
      listPendingInteractions: () => Effect.succeed([]),
      respondToInteraction: () => Effect.succeed({ success: true, output: "" }),
    });
    const runsApp = runsRouter(CortexStoreServiceLive(db), runnerStub);
    const runRes = await runsApp.handle(
      new Request("http://localhost/api/runs/r2/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gateId: "g1",
          grant: grantPayload,
          batchItemDecisions,
        }),
      }),
    );
    expect(runRes.status).toBe(200);
    expect(runnerCalls).toHaveLength(1);
    expect(runnerCalls[0]?.opts).toEqual({ grant: grantPayload, batchItemDecisions });
    db.close();
  }, 15000);
});

describe("Regular Chat auto-posture dynamicSubAgents enablement", () => {
  it("enables dynamicSubAgents by default under auto and answer-for-me, disables under read-only and explicit opt-out", () => {
    const autoParams = chatToolParams({ toolPosture: "auto" }, true, []);
    expect(autoParams.dynamicSubAgents?.enabled).toBe(true);

    const afmParams = chatToolParams({ toolPosture: "answer-for-me" }, true, []);
    expect(afmParams.dynamicSubAgents?.enabled).toBe(true);

    const roParams = chatToolParams({ toolPosture: "read-only" }, true, []);
    expect(roParams.dynamicSubAgents).toBeUndefined();

    const optedOut = chatToolParams(
      { toolPosture: "auto", dynamicSubAgents: { enabled: false } },
      true,
      [],
    );
    expect(optedOut.dynamicSubAgents).toBeUndefined();

    const explicitDefault = chatToolParams({ toolPosture: "explicit" }, true, []);
    expect(explicitDefault.dynamicSubAgents).toBeUndefined();
  }, 15000);
});
