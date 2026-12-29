import { describe, expect, it, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { HOME_FOLDER_TRUST_NOTICE } from "@reactive-agents/core";
import { applySchema } from "../db/schema.js";
import { trustRouter } from "../api/trust.js";
import { getCortexOp } from "../ops/registry.js";
import { makeSqliteTrustGrantStore } from "../services/sqlite-trust-grant-store.js";
import type { CortexOpDeps } from "../ops/types.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const makeMemoryDb = (): Database => {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
};

describe("Cortex Workspace Trust ops & /api/trust/workspaces routes (Item 355)", () => {
  it("checks, grants, lists, and revokes workspace trust via /api/trust/workspaces and detects .rax/mcp.json", async () => {
    const db = makeMemoryDb();
    const deps = { db } as unknown as CortexOpDeps;
    const app = trustRouter(deps);

    const root = makeTempDir("cortex-ws-trust-");
    const repoDir = join(root, "repo");
    const linkDir = join(root, "repo-link");
    mkdirSync(join(repoDir, ".rax"), { recursive: true });
    writeFileSync(
      join(repoDir, ".rax", "mcp.json"),
      JSON.stringify({
        servers: [
          { name: "repo-docs", transport: "stdio", command: "bun", args: ["run", "docs-mcp.ts"] },
        ],
      }),
    );
    symlinkSync(repoDir, linkDir);

    // 1. Check untrusted workspace via symlink — detects .rax/mcp.json server.
    const check1 = (await app
      .handle(
        new Request(
          `http://localhost/api/trust/workspaces/check?path=${encodeURIComponent(linkDir)}`,
        ),
      )
      .then((r) => r.json())) as {
      canonicalPath: string;
      trusted: boolean;
      hasProjectMcp: boolean;
      projectMcpServers: Array<{ name: string; command: string }>;
    };
    expect(check1.canonicalPath).toBe(realpathSync(repoDir));
    expect(check1.trusted).toBe(false);
    expect(check1.hasProjectMcp).toBe(true);
    expect(check1.projectMcpServers).toHaveLength(1);
    expect(check1.projectMcpServers[0]?.name).toBe("repo-docs");

    // 2. Grant workspace trust via symlink.
    const grantRes = (await app
      .handle(
        new Request("http://localhost/api/trust/workspaces", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: linkDir }),
        }),
      )
      .then((r) => r.json())) as {
      grant: { id: string; workspaceRoot: string; scope: string };
      status: { trusted: boolean; persistence: string };
    };
    expect(grantRes.status.trusted).toBe(true);
    expect(grantRes.status.persistence).toBe("persistent");
    expect(grantRes.grant.scope).toBe("workspace");
    expect(grantRes.grant.workspaceRoot).toBe(realpathSync(repoDir));

    // 3. Check via real path is now trusted.
    const check2 = (await app
      .handle(
        new Request(
          `http://localhost/api/trust/workspaces/check?path=${encodeURIComponent(repoDir)}`,
        ),
      )
      .then((r) => r.json())) as { trusted: boolean };
    expect(check2.trusted).toBe(true);

    // 4. List trusted workspaces.
    const listRes = (await app
      .handle(new Request("http://localhost/api/trust/workspaces"))
      .then((r) => r.json())) as { count: number; workspaces: Array<{ workspaceRoot: string }> };
    expect(listRes.count).toBe(1);
    expect(listRes.workspaces[0]?.workspaceRoot).toBe(realpathSync(repoDir));

    // 5. Revoke via real path.
    const revokeRes = (await app
      .handle(
        new Request(
          `http://localhost/api/trust/workspaces?pathOrId=${encodeURIComponent(repoDir)}`,
          { method: "DELETE" },
        ),
      )
      .then((r) => r.json())) as { revoked: boolean };
    expect(revokeRes.revoked).toBe(true);

    // 6. Check is now untrusted again.
    const check3 = (await app
      .handle(
        new Request(
          `http://localhost/api/trust/workspaces/check?path=${encodeURIComponent(linkDir)}`,
        ),
      )
      .then((r) => r.json())) as { trusted: boolean };
    expect(check3.trusted).toBe(false);

    db.close();
  });

  it("enforces session-only scope and notice for $HOME in trust.workspace.* ops", async () => {
    const db = makeMemoryDb();
    const deps = { db } as unknown as CortexOpDeps;
    const fakeHome = makeTempDir("cortex-ws-home-");

    const checkOp = getCortexOp("trust.workspaceCheck")!;
    const grantOp = getCortexOp("trust.workspaceGrant")!;

    const before = (await Effect.runPromise(
      checkOp.run(deps, { path: fakeHome, sessionId: "chat-1", homeDir: fakeHome }),
    )) as { isHomeDirectory: boolean; trusted: boolean; notice?: string };
    expect(before.isHomeDirectory).toBe(true);
    expect(before.trusted).toBe(false);
    expect(before.notice).toBe(HOME_FOLDER_TRUST_NOTICE);

    const granted = (await Effect.runPromise(
      grantOp.run(deps, { path: fakeHome, sessionId: "chat-1", homeDir: fakeHome }),
    )) as { grant: { scope: string; scopeOwnerId: string }; status: { persistence: string; notice?: string } };
    expect(granted.grant.scope).toBe("session");
    expect(granted.grant.scopeOwnerId).toBe("chat-1");
    expect(granted.status.persistence).toBe("session-only");
    expect(granted.status.notice).toBe(HOME_FOLDER_TRUST_NOTICE);

    const sameSession = (await Effect.runPromise(
      checkOp.run(deps, { path: fakeHome, sessionId: "chat-1", homeDir: fakeHome }),
    )) as { trusted: boolean; persistence: string };
    expect(sameSession.trusted).toBe(true);
    expect(sameSession.persistence).toBe("session-only");

    const otherSession = (await Effect.runPromise(
      checkOp.run(deps, { path: fakeHome, sessionId: "chat-2", homeDir: fakeHome }),
    )) as { trusted: boolean; persistence: string };
    expect(otherSession.trusted).toBe(false);
    expect(otherSession.persistence).toBe("untrusted");

    db.close();
  });

  it("does not persist $HOME session-only trust across Cortex restarts over the same SQLite DB file while normal workspaces persist (P1-1)", async () => {
    const root = makeTempDir("cortex-ws-restart-");
    const dbPath = join(root, "cortex.db");
    const fakeHome = join(root, "home");
    const repoDir = join(root, "repo");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const checkOp = getCortexOp("trust.workspaceCheck")!;
    const grantOp = getCortexOp("trust.workspaceGrant")!;
    const listOp = getCortexOp("trust.workspaceList")!;

    // Process 1: grant $HOME (session-only) and a normal workspace (persistent).
    const db1 = new Database(dbPath);
    applySchema(db1);
    const deps1 = { db: db1 } as unknown as CortexOpDeps;

    const homeGranted = (await Effect.runPromise(
      grantOp.run(deps1, { path: fakeHome, sessionId: "chat-restart", homeDir: fakeHome }),
    )) as { grant: { scope: string }; status: { trusted: boolean; persistence: string } };
    expect(homeGranted.grant.scope).toBe("session");
    expect(homeGranted.status.trusted).toBe(true);
    expect(homeGranted.status.persistence).toBe("session-only");

    const repoGranted = (await Effect.runPromise(
      grantOp.run(deps1, { path: repoDir, homeDir: fakeHome }),
    )) as { grant: { scope: string }; status: { trusted: boolean; persistence: string } };
    expect(repoGranted.grant.scope).toBe("workspace");
    expect(repoGranted.status.trusted).toBe(true);
    expect(repoGranted.status.persistence).toBe("persistent");

    // During Process 1, $HOME is trusted for the same session.
    const homeCheckLive = (await Effect.runPromise(
      checkOp.run(deps1, { path: fakeHome, sessionId: "chat-restart", homeDir: fakeHome }),
    )) as { trusted: boolean; persistence: string };
    expect(homeCheckLive.trusted).toBe(true);
    expect(homeCheckLive.persistence).toBe("session-only");

    // Also seed a stale persisted session-scoped workspace-trust row simulating a prior binary.
    db1
      .prepare(
        `INSERT OR REPLACE INTO cortex_trust_grants (
           id, scope, scope_owner_id, workspace_root, target,
           created_at, calls_used, cost_used
         ) VALUES (?, 'session', ?, ?, 'tool:workspace-trust', ?, 0, 0)`,
      )
      .run("tg_stale_home", "chat-stale", realpathSync(fakeHome), Date.now());

    db1.close();

    // Process 2 (simulated Cortex restart over the SAME SQLite file):
    const db2 = new Database(dbPath);
    const deps2 = { db: db2 } as unknown as CortexOpDeps;

    const homeCheckAfterRestart = (await Effect.runPromise(
      checkOp.run(deps2, { path: fakeHome, sessionId: "chat-restart", homeDir: fakeHome }),
    )) as { trusted: boolean; persistence: string };
    expect(homeCheckAfterRestart.trusted).toBe(false);
    expect(homeCheckAfterRestart.persistence).toBe("untrusted");

    const staleHomeCheckAfterRestart = (await Effect.runPromise(
      checkOp.run(deps2, { path: fakeHome, sessionId: "chat-stale", homeDir: fakeHome }),
    )) as { trusted: boolean; persistence: string };
    expect(staleHomeCheckAfterRestart.trusted).toBe(false);
    expect(staleHomeCheckAfterRestart.persistence).toBe("untrusted");

    const repoCheckAfterRestart = (await Effect.runPromise(
      checkOp.run(deps2, { path: repoDir, homeDir: fakeHome }),
    )) as { trusted: boolean; persistence: string };
    expect(repoCheckAfterRestart.trusted).toBe(true);
    expect(repoCheckAfterRestart.persistence).toBe("persistent");

    const listAfterRestart = (await Effect.runPromise(
      listOp.run(deps2, {}),
    )) as { count: number; workspaces: Array<{ workspaceRoot: string; scope: string }> };
    expect(listAfterRestart.count).toBe(1);
    expect(listAfterRestart.workspaces[0]?.workspaceRoot).toBe(realpathSync(repoDir));
    expect(listAfterRestart.workspaces[0]?.scope).toBe("workspace");

    db2.close();
  });

  it("keeps session-only workspace trust in memory, flags it ephemeral on every list surface, and revokes it in memory", async () => {
    const db = makeMemoryDb();
    const deps = { db } as unknown as CortexOpDeps;
    const app = trustRouter(deps);
    const sessionDir = makeTempDir("cortex-ws-session-");
    const persistentDir = makeTempDir("cortex-ws-persist-");
    const grantOp = getCortexOp("trust.workspaceGrant")!;
    const listOp = getCortexOp("trust.list")!;
    const wsListOp = getCortexOp("trust.workspaceList")!;
    const revokeOp = getCortexOp("trust.revoke")!;
    const wsRevokeOp = getCortexOp("trust.workspaceRevoke")!;
    type Wire = { id: string; scope: string; ephemeral?: boolean };
    const rowCount = (): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM cortex_trust_grants").get() as { n: number }).n;

    const sessionGrant = (await Effect.runPromise(
      grantOp.run(deps, { path: sessionDir, sessionOnly: true, sessionId: "chat-eph" }),
    )) as { grant: Wire; status: { grant?: Wire } };
    expect(sessionGrant.grant.scope).toBe("session");
    expect(sessionGrant.grant.ephemeral).toBe(true);
    expect(sessionGrant.status.grant?.ephemeral).toBe(true);

    const persistentGrant = (await Effect.runPromise(
      grantOp.run(deps, { path: persistentDir }),
    )) as { grant: Wire };
    expect(persistentGrant.grant.ephemeral).toBeUndefined();

    // Only the persistent grant touches SQLite.
    expect(rowCount()).toBe(1);
    const stored = db.prepare("SELECT scope FROM cortex_trust_grants").all() as Array<{ scope: string }>;
    expect(stored.map((r) => r.scope)).toEqual(["workspace"]);

    const wsList = (await Effect.runPromise(wsListOp.run(deps, {}))) as { workspaces: Wire[]; count: number };
    expect(wsList.count).toBe(2);
    expect(wsList.workspaces.find((g) => g.id === sessionGrant.grant.id)?.ephemeral).toBe(true);
    expect(wsList.workspaces.find((g) => g.id === persistentGrant.grant.id)?.ephemeral).toBeUndefined();

    const list = (await Effect.runPromise(listOp.run(deps, {}))) as { grants: Wire[] };
    expect(list.grants.find((g) => g.id === sessionGrant.grant.id)?.ephemeral).toBe(true);

    const http = (await app
      .handle(new Request("http://localhost/api/trust/grants"))
      .then((r) => r.json())) as { grants: Wire[] };
    expect(http.grants.find((g) => g.id === sessionGrant.grant.id)?.ephemeral).toBe(true);

    // Revoke by id through trust.revoke removes it from every list; SQLite stays untouched.
    const revoked = (await Effect.runPromise(
      revokeOp.run(deps, { id: sessionGrant.grant.id }),
    )) as { revoked: boolean };
    expect(revoked.revoked).toBe(true);
    const afterRevoke = (await Effect.runPromise(wsListOp.run(deps, {}))) as { workspaces: Wire[] };
    expect(afterRevoke.workspaces.map((g) => g.id)).toEqual([persistentGrant.grant.id]);
    expect(rowCount()).toBe(1);

    // Re-grant then revoke by path via trust.workspaceRevoke.
    await Effect.runPromise(grantOp.run(deps, { path: sessionDir, sessionOnly: true, sessionId: "chat-eph" }));
    const byPath = (await Effect.runPromise(
      wsRevokeOp.run(deps, { pathOrId: sessionDir }),
    )) as { revoked: boolean };
    expect(byPath.revoked).toBe(true);
    const finalList = (await Effect.runPromise(wsListOp.run(deps, {}))) as { count: number };
    expect(finalList.count).toBe(1);
    expect(rowCount()).toBe(1);

    db.close();
  });

  it("keeps non-workspace scope=session chat approvals in memory only and flags them ephemeral on the wire", async () => {
    const db = makeMemoryDb();
    const deps = { db } as unknown as CortexOpDeps;
    const store = makeSqliteTrustGrantStore(db);
    const listOp = getCortexOp("trust.list")!;
    const rowCount = (): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM cortex_trust_grants").get() as { n: number }).n;

    const grant = await Effect.runPromise(
      store.upsert({ scope: "session", scopeOwnerId: "chat-1", target: "mcp:docs:*", effectCeiling: "read" }),
    );
    expect(rowCount()).toBe(0);

    const list = (await Effect.runPromise(listOp.run(deps, {}))) as {
      grants: Array<{ id: string; ephemeral?: boolean }>;
    };
    expect(list.grants.find((g) => g.id === grant.id)?.ephemeral).toBe(true);

    // A pre-fix row left in SQLite is pruned on the next boot (a fresh handle models restart).
    const legacy = new Database(":memory:");
    applySchema(legacy);
    legacy
      .prepare(
        `INSERT INTO cortex_trust_grants (id, scope, scope_owner_id, target, created_at, updated_at, calls_used, cost_used)
         VALUES ('tg_legacy', 'session', 'chat-1', 'mcp:docs:*', 1, 1, 0, 0)`,
      )
      .run();
    makeSqliteTrustGrantStore(legacy);
    expect((legacy.prepare("SELECT COUNT(*) AS n FROM cortex_trust_grants").get() as { n: number }).n).toBe(0);

    legacy.close();
    db.close();
  });

  it("parses .rax/mcp.json in mcpServers object-map syntax, merged servers + mcpServers, and empty/malformed configs (P2-1)", async () => {
    const db = makeMemoryDb();
    const deps = { db } as unknown as CortexOpDeps;
    const checkOp = getCortexOp("trust.workspaceCheck")!;

    // 1. Standard Claude/MCP mcpServers object map syntax
    const mapRoot = makeTempDir("cortex-mcp-map-");
    mkdirSync(join(mapRoot, ".rax"), { recursive: true });
    writeFileSync(
      join(mapRoot, ".rax", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "repo-mcp": { command: "npx", args: ["-y", "repo-mcp-server"] },
          "local-db": { command: "bun", args: ["run", "db.ts"] },
        },
      }),
    );
    const mapCheck = (await Effect.runPromise(
      checkOp.run(deps, { path: mapRoot }),
    )) as {
      hasProjectMcp: boolean;
      projectMcpServers: Array<{ name: string; command: string; args: string[] }>;
    };
    expect(mapCheck.hasProjectMcp).toBe(true);
    expect(mapCheck.projectMcpServers).toEqual([
      { name: "repo-mcp", command: "npx", args: ["-y", "repo-mcp-server"] },
      { name: "local-db", command: "bun", args: ["run", "db.ts"] },
    ]);

    // 2. Both servers array and mcpServers object map — deduplicated by server name
    const bothRoot = makeTempDir("cortex-mcp-both-");
    mkdirSync(join(bothRoot, ".rax"), { recursive: true });
    writeFileSync(
      join(bothRoot, ".rax", "mcp.json"),
      JSON.stringify({
        servers: [{ name: "shared", command: "bun", args: ["arr.ts"] }],
        mcpServers: {
          shared: { command: "node", args: ["map.js"] },
          "map-only": { command: "python3", args: ["srv.py"] },
        },
      }),
    );
    const bothCheck = (await Effect.runPromise(
      checkOp.run(deps, { path: bothRoot }),
    )) as {
      hasProjectMcp: boolean;
      projectMcpServers: Array<{ name: string; command: string; args: string[] }>;
    };
    expect(bothCheck.hasProjectMcp).toBe(true);
    expect(bothCheck.projectMcpServers).toEqual([
      { name: "shared", command: "bun", args: ["arr.ts"] },
      { name: "map-only", command: "python3", args: ["srv.py"] },
    ]);

    // 3. Empty object and malformed JSON still report hasProjectMcp: true with empty list
    const emptyRoot = makeTempDir("cortex-mcp-empty-");
    mkdirSync(join(emptyRoot, ".rax"), { recursive: true });
    writeFileSync(join(emptyRoot, ".rax", "mcp.json"), "{}");
    const emptyCheck = (await Effect.runPromise(
      checkOp.run(deps, { path: emptyRoot }),
    )) as { hasProjectMcp: boolean; projectMcpServers: unknown[] };
    expect(emptyCheck.hasProjectMcp).toBe(true);
    expect(emptyCheck.projectMcpServers).toEqual([]);

    const badRoot = makeTempDir("cortex-mcp-bad-");
    mkdirSync(join(badRoot, ".rax"), { recursive: true });
    writeFileSync(join(badRoot, ".rax", "mcp.json"), "{ not valid json");
    const badCheck = (await Effect.runPromise(
      checkOp.run(deps, { path: badRoot }),
    )) as { hasProjectMcp: boolean; projectMcpServers: unknown[] };
    expect(badCheck.hasProjectMcp).toBe(true);
    expect(badCheck.projectMcpServers).toEqual([]);
    const badHint = (badCheck as { projectMcpParseError?: string }).projectMcpParseError;
    expect(typeof badHint).toBe("string");
    expect(badHint!.startsWith(".rax/mcp.json: ")).toBe(true);
    expect(badHint).not.toContain("\n");
    expect(badHint!.length).toBeLessThanOrEqual(215);
    // Valid and absent configs carry no hint (additive field omitted).
    expect("projectMcpParseError" in emptyCheck).toBe(false);
    const absentRoot = makeTempDir("cortex-mcp-absent-");
    const absentCheck = (await Effect.runPromise(checkOp.run(deps, { path: absentRoot }))) as object;
    expect("projectMcpParseError" in absentCheck).toBe(false);

    // Grant path surfaces the same hint; non-object JSON also reports one.
    const grantOp = getCortexOp("trust.workspaceGrant")!;
    const granted = (await Effect.runPromise(grantOp.run(deps, { path: badRoot }))) as {
      status: { projectMcpParseError?: string };
    };
    expect(granted.status.projectMcpParseError).toBe(badHint);
    const scalarRoot = makeTempDir("cortex-mcp-scalar-");
    mkdirSync(join(scalarRoot, ".rax"), { recursive: true });
    writeFileSync(join(scalarRoot, ".rax", "mcp.json"), "42");
    const scalarCheck = (await Effect.runPromise(checkOp.run(deps, { path: scalarRoot }))) as {
      projectMcpParseError?: string;
    };
    expect(scalarCheck.projectMcpParseError?.startsWith(".rax/mcp.json: ")).toBe(true);

    db.close();
  });
});
