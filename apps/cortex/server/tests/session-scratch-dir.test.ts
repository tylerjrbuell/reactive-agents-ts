import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import { applySchema } from "../db/schema.js";
import { createChatSession, getChatSession } from "../db/chat-queries.js";
import {
  normalizeChatApprovalGrant,
  suggestChatApprovalGrants,
  workspaceRootForChatSession,
} from "../services/chat-approval-grants.js";
import {
  DEFAULT_SCRATCH_MAX_AGE_MS,
  RAX_SCRATCH_DIR_NAME,
  defaultScratchBaseDir,
  ensureSessionScratchDir,
  hasExplicitWorkspaceOrCwd,
  pruneStaleSessionScratchDirs,
  removeSessionScratchDir,
  resolveEffectiveSessionWorkspace,
  resolveScratchBaseDir,
  resolveSessionScratchDir,
  sanitizeScratchId,
  withSessionScratchWorkspace,
} from "../services/session-scratch-dir.js";

const tempRoots: string[] = [];

function makeTempDir(prefix = "cortex-scratch-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sanitizeScratchId", () => {
  it("accepts UUIDs and safe slug IDs", () => {
    expect(sanitizeScratchId("550e8400-e29b-41d4-a716-446655440000")).toEqual({
      ok: true,
      id: "550e8400-e29b-41d4-a716-446655440000",
    });
    expect(sanitizeScratchId("session_1.test-ok")).toEqual({
      ok: true,
      id: "session_1.test-ok",
    });
  });

  it("sanitizes non-separator punctuation such as colons", () => {
    expect(sanitizeScratchId("bot-home:daily-digest")).toEqual({
      ok: true,
      id: "bot-home_daily-digest",
    });
  });

  it("rejects empty, whitespace, dot, traversal, separator, and null-byte inputs", () => {
    const badIds = [
      "",
      "   ",
      " leading",
      "trailing ",
      ".",
      "..",
      "../escape",
      "..\\escape",
      "foo/bar",
      "foo\\bar",
      "foo..bar",
      "foo\0bar",
      "---",
      "___",
      "a".repeat(201),
    ];
    for (const id of badIds) {
      const res = sanitizeScratchId(id);
      expect(res.ok).toBe(false);
    }
  });
});

describe("defaultScratchBaseDir / resolveScratchBaseDir", () => {
  it("defaults to <realpathSync(tmpdir())>/rax-scratch when env overrides are unset", () => {
    const base = defaultScratchBaseDir({});
    expect(base).toBe(join(realpathSync(tmpdir()), RAX_SCRATCH_DIR_NAME));
  });

  it("honors RAX_SCRATCH_DIR over CORTEX_SCRATCH_DIR and explicit baseDir over env", () => {
    const raxDir = makeTempDir("rax-scratch-env-");
    const cortexDir = makeTempDir("cortex-scratch-env-");
    const explicitDir = makeTempDir("explicit-scratch-");

    expect(defaultScratchBaseDir({ RAX_SCRATCH_DIR: raxDir, CORTEX_SCRATCH_DIR: cortexDir })).toBe(resolve(raxDir));
    expect(defaultScratchBaseDir({ CORTEX_SCRATCH_DIR: cortexDir })).toBe(resolve(cortexDir));
    expect(resolveScratchBaseDir(explicitDir, { RAX_SCRATCH_DIR: raxDir })).toBe(resolve(explicitDir));
    expect(resolveScratchBaseDir(undefined, { RAX_SCRATCH_DIR: raxDir })).toBe(resolve(raxDir));
    expect(resolveScratchBaseDir(undefined, {})).toBe(join(realpathSync(tmpdir()), RAX_SCRATCH_DIR_NAME));
  });
});

describe("resolveSessionScratchDir / ensureSessionScratchDir / removeSessionScratchDir", () => {
  it("creates <baseDir>/<safeId> with mode 0o700", () => {
    const baseDir = join(makeTempDir(), "rax-scratch");
    const res = ensureSessionScratchDir(baseDir, "session-abc-123");
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const expectedRoot = resolve(baseDir);
    const expectedDir = resolve(expectedRoot, "session-abc-123");
    expect(res.dir).toBe(expectedDir);
    expect(existsSync(expectedDir)).toBe(true);

    if (process.platform !== "win32") {
      expect(statSync(expectedRoot).mode & 0o777).toBe(0o700);
      expect(statSync(expectedDir).mode & 0o777).toBe(0o700);
    }
  });

  it("rejects traversal and empty baseDir without creating directories", () => {
    const baseDir = join(makeTempDir(), "rax-scratch");
    expect(resolveSessionScratchDir("", "valid-id").ok).toBe(false);
    expect(ensureSessionScratchDir(baseDir, "../outside").ok).toBe(false);
    expect(existsSync(baseDir)).toBe(false);
  });

  it("removes existing scratch directories idempotently", () => {
    const baseDir = join(makeTempDir(), "rax-scratch");
    const missing = removeSessionScratchDir(baseDir, "never-created");
    expect(missing).toEqual({ ok: true, removed: false });

    const created = ensureSessionScratchDir(baseDir, "to-delete");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    mkdirSync(join(created.dir, "nested"), { recursive: true });
    writeFileSync(join(created.dir, "nested", "artifact.txt"), "hello");

    expect(removeSessionScratchDir(baseDir, "to-delete")).toEqual({ ok: true, removed: true });
    expect(existsSync(created.dir)).toBe(false);
    expect(removeSessionScratchDir(baseDir, "to-delete")).toEqual({ ok: true, removed: false });
  });
});

