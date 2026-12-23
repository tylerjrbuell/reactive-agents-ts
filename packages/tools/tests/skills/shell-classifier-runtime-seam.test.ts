// Run: bun test packages/tools/tests/skills/shell-classifier-runtime-seam.test.ts --timeout 20000
//
// Seam pin for shell-execute under allowlistMode "classifier": credential env
// and PATH follow the programs a command actually runs, heredocs keep their
// newlines, and gh/gws credential stores are secret paths. Strict is unchanged.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

import { checkShellInput, sanitizeCommand } from "../../src/skills/shell-input-denial.js";
import { shellExecuteHandler, shellInputPolicyFor, type ShellExecuteConfig } from "../../src/skills/shell-execution.js";
import { buildHostShellEnv } from "../../src/skills/shell-host-process.js";
import { grantedForRun, invokedPrograms, pathForRun } from "../../src/skills/shell-host-programs.js";
import { isCliCredentialStorePath, isSecretPath } from "../../src/skills/file-root.js";

const classifier: ShellExecuteConfig = { allowlistMode: "classifier" };
const sandbox = os.tmpdir();
const check = (command: string, config?: ShellExecuteConfig) =>
  checkShellInput({ command }, shellInputPolicyFor(config), sandbox);
const run = (command: string, config: ShellExecuteConfig) =>
  Effect.runPromise(shellExecuteHandler(config)({ command })) as Promise<{
    executed: boolean; output?: string; error?: string; exitCode?: number;
  }>;

describe("invokedPrograms", () => {
  it("tokenises: first word per segment, after assignments, basename only", () => {
    expect(invokedPrograms("gh auth status")).toEqual(["gh"]);
    expect(invokedPrograms("FOO=1 /usr/local/bin/gws drive list | jq . && echo done")).toEqual(["gws", "jq", "echo"]);
  });
  it("does not substring-match", () => {
    expect(invokedPrograms("echo gh")).toEqual(["echo"]);
    expect(invokedPrograms("ghost --help")).toEqual(["ghost"]);
    expect(invokedPrograms("cat <<'EOF'\ngh auth\nEOF")).toEqual(["cat"]);
  });
});

