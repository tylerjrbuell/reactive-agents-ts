// Run: bun run repo test packages/tools/tests/scoped-paths-tmp-parity.test.ts
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { existsSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import {
  confinePath,
  fileEditTool,
  fileReadHandler,
  fileReadTool,
  fileWriteHandler,
  fileWriteTool,
  listDirectoryTool,
  withFileRoot,
} from "../src/skills/file-operations.js";
import { grepTool } from "../src/skills/grep.js";
import {
  checkPathAccess,
  isReservedTmpNamespace,
  isSessionScratchRoot,
  rewriteEphemeralTmpToSessionScratch,
  tmpScratchRoots,
} from "../src/skills/path-policy.js";
import { checkShellPaths, isTmpScratchPath } from "../src/skills/shell-path-guard.js";
import { shellExecuteHandler } from "../src/skills/shell-execution.js";

let base: string;
let realRoot: string;
let aliasRoot: string;
let outsideDir: string;

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "scoped-paths-parity-")));
  realRoot = path.join(base, "real-root");
  aliasRoot = path.join(base, "alias-root");
  outsideDir = path.join(base, "outside");
  await fs.mkdir(realRoot, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(outsideDir, "secret.txt"), "outside\n");
  await fs.symlink(realRoot, aliasRoot);
  await fs.symlink(outsideDir, path.join(realRoot, "escape-link"));
});

afterAll(() => fs.rm(base, { recursive: true, force: true }).catch(() => {}));

describe("out-of-scope absolute path rejection + repair hint", () => {
  it("refuses /home/user/crypto_price_report_2026-12-28.md with actionable relative retry hint", async () => {
    const target = "/home/user/crypto_price_report_2026-12-28.md";
    const err = await withFileRoot(realRoot, () =>
      Effect.runPromise(
        Effect.flip(fileWriteHandler({ path: target, content: "# Crypto Report\n" })),
      ),
    );

    expect(err.message).toContain("Path traversal");
    expect(err.message).toContain("Out-of-scope absolute path");
    expect(err.message).toContain(realRoot);
    expect(err.message).toContain("Use a relative path");
    expect(err.message).toContain('"crypto_price_report_2026-12-28.md"');
    expect(err.message).toContain('"./crypto_price_report_2026-12-28.md"');
    expect(existsSync(path.join(realRoot, "crypto_price_report_2026-12-28.md"))).toBe(false);
  }, 15000);

  it("still denies .. traversal, symlink escape, and /etc/passwd", async () => {
    const dotDot = await withFileRoot(realRoot, () =>
      Effect.runPromise(Effect.flip(fileReadHandler({ path: "../../etc/passwd" }))),
    );
    expect(dotDot.message).toContain("Path traversal");
    expect(dotDot.message).not.toContain("Out-of-scope absolute path");

    const symEscape = await withFileRoot(realRoot, () =>
      Effect.runPromise(Effect.flip(fileReadHandler({ path: "escape-link/secret.txt" }))),
    );
    expect(symEscape.message).toContain("Path traversal");
    expect(symEscape.message).toContain("symbolic link");

    const etcPasswd = await withFileRoot(realRoot, () =>
      Effect.runPromise(Effect.flip(fileReadHandler({ path: "/etc/passwd" }))),
    );
    expect(etcPasswd.message).toContain("Path traversal");
    expect(etcPasswd.message).toContain(realRoot);
  }, 15000);
});

