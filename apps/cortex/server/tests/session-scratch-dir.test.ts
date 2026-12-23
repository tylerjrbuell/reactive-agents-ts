import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import {
  SCRATCH_DIR_NAME,
  ensureSessionScratchDir,
  hasExplicitWorkspaceOrCwd,
  removeSessionScratchDir,
  resolveScratchDataDir,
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

describe("resolveSessionScratchDir / ensureSessionScratchDir / removeSessionScratchDir", () => {
  it("creates <cortexDataDir>/scratch/<safeId> with mode 0o700", () => {
    const dataDir = makeTempDir();
    const res = ensureSessionScratchDir(dataDir, "session-abc-123");
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const expectedRoot = resolve(dataDir, SCRATCH_DIR_NAME);
    const expectedDir = resolve(expectedRoot, "session-abc-123");
    expect(res.dir).toBe(expectedDir);
    expect(existsSync(expectedDir)).toBe(true);

    if (process.platform !== "win32") {
      expect(statSync(expectedRoot).mode & 0o777).toBe(0o700);
      expect(statSync(expectedDir).mode & 0o777).toBe(0o700);
    }
  });

  it("rejects traversal and empty dataDir without creating directories", () => {
    const dataDir = makeTempDir();
    expect(resolveSessionScratchDir("", "valid-id").ok).toBe(false);
    expect(ensureSessionScratchDir(dataDir, "../outside").ok).toBe(false);
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME))).toBe(false);
  });

  it("removes existing scratch directories idempotently", () => {
    const dataDir = makeTempDir();
    const missing = removeSessionScratchDir(dataDir, "never-created");
    expect(missing).toEqual({ ok: true, removed: false });

    const created = ensureSessionScratchDir(dataDir, "to-delete");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    mkdirSync(join(created.dir, "nested"), { recursive: true });
    writeFileSync(join(created.dir, "nested", "artifact.txt"), "hello");

    expect(removeSessionScratchDir(dataDir, "to-delete")).toEqual({ ok: true, removed: true });
    expect(existsSync(created.dir)).toBe(false);
    expect(removeSessionScratchDir(dataDir, "to-delete")).toEqual({ ok: true, removed: false });
  });
});

describe("resolveScratchDataDir / withSessionScratchWorkspace", () => {
  it("prefers explicit dataDir, then file DB dirname, then default", () => {
    const explicit = makeTempDir("cortex-explicit-");
    const dbDir = makeTempDir("cortex-db-");
    expect(resolveScratchDataDir({ filename: join(dbDir, "cortex.db") }, explicit)).toBe(resolve(explicit));
    expect(resolveScratchDataDir({ filename: join(dbDir, "cortex.db") })).toBe(resolve(dbDir));
    const fallback = resolveScratchDataDir({ filename: ":memory:" });
    expect(fallback.length).toBeGreaterThan(0);
    expect(dirname(resolve(fallback, SCRATCH_DIR_NAME))).toBe(fallback);
  });

  it("injects scratch workspace only when tools are enabled and workspace/cwd are unset", () => {
    const dataDir = makeTempDir();
    const base: BuildCortexAgentParams = {
      agentName: "test",
      provider: "test",
      tools: ["file-write", "file-read", "code-execute", "shell-execute"],
    };

    const injected = withSessionScratchWorkspace(base, dataDir, "unattached-1");
    expect(injected.scratchDir).toBe(resolve(dataDir, SCRATCH_DIR_NAME, "unattached-1"));
    expect(injected.params.workspace).toBe(injected.scratchDir);
    expect(base.workspace).toBeUndefined();

    const explicitWs: BuildCortexAgentParams = { ...base, workspace: "/tmp/custom-ws" };
    expect(hasExplicitWorkspaceOrCwd(explicitWs)).toBe(true);
    const preservedWs = withSessionScratchWorkspace(explicitWs, dataDir, "attached-ws");
    expect(preservedWs.scratchDir).toBeUndefined();
    expect(preservedWs.params.workspace).toBe("/tmp/custom-ws");
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME, "attached-ws"))).toBe(false);

    const explicitCwd: BuildCortexAgentParams = { ...base, terminalShellOptions: { cwd: "/tmp/custom-cwd" } };
    expect(hasExplicitWorkspaceOrCwd(explicitCwd)).toBe(true);
    const preservedCwd = withSessionScratchWorkspace(explicitCwd, dataDir, "attached-cwd");
    expect(preservedCwd.scratchDir).toBeUndefined();
    expect(preservedCwd.params.workspace).toBeUndefined();
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME, "attached-cwd"))).toBe(false);

    const noTools: BuildCortexAgentParams = { agentName: "plain", provider: "test" };
    const skipped = withSessionScratchWorkspace(noTools, dataDir, "no-tools");
    expect(skipped.scratchDir).toBeUndefined();
    expect(skipped.params.workspace).toBeUndefined();
    expect(existsSync(join(dataDir, SCRATCH_DIR_NAME, "no-tools"))).toBe(false);
  });
});
