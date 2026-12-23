// Run: bun test packages/tools/tests/skills/shell-allowlist-mode-seam.test.ts --timeout 20000
//
// Seam pin for `ShellExecuteConfig.allowlistMode`. "classifier" skips ONLY the
// static program-name allow-list so unfamiliar dev commands reach
// classifyShellCommand + the tool policy gate; every other input check stays on.
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

import { checkShellInput } from "../../src/skills/shell-input-denial.js";
import { shellInputPolicyFor, type ShellExecuteConfig } from "../../src/skills/shell-execution.js";
import { readOnlyShellConfig } from "../../src/skills/scoped-shell.js";
import { classifyShellCommand } from "../../src/skills/shell-command-effect.js";

const sandbox = os.tmpdir();
const run = (command: string, config?: ShellExecuteConfig) =>
  checkShellInput({ command }, shellInputPolicyFor(config), sandbox);
const classifier: ShellExecuteConfig = { allowlistMode: "classifier" };

describe("allowlistMode: classifier", () => {
  it("lets programs outside the static allow-list through", () => {
    for (const cmd of ["bun test", "python3 script.py", "rax cortex status", "npm run build", "cargo build", "go test ./...", "tsc --noEmit"]) {
      expect(run(cmd, classifier).denied).toBe(false);
    }
  });

  it("default (strict) still refuses the same programs", () => {
    for (const cfg of [undefined, {}, { allowlistMode: "strict" as const }]) {
      const v = run("python3 script.py", cfg);
      expect(v.denied).toBe(true);
      if (v.denied) expect(v.error).toContain("not in the allowed commands list");
    }
  });

  it("still blocks the hard block-list", () => {
    const v = run("rm -rf /", classifier);
    expect(v.denied).toBe(true);
    if (v.denied) expect(v.audit?.reason).toBe("blocked-pattern");
  });

  it("still blocks shell expansion", () => {
    const v = run("bun run $HOME/x", classifier);
    expect(v.denied).toBe(true);
    if (v.denied) expect(v.audit?.reason).toBe("shell-expansion");
  });

  it("still blocks workspace escape", () => {
    for (const cmd of ["python3 ../../../../etc/passwd", "bun run /etc/shadow", "python3 /etc/passwd"]) {
      const v = run(cmd, classifier);
      expect(v.denied).toBe(true);
      if (v.denied) expect(v.audit?.reason).toBe("unsafe-path");
    }
  });

  it("still blocks secret paths under an isolated HOME even when HOME is an allowed root", () => {
    const isoHome = mkdtempSync(join(os.tmpdir(), "rax-classifier-home-"));
    const prevHome = process.env.HOME;
    const tokenDir = join(isoHome, ".reactive-agents", "cortex");
    const ghDir = join(isoHome, ".config", "gh");
    mkdirSync(tokenDir, { recursive: true });
    mkdirSync(ghDir, { recursive: true });
    writeFileSync(join(tokenDir, "token"), "fake-token");
    writeFileSync(join(ghDir, "hosts.yml"), "fake-gh");
    writeFileSync(join(isoHome, "notes.md"), "ok");
    process.env.HOME = isoHome;
    try {
      const homeRoot = [{ path: isoHome, access: "read-write" as const }];
      for (const cmd of [
        "cat ~/.reactive-agents/cortex/token",
        `cat ${join(tokenDir, "token")}`,
        "cat ~/.config/gh/hosts.yml",
        `cat ${join(ghDir, "hosts.yml")}`,
      ]) {
        const v = checkShellInput({ command: cmd }, shellInputPolicyFor(classifier), sandbox, homeRoot);
        expect(v.denied).toBe(true);
        if (v.denied) {
          expect(v.audit?.reason).toBe("unsafe-path");
          expect(v.error).toContain("credential file");
        }
      }
      const allowed = checkShellInput({ command: "cat ~/notes.md" }, shellInputPolicyFor(classifier), sandbox, homeRoot);
      expect(allowed.denied).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(isoHome, { recursive: true, force: true });
    }
  });

  it("keeps the find -exec block", () => {
    const v = run("find . -exec python3 x {} \\;", classifier);
    expect(v.denied).toBe(true);
    if (v.denied) expect(v.audit?.reason).toBe("blocked-pattern");
  });

  it("readOnlyShell still refuses anything not proven read", () => {
    const v = run("bun test", { allowlistMode: "classifier", readOnlyShell: true });
    expect(v.denied).toBe(true);
    if (v.denied) expect(v.audit?.reason).toBe("read-only-shell");
  });

  it("readOnlyShellConfig forces strict", () => {
    const cfg = readOnlyShellConfig({ allowlistMode: "classifier" });
    expect(cfg.allowlistMode).toBe("strict");
    expect(shellInputPolicyFor(cfg).allowlistMode).toBe("strict");
    expect(shellInputPolicyFor({ readOnlyShell: true, allowlistMode: "classifier" }).allowlistMode).toBe("strict");
  });
});

describe("classifyShellCommand backs the classifier mode", () => {
  it("keeps destructive commands non-read", () => {
    for (const cmd of ["rm -rf build", "git push --force origin main", "npm publish", "sudo ls"]) {
      expect(classifyShellCommand(cmd).effect).toBe("destructive");
    }
  });

  it("does not call standard read/test/build commands destructive", () => {
    for (const cmd of ["bun test", "ls -la", "cat README.md", "git status", "npm run build", "tsc --noEmit", "cargo build", "python3 script.py"]) {
      expect(classifyShellCommand(cmd).effect).not.toBe("destructive");
    }
  });
});