describe("symlink-safe root and ancestor canonicalization", () => {
  it("allows an alias-root path when the configured root is canonical (even for non-existent nested writes)", async () => {
    const aliasFile = path.join(aliasRoot, "nested", "report.md");
    const canonicalFile = path.join(realRoot, "nested", "report.md");

    const decision = await checkPathAccess(aliasFile, "write", [
      { path: realRoot, access: "read-write" },
    ]);
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.path).toBe(canonicalFile);
    }

    const written = await withFileRoot(realRoot, () =>
      Effect.runPromise(fileWriteHandler({ path: aliasFile, content: "canonicalized\n" })),
    );
    expect(written).toEqual({
      written: true,
      path: canonicalFile,
      resolvedPath: canonicalFile,
    });
    expect(await fs.readFile(canonicalFile, "utf-8")).toBe("canonicalized\n");
  }, 15000);

  it("allows a canonical path when the configured root is a symlink alias", async () => {
    const canonicalFile = path.join(realRoot, "from-alias-root.md");
    const decision = await checkPathAccess(canonicalFile, "write", [
      { path: aliasRoot, access: "read-write" },
    ]);
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.path).toBe(canonicalFile);
    }
  }, 15000);

  it("still blocks read-only writes, secrets, and symlink escapes accessed via a root alias", async () => {
    const ro = await checkPathAccess(path.join(aliasRoot, "blocked.md"), "write", [
      { path: realRoot, access: "read" },
    ]);
    expect(ro.ok).toBe(false);
    if (!ro.ok) expect(ro.reason).toBe("read-only");

    const secret = await checkPathAccess(path.join(aliasRoot, ".env"), "read", [
      { path: realRoot, access: "read-write" },
    ]);
    expect(secret.ok).toBe(false);
    if (!secret.ok) expect(secret.reason).toBe("secret");

    const escape = await checkPathAccess(path.join(aliasRoot, "escape-link", "secret.txt"), "read", [
      { path: realRoot, access: "read-write" },
    ]);
    expect(escape.ok).toBe(false);
  }, 15000);
});

describe("file-write additive resolvedPath and relative-first descriptions", () => {
  it("returns additive resolvedPath alongside path on relative file-write", async () => {
    const result = await withFileRoot(realRoot, () =>
      Effect.runPromise(
        fileWriteHandler({
          path: "crypto_price_report_2026-12-28.md",
          content: "# BTC & ETH\n",
        }),
      ),
    );
    const expected = path.join(realRoot, "crypto_price_report_2026-12-28.md");
    expect(result).toEqual({
      written: true,
      path: expected,
      resolvedPath: expected,
    });
    expect(await fs.readFile(expected, "utf-8")).toBe("# BTC & ETH\n");
  }, 15000);

  it("all five workspace file tools advertise a compact relative-first path preference", () => {
    for (const def of [fileWriteTool, fileReadTool, fileEditTool, listDirectoryTool, grepTool]) {
      const desc = def.parameters.find((p) => p.name === "path")?.description ?? "";
      expect(desc).toMatch(/prefer a relative path/i);
    }
  });
});

describe("shell-path-guard tmpdir and rax-scratch parity", () => {
  const realTmp = realpathSync(tmpdir());

  it("accepts /private/tmp and realpath(os.tmpdir()) rax-scratch paths while blocking escapes and secrets", () => {
    expect(isTmpScratchPath("/tmp/rax-scratch/session-1/report.md")).toBe(true);
    expect(isTmpScratchPath("/private/tmp/rax-scratch/session-1/report.md")).toBe(true);
    expect(isTmpScratchPath(path.join(realTmp, "rax-scratch", "session-1", "report.md"))).toBe(true);

    expect(isTmpScratchPath("/private/tmp")).toBe(false);
    expect(isTmpScratchPath("/private/tmp/../etc/passwd")).toBe(false);
    expect(isTmpScratchPath("/private/tmp/rax-scratch/session-1/.env")).toBe(false);
    expect(isTmpScratchPath(path.join(realTmp, "rax-scratch", "session-1", ".ssh", "id_rsa"))).toBe(false);
  });

  it("allows reading and redirecting into /private/tmp/rax-scratch and realpath(tmpdir)/rax-scratch", () => {
    const privPath = "/private/tmp/rax-scratch/s1/report.md";
    const realTmpPath = path.join(realTmp, "rax-scratch", "s1", "report.md");

    const v1 = checkShellPaths(`cat ${privPath}`, `cat ${privPath}`, realRoot);
    expect(v1.ok).toBe(true);

    const v2 = checkShellPaths(`cat ${realTmpPath}`, `cat ${realTmpPath}`, realRoot);
    expect(v2.ok).toBe(true);

    const v3 = checkShellPaths(`echo hi > ${privPath}`, `echo hi > ${privPath}`, realRoot);
    expect(v3.ok).toBe(true);

    // Unrelated /private/tmp files not created earlier in the command stay confined.
    const denied = checkShellPaths(
      "cat /private/tmp/unrelated-secret.txt",
      "cat /private/tmp/unrelated-secret.txt",
      realRoot,
    );
    expect(denied.ok).toBe(false);
  });

  it("confinePath still refuses /home/user/report.md with out-of-scope absolute path hint", async () => {
    const err = await withFileRoot(realRoot, () =>
      confinePath("/home/user/report.md", "write").then(
        () => "",
        (e: unknown) => (typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e)),
      ),
    );
    expect(err).toContain("Out-of-scope absolute path");
    expect(err).toContain('"report.md"');
  }, 15000);
});

