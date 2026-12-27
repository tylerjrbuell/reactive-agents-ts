import { describe, expect, it, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  HOME_FOLDER_TRUST_NOTICE,
  WORKSPACE_TRUST_TARGET,
  checkWorkspaceTrust,
  grantWorkspaceTrust,
  isHomeDirectoryPath,
  isWorkspaceTrustGrant,
  listTrustedWorkspaces,
  makeTrustGrantStore,
  revokeWorkspaceTrust,
} from "../src/index.js";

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

describe("Workspace Trust primitives (Item 355)", () => {
  it("grants, checks, lists, and revokes trust for a normal workspace via TrustGrantStore", async () => {
    const repoDir = makeTempDir("ra-ws-trust-repo-");
    const fakeHome = makeTempDir("ra-ws-trust-home-");
    const canonicalRepo = realpathSync(repoDir);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeTrustGrantStore();

        const before = yield* checkWorkspaceTrust(store, repoDir, { homeDir: fakeHome });
        const granted = yield* grantWorkspaceTrust(store, repoDir, { homeDir: fakeHome });
        const after = yield* checkWorkspaceTrust(store, repoDir, { homeDir: fakeHome });
        const listed = yield* listTrustedWorkspaces(store);
        const revoked = yield* revokeWorkspaceTrust(store, repoDir, { reason: "User revoked" });
        const afterRevoke = yield* checkWorkspaceTrust(store, repoDir, { homeDir: fakeHome });

        return { before, granted, after, listed, revoked, afterRevoke };
      }),
    );

    expect(result.before.trusted).toBe(false);
    expect(result.before.persistence).toBe("untrusted");
    expect(result.before.isHomeDirectory).toBe(false);

    expect(result.granted.grant.target).toBe(WORKSPACE_TRUST_TARGET);
    expect(result.granted.grant.scope).toBe("workspace");
    expect(result.granted.grant.workspaceRoot).toBe(canonicalRepo);
    expect(result.granted.status.persistence).toBe("persistent");
    expect(isWorkspaceTrustGrant(result.granted.grant)).toBe(true);

    expect(result.after.trusted).toBe(true);
    expect(result.after.persistence).toBe("persistent");
    expect(result.listed).toHaveLength(1);
    expect(result.listed[0]?.workspaceRoot).toBe(canonicalRepo);

    expect(result.revoked.revoked).toBe(true);
    expect(result.revoked.revokedIds).toEqual([result.granted.grant.id]);
    expect(result.afterRevoke.trusted).toBe(false);
  });

  it("canonicalizes symlinks so granting the real path trusts the symlink and revoking the symlink revokes both", async () => {
    const root = makeTempDir("ra-ws-symlink-");
    const realRepo = join(root, "real-repo");
    const linkRepo = join(root, "link-repo");
    mkdirSync(realRepo);
    symlinkSync(realRepo, linkRepo);
    const fakeHome = makeTempDir("ra-ws-symlink-home-");

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeTrustGrantStore();
        const granted = yield* grantWorkspaceTrust(store, linkRepo, { homeDir: fakeHome });
        const checkReal = yield* checkWorkspaceTrust(store, realRepo, { homeDir: fakeHome });
        const checkLink = yield* checkWorkspaceTrust(store, linkRepo, { homeDir: fakeHome });
        const revoked = yield* revokeWorkspaceTrust(store, realRepo);
        const checkAfter = yield* checkWorkspaceTrust(store, linkRepo, { homeDir: fakeHome });
        return { granted, checkReal, checkLink, revoked, checkAfter };
      }),
    );

    expect(result.granted.grant.workspaceRoot).toBe(realpathSync(realRepo));
    expect(result.checkReal.trusted).toBe(true);
    expect(result.checkLink.trusted).toBe(true);
    expect(result.revoked.revoked).toBe(true);
    expect(result.checkAfter.trusted).toBe(false);
  });

  it("enforces session-only trust for the home directory (even through symlinks) and never honors persistent $HOME grants", async () => {
    const fakeHome = makeTempDir("ra-ws-home-guard-");
    const linkParent = makeTempDir("ra-ws-home-link-");
    const homeSymlink = join(linkParent, "home-alias");
    symlinkSync(fakeHome, homeSymlink);

    expect(isHomeDirectoryPath(fakeHome, fakeHome)).toBe(true);
    expect(isHomeDirectoryPath(homeSymlink, fakeHome)).toBe(true);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeTrustGrantStore();

        // Even if a persistent workspace-scoped grant for $HOME was somehow inserted manually,
        // checkWorkspaceTrust MUST ignore it.
        yield* store.upsert({
          scope: "workspace",
          scopeOwnerId: "workspace",
          workspaceRoot: fakeHome,
          target: WORKSPACE_TRUST_TARGET,
        });
        const ignoredPersistent = yield* checkWorkspaceTrust(store, homeSymlink, {
          homeDir: fakeHome,
          sessionId: "sess-1",
        });

        // Granting $HOME automatically forces session-only scope with the safety notice.
        const granted = yield* grantWorkspaceTrust(store, homeSymlink, {
          homeDir: fakeHome,
          sessionId: "sess-1",
        });
        const sameSession = yield* checkWorkspaceTrust(store, fakeHome, {
          homeDir: fakeHome,
          sessionId: "sess-1",
        });
        const otherSession = yield* checkWorkspaceTrust(store, fakeHome, {
          homeDir: fakeHome,
          sessionId: "sess-2",
        });

        return { ignoredPersistent, granted, sameSession, otherSession };
      }),
    );

    expect(result.ignoredPersistent.isHomeDirectory).toBe(true);
    expect(result.ignoredPersistent.trusted).toBe(false);
    expect(result.ignoredPersistent.notice).toBe(HOME_FOLDER_TRUST_NOTICE);

    expect(result.granted.grant.scope).toBe("session");
    expect(result.granted.grant.scopeOwnerId).toBe("sess-1");
    expect(result.granted.status.persistence).toBe("session-only");
    expect(result.granted.status.notice).toBe(HOME_FOLDER_TRUST_NOTICE);

    expect(result.sameSession.trusted).toBe(true);
    expect(result.sameSession.persistence).toBe("session-only");

    expect(result.otherSession.trusted).toBe(false);
    expect(result.otherSession.persistence).toBe("untrusted");
  });

  it("revokes workspace trust by grant ID as well as by path", async () => {
    const repoDir = makeTempDir("ra-ws-revoke-id-");
    const fakeHome = makeTempDir("ra-ws-revoke-home-");

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeTrustGrantStore();
        const granted = yield* grantWorkspaceTrust(store, repoDir, { homeDir: fakeHome });
        const revoked = yield* revokeWorkspaceTrust(store, granted.grant.id);
        const after = yield* checkWorkspaceTrust(store, repoDir, { homeDir: fakeHome });
        return { granted, revoked, after };
      }),
    );

    expect(result.revoked.revoked).toBe(true);
    expect(result.revoked.revokedIds).toEqual([result.granted.grant.id]);
    expect(result.after.trusted).toBe(false);
  });

  it("fails with TrustGrantError(invalid-workspace) for empty workspace path", async () => {
    const err = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeTrustGrantStore();
        return yield* Effect.flip(grantWorkspaceTrust(store, "   "));
      }),
    );

    expect(err._tag).toBe("TrustGrantError");
    expect(err.code).toBe("invalid-workspace");
  });
});