describe("pruneStaleSessionScratchDirs", () => {
  it("is non-fatal when the base directory does not exist", () => {
    const missingBase = join(makeTempDir(), "does-not-exist");
    const res = pruneStaleSessionScratchDirs(missingBase);
    expect(res).toEqual({ ok: true, pruned: [], skipped: [] });
  });

  it("prunes stale real directories, keeps recent and active sessions, and never follows symlinks", () => {
    const baseDir = join(makeTempDir(), "rax-scratch");
    const outsideTarget = makeTempDir("outside-target-");
    writeFileSync(join(outsideTarget, "precious.txt"), "do not delete");

    const now = Date.now();
    const staleDate = new Date(now - DEFAULT_SCRATCH_MAX_AGE_MS - 60_000);
    const freshDate = new Date(now - 60_000);

    const stale = ensureSessionScratchDir(baseDir, "stale-session");
    const fresh = ensureSessionScratchDir(baseDir, "fresh-session");
    const active = ensureSessionScratchDir(baseDir, "active:session");
    expect(stale.ok && fresh.ok && active.ok).toBe(true);
    if (!stale.ok || !fresh.ok || !active.ok) return;

    writeFileSync(join(stale.dir, "old.txt"), "old");
    utimesSync(stale.dir, staleDate, staleDate);
    utimesSync(fresh.dir, freshDate, freshDate);
    utimesSync(active.dir, staleDate, staleDate);

    // Place a symlink inside baseDir pointing outside, plus a regular file.
    const symlinkEntry = join(baseDir, "symlink-escape");
    symlinkSync(outsideTarget, symlinkEntry);
    const strayFile = join(baseDir, "stray-file.txt");
    writeFileSync(strayFile, "keep");
    utimesSync(strayFile, staleDate, staleDate);

    const res = pruneStaleSessionScratchDirs(baseDir, {
      now,
      activeSessionIds: new Set(["active:session"]),
    });

    expect(res.ok).toBe(true);
    expect(res.pruned).toEqual(["stale-session"]);
    expect(existsSync(stale.dir)).toBe(false);
    expect(existsSync(fresh.dir)).toBe(true);
    expect(existsSync(active.dir)).toBe(true);
    // Symlink entry and its external target must remain untouched.
    expect(existsSync(symlinkEntry)).toBe(true);
    expect(existsSync(join(outsideTarget, "precious.txt"))).toBe(true);
    // Non-directory entries are skipped.
    expect(existsSync(strayFile)).toBe(true);
  });

  it("refuses to traverse when baseDir itself is a symlink", () => {
    const realDir = makeTempDir("real-dir-");
    const childDir = join(realDir, "stale-child");
    mkdirSync(childDir, { recursive: true });
    const oldDate = new Date(Date.now() - DEFAULT_SCRATCH_MAX_AGE_MS - 60_000);
    utimesSync(childDir, oldDate, oldDate);

    const linkRoot = join(makeTempDir("link-holder-"), "rax-scratch-link");
    symlinkSync(realDir, linkRoot);

    const res = pruneStaleSessionScratchDirs(linkRoot);
    expect(res.ok).toBe(false);
    expect(existsSync(childDir)).toBe(true);
  });
});

describe("withSessionScratchWorkspace", () => {
  it("injects scratch workspace only when tools are enabled and workspace/cwd are unset", () => {
    const baseDir = join(makeTempDir(), "rax-scratch");
    const base: BuildCortexAgentParams = {
      agentName: "test",
      provider: "test",
      tools: ["file-write", "file-read", "code-execute", "shell-execute"],
    };

    const injected = withSessionScratchWorkspace(base, baseDir, "unattached-1");
    expect(injected.scratchDir).toBe(resolve(baseDir, "unattached-1"));
    expect(injected.params.workspace).toBe(injected.scratchDir);
    expect(base.workspace).toBeUndefined();

    const explicitWs: BuildCortexAgentParams = { ...base, workspace: "/tmp/custom-ws" };
    expect(hasExplicitWorkspaceOrCwd(explicitWs)).toBe(true);
    const preservedWs = withSessionScratchWorkspace(explicitWs, baseDir, "attached-ws");
    expect(preservedWs.scratchDir).toBeUndefined();
    expect(preservedWs.params.workspace).toBe("/tmp/custom-ws");
    expect(existsSync(join(baseDir, "attached-ws"))).toBe(false);

    const explicitCwd: BuildCortexAgentParams = { ...base, terminalShellOptions: { cwd: "/tmp/custom-cwd" } };
    expect(hasExplicitWorkspaceOrCwd(explicitCwd)).toBe(true);
    const preservedCwd = withSessionScratchWorkspace(explicitCwd, baseDir, "attached-cwd");
    expect(preservedCwd.scratchDir).toBeUndefined();
    expect(preservedCwd.params.workspace).toBeUndefined();
    expect(existsSync(join(baseDir, "attached-cwd"))).toBe(false);

    const noTools: BuildCortexAgentParams = { agentName: "plain", provider: "test" };
    const skipped = withSessionScratchWorkspace(noTools, baseDir, "no-tools");
    expect(skipped.scratchDir).toBeUndefined();
    expect(skipped.params.workspace).toBeUndefined();
    expect(existsSync(join(baseDir, "no-tools"))).toBe(false);
  });
});

