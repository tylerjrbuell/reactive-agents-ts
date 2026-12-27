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

    const checkOp = getCortexOp("trust.workspace.check")!;
    const grantOp = getCortexOp("trust.workspace.grant")!;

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
});
