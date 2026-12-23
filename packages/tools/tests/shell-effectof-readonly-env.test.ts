import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { readFileSync } from "node:fs";
import { resolveToolEffect } from "../src/read-only.js";
import { shellExecuteTool, shellExecuteToolFor } from "../src/skills/shell-execute-definition.js";
import { scopedShellToolFor, createReadOnlyShellTool, readOnlyShellConfig } from "../src/skills/scoped-shell.js";
import { shellExecuteHandler } from "../src/skills/shell-execution.js";
import { buildHostShellEnv } from "../src/skills/shell-host-process.js";
import { isAllowedShellEnvKey, sanitizeShellEnv } from "../src/skills/shell-run-config.js";
import { makeToolPolicyGate } from "../src/governance/tool-policy-gate.js";
import { resolvePosturePolicyConfig } from "../src/governance/approval-posture.js";

const effectOf = (command: string, def = shellExecuteTool) => resolveToolEffect(def, { command });

describe("shell-execute effectOf", () => {
  test("read: ls, git log, rg, jq, pipelines of readers", () => {
    for (const c of ["ls -la", "git log --oneline -5", "rg foo src", "jq . package.json", "git status && ls | wc -l"]) {
      expect(effectOf(c)).toBe("read");
    }
  });

  test("write: workspace-local mutations", () => {
    for (const c of ["mkdir -p out", "cp a b", "touch x", "echo hi > out.txt", "git commit -m x"]) {
      expect(effectOf(c)).toBe("write");
    }
  });

  test("destructive: rm and force push", () => {
    expect(effectOf("rm -rf build")).toBe("destructive");
    expect(effectOf("git push --force origin main")).toBe("destructive");
  });

  test("unknown: code runners and unrecognized programs", () => {
    for (const c of ["bun test", "node script.js", "python3 x.py", "frobnicate --now"]) {
      expect(effectOf(c)).toBe("unknown");
    }
  });

  test("missing or non-string command is unknown, never read", () => {
    expect(resolveToolEffect(shellExecuteTool, {})).toBe("unknown");
    expect(resolveToolEffect(shellExecuteTool, { command: 7 })).toBe("unknown");
  });

  test("trustedCommands lifts a matching runner to write, never a destructive one", () => {
    const def = shellExecuteToolFor({ trustedCommands: ["bun test", "rm"] });
    expect(effectOf("bun test", def)).toBe("write");
    expect(effectOf("bun run evil", def)).toBe("unknown");
    expect(effectOf("rm -rf x", def)).toBe("destructive");
  });

  test("scoped shell definition carries effectOf from its config", () => {
    const def = scopedShellToolFor(["git", "gh"], { trustedCommands: ["git commit"] });
    expect(effectOf("git log", def)).toBe("read");
    expect(effectOf("git push --force", def)).toBe("destructive");
  });

  test("requiresApproval is unchanged without a gate", () => {
    expect(shellExecuteTool.requiresApproval).toBe(true);
    expect(scopedShellToolFor(["git"]).requiresApproval).toBe(false);
  });
});