describe("resolveEffectiveSessionWorkspace & workspaceRootForChatSession", () => {
  function makeDb(): Database {
    const db = new Database(":memory:");
    applySchema(db);
    return db;
  }

  it("prefers explicit workspace, then terminalShellOptions.cwd, then per-session scratch dir without mutating config or creating dirs", () => {
    const baseDir = join(makeTempDir(), "rax-scratch");
    const db = makeDb();
    try {
      const explicitWsId = createChatSession(db, {
        name: "explicit-ws",
        agentConfig: { workspace: "  /tmp/my-repo  ", terminalShellOptions: { cwd: "/tmp/other" } },
      });
      const explicitCwdId = createChatSession(db, {
        name: "explicit-cwd",
        agentConfig: { terminalShellOptions: { cwd: "  /tmp/shell-cwd  " } },
      });
      const scratchId = createChatSession(db, {
        name: "unattached-scratch",
        agentConfig: { toolPosture: "auto", enableTools: true },
      });

      expect(workspaceRootForChatSession(db, explicitWsId, { scratchBaseDir: baseDir })).toBe("/tmp/my-repo");
      expect(workspaceRootForChatSession(db, explicitCwdId, { scratchBaseDir: baseDir })).toBe("/tmp/shell-cwd");

      const resolvedScratch = workspaceRootForChatSession(db, scratchId, { scratchBaseDir: baseDir });
      expect(resolvedScratch).toBe(resolve(baseDir, scratchId));
      // Must NOT create the directory on disk or mutate persisted agent_config.
      expect(existsSync(resolvedScratch!)).toBe(false);
      expect(getChatSession(db, scratchId)?.agentConfig?.workspace).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("returns undefined for unknown sessions, unsafe session IDs, and closed databases", () => {
    const baseDir = join(makeTempDir(), "rax-scratch");
    const db = makeDb();
    expect(workspaceRootForChatSession(db, "does-not-exist", { scratchBaseDir: baseDir })).toBeUndefined();
    expect(resolveEffectiveSessionWorkspace({}, "../escape", { scratchBaseDir: baseDir })).toBeUndefined();
    db.close();
    expect(workspaceRootForChatSession(db, "any-session", { scratchBaseDir: baseDir })).toBeUndefined();
  });

  it("aligns TrustGrant suggestions and workspace-scope normalization onto the scratch dir while keeping global grants workspace-free", () => {
    const baseDir = join(makeTempDir(), "rax-scratch");
    const db = makeDb();
    try {
      const scratchId = createChatSession(db, {
        name: "scratch-trust",
        agentConfig: { toolPosture: "auto", enableTools: true },
      });
      const expectedScratch = resolve(baseDir, scratchId);

      // Suggestions for a scratch session include workspaceRoot matching the session scratch dir.
      const suggested = suggestChatApprovalGrants(
        db,
        scratchId,
        {
          toolName: "shell-execute",
          args: { command: "bun test" },
          effect: "write",
          pauseReasonKind: "shell-unknown-runner",
        },
        { scratchBaseDir: baseDir },
      );
      expect(suggested.length).toBeGreaterThan(0);
      expect(suggested.some((s) => s.defaultScope === "workspace")).toBe(true);

      // Workspace-scope grant without explicit workspaceRoot normalizes to the session scratch dir.
      const wsGrant = normalizeChatApprovalGrant(
        db,
        scratchId,
        "agent-1",
        { scope: "workspace", target: "shell:bun test", effectCeiling: "write" },
        { scratchBaseDir: baseDir },
      );
      expect(wsGrant?.workspaceRoot).toBe(expectedScratch);

      // Global-scope non-path grant MUST NOT be stamped with the per-session scratch dir.
      const globalGrant = normalizeChatApprovalGrant(
        db,
        scratchId,
        "agent-1",
        { scope: "global", target: "shell:bun test", effectCeiling: "write" },
        { scratchBaseDir: baseDir },
      );
      expect(globalGrant?.workspaceRoot).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