describe("session /tmp scratch parity across shell-execute, file-read, and file-write", () => {
  const realTmp = realpathSync(tmpdir());

  it("maps bare /tmp/<file> into the isolated session scratch root (/tmp/rax-scratch/<id> and /tmp/oacp-.../rax-scratch/<id>)", async () => {
    const sessionId = `s2a-${Date.now()}`;
    const sessionRoot = path.join(realTmp, "rax-scratch", sessionId);
    const oacpSessionRoot = path.join(realTmp, `oacp-${sessionId}`, "rax-scratch", sessionId);
    const otherSessionRoot = path.join(realTmp, "rax-scratch", `other-${sessionId}`);
    await fs.mkdir(sessionRoot, { recursive: true });
    await fs.mkdir(oacpSessionRoot, { recursive: true });
    await fs.mkdir(otherSessionRoot, { recursive: true });
    await fs.writeFile(path.join(otherSessionRoot, "secret.txt"), "other-session\n");
    await fs.symlink(outsideDir, path.join(sessionRoot, "escape-link"));

    try {
      // 1. file-write("/tmp/commits.json") and file-read("/tmp/commits.json") operate inside sessionRoot.
      const written = await withFileRoot(sessionRoot, () =>
        Effect.runPromise(
          fileWriteHandler({ path: "/tmp/commits.json", content: JSON.stringify([{ id: 1 }]) }),
        ),
      );
      expect(written).toEqual({
        written: true,
        path: path.join(sessionRoot, "commits.json"),
        resolvedPath: path.join(sessionRoot, "commits.json"),
      });

      const readBack = await withFileRoot(sessionRoot, () =>
        Effect.runPromise(fileReadHandler({ path: "/tmp/commits.json", lineNumbers: false })),
      );
      expect(readBack).toBe('[{"id":1}]');

      // 2. shell-execute rewrites /tmp/deployments.json and /tmp/commits.json to the SAME sessionRoot.
      const shell = shellExecuteHandler({ cwd: sessionRoot, allowUnsafeCwd: true });
      const shRes = (await Effect.runPromise(
        shell({ command: `cat /tmp/commits.json > /tmp/deployments.json && cat /tmp/deployments.json` }),
      )) as { executed: boolean; exitCode?: number; output?: string };
      expect(shRes.executed).toBe(true);
      expect(shRes.exitCode).toBe(0);
      expect(shRes.output?.trim()).toBe('[{"id":1}]');
      expect(existsSync(path.join(sessionRoot, "deployments.json"))).toBe(true);

      // 3. oacp-<...>/rax-scratch/<id> root also gets transparent /tmp/<subdir>/<file> parity.
      const oacpDecision = await checkPathAccess("/tmp/sub/report.json", "write", [
        { path: oacpSessionRoot, access: "read-write" },
      ]);
      expect(oacpDecision.ok).toBe(true);
      if (oacpDecision.ok) {
        expect(oacpDecision.path).toBe(path.join(oacpSessionRoot, "sub", "report.json"));
      }

      // 4. Negative security tests: cross-session, oacp-other, symlink escape, /etc, and secrets stay strictly blocked.
      const otherSessionFile = path.join(otherSessionRoot, "secret.txt");
      expect(checkShellPaths(`cat ${otherSessionFile}`, `cat ${otherSessionFile}`, sessionRoot).ok).toBe(false);
      expect(
        checkShellPaths(
          `cat /tmp/oacp-other/rax-scratch/s2/secret.txt`,
          `cat /tmp/oacp-other/rax-scratch/s2/secret.txt`,
          sessionRoot,
        ).ok,
      ).toBe(false);
      expect(checkShellPaths("cat /tmp/escape-link/secret.txt", "cat /tmp/escape-link/secret.txt", sessionRoot).ok).toBe(false);
      expect(checkShellPaths("cat /etc/passwd", "cat /etc/passwd", sessionRoot).ok).toBe(false);
      expect(checkShellPaths("cat /tmp/.env", "cat /tmp/.env", sessionRoot).ok).toBe(false);

      const otherRead = await checkPathAccess(otherSessionFile, "read", [{ path: sessionRoot, access: "read-write" }]);
      expect(otherRead.ok).toBe(false);
      const symRead = await checkPathAccess("/tmp/escape-link/secret.txt", "read", [
        { path: sessionRoot, access: "read-write" },
      ]);
      expect(symRead.ok).toBe(false);
      if (!symRead.ok) expect(symRead.reason).toBe("symlink-escape");
    } finally {
      await fs.rm(sessionRoot, { recursive: true, force: true }).catch(() => {});
      await fs.rm(path.join(realTmp, `oacp-${sessionId}`), { recursive: true, force: true }).catch(() => {});
      await fs.rm(otherSessionRoot, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("rejects cross-session siblings and reserved namespaces under /tmp and nested TMPDIR without falling through", async () => {
    const prevTmpDir = process.env.TMPDIR;
    const nestedTmp = path.join("/tmp", `custom-ci-tmp-${Date.now()}`);
    await fs.mkdir(nestedTmp, { recursive: true });
    process.env.TMPDIR = nestedTmp;

    const sessionId = `nested-${Date.now()}`;
    const sessionRoot = path.join(nestedTmp, "rax-scratch", sessionId);
    const otherNestedSession = path.join(nestedTmp, "rax-scratch", `other-${sessionId}`, "secret.txt");
    const otherNestedOacp = path.join(nestedTmp, "oacp-other", "rax-scratch", "s2", "secret.txt");
    const otherNestedSandbox = path.join(nestedTmp, "rax-sandbox-other", "secret.txt");
    const otherRootTmpSession = `/tmp/rax-scratch/other-${sessionId}/secret.txt`;
    const otherRootTmpOacp = `/tmp/oacp-other/rax-scratch/s2/secret.txt`;
    const multiSegOacpRoot = `/tmp/oacp-1000/b1820d3c/run-tsg8GH/rax-scratch/${sessionId}`;

    try {
      await fs.mkdir(sessionRoot, { recursive: true });

      // Longest-prefix-first ordering ensures nested TMPDIR precedes /tmp.
      const roots = tmpScratchRoots();
      expect(roots.indexOf(nestedTmp)).toBeGreaterThanOrEqual(0);
      expect(roots.indexOf(nestedTmp)).toBeLessThan(roots.indexOf("/tmp"));

      // Multi-segment oacp-... session scratch roots are recognized and rewrite bare /tmp paths.
      expect(isSessionScratchRoot(sessionRoot)).toBe(true);
      expect(isSessionScratchRoot(multiSegOacpRoot)).toBe(true);
      expect(rewriteEphemeralTmpToSessionScratch("/tmp/data.json", multiSegOacpRoot)).toBe(
        path.join(multiSegOacpRoot, "data.json"),
      );
      expect(rewriteEphemeralTmpToSessionScratch("/tmp/oacp-1000/other/secret.txt", multiSegOacpRoot)).toBeUndefined();

      // The nested temp root itself is never treated as a scratch file or rewritten via /tmp.
      expect(isTmpScratchPath(nestedTmp)).toBe(false);
      expect(rewriteEphemeralTmpToSessionScratch(nestedTmp, sessionRoot)).toBeUndefined();

      // Bare ephemeral files under nested TMPDIR still rewrite into sessionRoot.
      expect(rewriteEphemeralTmpToSessionScratch(path.join(nestedTmp, "ephemeral.json"), sessionRoot)).toBe(
        path.join(sessionRoot, "ephemeral.json"),
      );

      // Reserved namespaces under both nested TMPDIR and /tmp are strictly rejected everywhere.
      for (const forbidden of [
        otherNestedSession,
        otherNestedOacp,
        otherNestedSandbox,
        otherRootTmpSession,
        otherRootTmpOacp,
      ]) {
        expect(isReservedTmpNamespace(forbidden)).toBe(true);
        expect(rewriteEphemeralTmpToSessionScratch(forbidden, sessionRoot)).toBeUndefined();
        const access = await checkPathAccess(forbidden, "read", [{ path: sessionRoot, access: "read-write" }]);
        expect(access.ok).toBe(false);
        expect(checkShellPaths(`cat ${forbidden}`, `cat ${forbidden}`, sessionRoot).ok).toBe(false);
        expect(checkShellPaths(`echo hi > ${forbidden}`, `echo hi > ${forbidden}`, sessionRoot).ok).toBe(false);
      }
    } finally {
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
      await fs.rm(nestedTmp, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);
});