describe("read-only shell preset", () => {
  const tool = createReadOnlyShellTool({ cwd: "/tmp/rax-ro-test" });
  const run = (command: string) =>
    Effect.runPromise(tool.handler({ command }) as Effect.Effect<Record<string, unknown>, never>);

  test("refuses non-read commands before execution, fail-closed", async () => {
    for (const c of ["rm -rf x", "sed -i s/a/b/ f", "echo hi > f.txt", "bash -c 'ls'", "node -e 1", "bun test", "mkdir d"]) {
      const out = await run(c);
      expect(out.executed).toBe(false);
      expect(out.success).toBe(false);
      expect(String(out.error)).toContain("Read-only shell");
    }
  });

  test("runs a read command", async () => {
    const out = await run("echo hello");
    expect(out.executed).toBe(true);
    expect(String(out.output)).toContain("hello");
  });

  test("preflight refuses the same commands the handler refuses", () => {
    expect(tool.definition.preflight?.({ command: "rm x" })).toContain("Read-only shell");
    expect(tool.definition.preflight?.({ command: "ls" })).toBeUndefined();
    expect(tool.definition.preflight?.({ command: "rg foo" })).toBeUndefined();
  });

  test("config drops approval, trusted and background lifts", () => {
    const cfg = readOnlyShellConfig({ approvalCommands: ["git push"], trustedCommands: ["bun test"] });
    expect(cfg.readOnlyShell).toBe(true);
    expect(cfg.approvalCommands).toBeUndefined();
    expect(cfg.trustedCommands).toBeUndefined();
  });

  test("read-only posture gate allows readers with 0 approvals and denies the rest", async () => {
    const decide = (command: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const gate = yield* makeToolPolicyGate(resolvePosturePolicyConfig("read-only"));
          return (yield* gate.evaluate({
            toolName: "shell-execute",
            riskLevel: "high",
            requiresApproval: false,
            arguments: { command },
            agentId: "a",
            sessionId: "s",
            effect: resolveToolEffect(tool.definition, { command }),
          })).decision;
        }),
      );
    for (const c of ["ls", "git log --oneline", "rg foo", "jq . f.json"]) expect(await decide(c)).toBe("allow");
    for (const c of ["rm x", "sed -i s/a/b/ f", "echo x > f"]) expect(await decide(c)).toBe("deny");
  });
});

describe("shell env", () => {
  test("allowlisted per-run env is passed; dangerous keys are stripped", () => {
    const env = buildHostShellEnv("/usr/bin", "/tmp/h", undefined, [], {
      CORTEX_RUN_TOKEN: "tok",
      CORTEX_URL: "http://localhost:4321",
      PATH: "/evil",
      HOME: "/root",
      LD_PRELOAD: "/x.so",
      LD_LIBRARY_PATH: "/x",
      DYLD_INSERT_LIBRARIES: "/x",
      NODE_OPTIONS: "--require /x",
      BUN_OPTIONS: "--preload /x",
      GIT_SSH_COMMAND: "sh",
      GIT_ASKPASS: "sh",
      BASH_ENV: "/x",
      ENV: "/x",
      IFS: "x",
    });
    expect(env.CORTEX_RUN_TOKEN).toBe("tok");
    expect(env.CORTEX_URL).toBe("http://localhost:4321");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/tmp/h");
    for (const k of ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "BUN_OPTIONS", "GIT_SSH_COMMAND", "GIT_ASKPASS", "BASH_ENV", "ENV", "IFS"]) {
      expect(env[k]).toBeUndefined();
    }
  });

  test("malformed names and NUL values are dropped", () => {
    expect(sanitizeShellEnv({ "A=B": "x", "1X": "y", OK: "a\0b", FINE: "v" })).toEqual({ FINE: "v" });
    expect(isAllowedShellEnvKey("ld_preload")).toBe(false);
    expect(isAllowedShellEnvKey("BASH_FUNC_x%%")).toBe(false);
  });

  test("the child shell sees the env, and not the stripped keys", async () => {
    const handler = shellExecuteHandler({
      cwd: "/tmp/rax-env-test",
      additionalCommands: ["printenv"],
      env: { CORTEX_RUN_TOKEN: "tok-123", CORTEX_URL: "http://c", NODE_OPTIONS: "--bad" },
    });
    const run = (command: string) => Effect.runPromise(handler({ command }) as Effect.Effect<Record<string, unknown>, never>);
    expect(String((await run("printenv CORTEX_RUN_TOKEN")).output)).toContain("tok-123");
    expect(String((await run("printenv CORTEX_URL")).output)).toContain("http://c");
    expect((await run("printenv NODE_OPTIONS")).exitCode).not.toBe(0);
  });
});

describe("RUNNER_PROGRAMS single source", () => {
  test("declared once; shell-command-effect imports it", () => {
    const rules = readFileSync(new URL("../src/skills/shell-command-rules.ts", import.meta.url), "utf8");
    const effect = readFileSync(new URL("../src/skills/shell-command-effect.ts", import.meta.url), "utf8");
    expect(rules).toContain("export const RUNNER_PROGRAMS");
    expect(effect).not.toMatch(/const (RUNNER|WRAPPER)_PROGRAMS/);
    expect(effect).toContain("RUNNER_PROGRAMS");
  });
});