describe("grantedForRun (gh / gws credentials)", () => {
  const base = ["ls", "cat", "echo"];
  it("classifier: an invoked gh or gws is granted; echo is not", () => {
    expect(grantedForRun("gh auth status", base, "classifier")).toContain("gh");
    expect(grantedForRun("gws drive list", base, "classifier")).toContain("gws");
    expect(grantedForRun("echo hi", base, "classifier")).toEqual(base);
    expect(grantedForRun("echo gh", base, "classifier")).toEqual(base);
  });
  it("strict / unset: never adds a grant", () => {
    expect(grantedForRun("gh auth status", base, "strict")).toEqual(base);
    expect(grantedForRun("gh auth status", base, undefined)).toEqual(base);
  });
  it("the granted set yields GH_CONFIG_DIR + keyring bus; the ungranted one does not", () => {
    const saved = { ...process.env };
    try {
      delete process.env.GH_TOKEN; delete process.env.GITHUB_TOKEN; delete process.env.GH_CONFIG_DIR;
      process.env.HOME = "/home/real"; delete process.env.XDG_CONFIG_HOME;
      process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
      const gh = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, grantedForRun("gh auth status", base, "classifier"));
      expect(gh.GH_CONFIG_DIR).toBe("/home/real/.config/gh");
      expect(gh.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
      expect(gh.HOME).toBe("/tmp/sbx");
      const echo = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, grantedForRun("echo hi", base, "classifier"));
      expect(echo.GH_CONFIG_DIR).toBeUndefined();
      expect(echo.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe("buildHostShellEnv never inherits model keys or the Cortex run token", () => {
  it("drops ANTHROPIC / OPENAI / GEMINI keys and CORTEX_RUN_TOKEN even for granted gh + gws", () => {
    const keys = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "CORTEX_RUN_TOKEN"] as const;
    const saved = keys.map((k) => process.env[k]);
    for (const k of keys) process.env[k] = "secret";
    try {
      const env = buildHostShellEnv("/usr/bin", "/tmp/sbx", undefined, ["gh", "gws"]);
      for (const k of keys) expect(env[k]).toBeUndefined();
    } finally {
      keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
    }
  });
});

describe("PATH for invoked programs (classifier only)", () => {
  let bin = "";
  let savedPath: string | undefined;
  beforeEach(() => {
    bin = mkdtempSync(join(os.tmpdir(), "rax-hostbin-"));
    writeFileSync(join(bin, "rxprobe"), '#!/bin/sh\necho "probe-ok HOME=$HOME"\n');
    chmodSync(join(bin, "rxprobe"), 0o755);
    savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath ?? ""}`;
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(bin, { recursive: true, force: true });
  });

  it("pathForRun adds the host dir of an invoked program, not of an uninvoked one", () => {
    expect(pathForRun("rxprobe --x", "/usr/bin:/bin", "classifier").split(":")).toContain(bin);
    expect(pathForRun("echo hi", "/usr/bin:/bin", "classifier")).toBe("/usr/bin:/bin");
    expect(pathForRun("rxprobe --x", "/usr/bin:/bin", "strict")).toBe("/usr/bin:/bin");
  });

  it("classifier runs a user-local program (no 127) with HOME still the sandbox", async () => {
    const r = await run("rxprobe", classifier);
    expect(r.executed).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("probe-ok");
    expect(r.output).not.toContain(`HOME=${os.homedir()}\n`);
  });

  it("strict mode keeps the host PATH out: the program is refused by the allow-list", async () => {
    const r = await run("rxprobe", {});
    expect(r.executed).toBe(false);
  });
});

describe("heredocs", () => {
  it("sanitizeCommand keeps newlines for a single trailing heredoc, collapses everything else", () => {
    expect(sanitizeCommand("cat <<EOF\nhello\nworld\nEOF")).toBe("cat <<EOF\nhello\nworld\nEOF");
    expect(sanitizeCommand("cat <<EOF\r\nhi\r\nEOF")).toBe("cat <<EOF\nhi\nEOF");
    expect(sanitizeCommand("cat <<-'EOF'\n\thi\n\tEOF")).toBe("cat <<-'EOF'\n\thi\n\tEOF");
    expect(sanitizeCommand("echo a\necho b")).toBe("echo a echo b");
    expect(sanitizeCommand('echo "<<EOF"\nrm x\nEOF')).toBe('echo "<<EOF" rm x EOF');
    expect(sanitizeCommand("cat <<EOF\nhi\nEOF\nrm -rf x")).toBe("cat <<EOF hi EOF rm -rf x");
    expect(sanitizeCommand("cat <<EOF \\\nhi\nEOF")).not.toContain("\n");
    expect(sanitizeCommand("cat <<A <<B\nx\nA\nB")).not.toContain("\n");
  });

  it("returns the exact multiline output", async () => {
    const r = await run("cat <<EOF\nhello\nworld\nEOF", classifier);
    expect(r.executed).toBe(true);
    expect(r.output).toBe("hello\nworld\n");
  });

  it("an unquoted body cannot hide an expansion behind an apostrophe; a quoted delimiter allows $", () => {
    expect(check("cat <<EOF\nit's $HOME\nEOF", classifier).denied).toBe(true);
    expect(check("cat <<'EOF'\nit's $HOME\nEOF", classifier).denied).toBe(false);
  });

  it("denial still scans the full text, body included", () => {
    const v = check("sh <<EOF\nrm -rf /\nEOF", classifier);
    expect(v.denied).toBe(true);
  });
});

describe("gh / gws credential stores are secret paths", () => {
  it("file tools and shell path guard refuse .config/gh and .config/gws", () => {
    expect(isSecretPath("/work", "/home/u/.config/gh/hosts.yml")).toBe(true);
    expect(isSecretPath("/work", "/home/u/.config/gws/credentials.enc")).toBe(true);
    expect(isSecretPath("/work", "/work/src/gh/index.ts")).toBe(false);
    expect(isCliCredentialStorePath("/home/u/.config/gh")).toBe(true);
    expect(isCliCredentialStorePath("/home/u/.config/other/gh")).toBe(false);
    for (const cmd of ["cat ~/.config/gh/hosts.yml", "cat /home/u/.config/gws/credentials.enc"]) {
      expect(check(cmd, classifier).denied).toBe(true);
    }
  });
});
