// Seam pin: a configured shell timeout (ShellExecuteConfig.timeoutMs) is honored
// end to end. ToolService races every handler against the DEFINITION timeout,
// so a definition hard-coded at 30s silently capped `terminal.timeoutMs` above
// 30s (runtime-warden finding 2026-11-06). The definition must follow the
// config, with a grace margin so the handler's own kill (and its partial
// output) wins the race against the outer ToolService timeout.
import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Layer, TestClock, TestContext } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { ToolService, ToolServiceLive } from "../../src/tool-service.js";
import {
  SHELL_TIMEOUT_GRACE_MS,
  shellExecuteToolFor,
} from "../../src/skills/shell-execute-definition.js";
import { shellExecuteHandler, type ShellExecuteConfig } from "../../src/skills/shell-execution.js";
import { runHostShell, shellExitOutcome } from "../../src/skills/shell-host-process.js";
import { tmpdir } from "node:os";
import { HANDLER_TIMEOUT_GRACE_MS } from "../../src/skills/timeout-grace.js";
import { codeExecuteHandler, codeExecuteToolFor } from "../../src/skills/code-execution.js";
import { dockerExecuteTool } from "../../src/skills/docker-execution.js";
import { DEFAULT_DOCKER_CONFIG } from "../../src/execution/docker-sandbox.js";

const TestToolLayer = ToolServiceLive.pipe(Layer.provide(EventBusLive));

const runShell = (config: ShellExecuteConfig, command: string) =>
  Effect.gen(function* () {
    const tools = yield* ToolService;
    yield* tools.register(shellExecuteToolFor(config), shellExecuteHandler(config));
    return yield* tools.execute({
      toolName: "shell-execute",
      arguments: { command },
      agentId: "agent-1",
      sessionId: "session-1",
    });
  });

describe("shellExecuteToolFor — timeout follows config", () => {
  test("a configured timeout above 30s raises the definition timeout above it", () => {
    expect(shellExecuteToolFor({ timeoutMs: 60_000 }).timeoutMs).toBeGreaterThan(60_000);
  });

  test("definition timeout = configured timeout + grace margin", () => {
    expect(shellExecuteToolFor({ timeoutMs: 2_000 }).timeoutMs).toBe(2_000 + SHELL_TIMEOUT_GRACE_MS);
    expect(shellExecuteToolFor({ timeoutMs: 1_000 }).timeoutMs).toBe(1_000 + SHELL_TIMEOUT_GRACE_MS);
  });

  test("default keeps the handler's 30s kill, with the outer race just behind it", () => {
    expect(shellExecuteToolFor().timeoutMs).toBe(30_000 + SHELL_TIMEOUT_GRACE_MS);
  });

  test("grace margin is small and positive", () => {
    expect(SHELL_TIMEOUT_GRACE_MS).toBeGreaterThan(0);
    expect(SHELL_TIMEOUT_GRACE_MS).toBeLessThanOrEqual(5_000);
  });
});

describe("ToolService + shell-execute — configured timeout honored end to end", () => {
  test("a run past 30s but under the configured 60s is not cut by ToolService", async () => {
    // TestClock drives only the outer ToolService race; the real command takes
    // ~0.3s of wall time. Advancing the virtual clock 31s simulates a command
    // that outlives the old hard-coded 30s definition timeout.
    const program = Effect.gen(function* () {
      const fiber = yield* Effect.fork(
        runShell({ timeoutMs: 60_000, additionalCommands: ["sleep"] }, "sleep 0.3"),
      );
      yield* TestClock.adjust("31 seconds");
      return yield* Fiber.join(fiber);
    });
    const result = await Effect.runPromise(
      program.pipe(Effect.provide(TestToolLayer), Effect.provide(TestContext.TestContext)),
    );
    expect(result.success).toBe(true);
    expect((result.result as { executed: boolean }).executed).toBe(true);
  });

  test("the handler's own kill wins the race: a 1s config returns the handler result with success:false", async () => {
    const start = Date.now();
    const result = await Effect.runPromise(
      runShell(
        { timeoutMs: 1_000, additionalCommands: ["sleep"] },
        "sleep 0.6 && sleep 0.6 && sleep 0.6",
      ).pipe(Effect.provide(TestToolLayer)),
    );
    const elapsed = Date.now() - start;
    // Handler killed the process at ~1s; ToolService did not raise a timeout,
    // and surfaces the killed run as a failed observation (success: false).
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe("timed-out");
    expect((result.result as { executed: boolean }).executed).toBe(true);
    expect((result.result as { exitCode: number }).exitCode).not.toBe(0);
    expect(elapsed).toBeLessThan(1_000 + SHELL_TIMEOUT_GRACE_MS);
  });
});

// Timeout follow-ups (2026-11-06): the host kill reached only `sh`, so a
// grandchild holding the stdout pipe (`… | sleep 5`) kept the read open past
// the kill; and a timed-out run looked like any other non-zero exit to the
// model. The kill now targets the process group, and the result carries
// `timedOut: true` plus a short note.
describe("runHostShell — timeout kills the process group", () => {
  test("a pipe-holding grandchild cannot outlive a 1s kill", async () => {
    const start = Date.now();
    const result = await runHostShell({
      command: "echo partial; sleep 5 | sleep 5",
      cwd: tmpdir(),
      path: process.env.PATH ?? "/usr/bin:/bin",
      timeoutMs: 1_000,
      homeInCwd: false,
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(3_000);
    expect(result.stdout).toContain("partial");
    expect(result.timedOut).toBe(true);
  });

  test("a command that finishes in time is not marked timed out", async () => {
    const result = await runHostShell({
      command: "echo done",
      cwd: tmpdir(),
      path: process.env.PATH ?? "/usr/bin:/bin",
      timeoutMs: 5_000,
      homeInCwd: false,
    });
    expect(result.stdout).toContain("done");
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
  });
});

// Same tie as shell had: each handler killed at exactly its definition
// timeout, so ToolService's outer race could fire first and drop the handler's
// own result. The outer race must run strictly after the handler's kill.
describe("handler kill runs before the ToolService race (no timeout ties)", () => {
  test("code-execute: definition timeout = 30s host kill + grace", () => {
    expect(codeExecuteToolFor().timeoutMs).toBe(30_000 + HANDLER_TIMEOUT_GRACE_MS);
  });

  test("docker-execute: definition timeout = default sandbox kill + grace", () => {
    expect(dockerExecuteTool.timeoutMs).toBe(DEFAULT_DOCKER_CONFIG.timeoutMs + HANDLER_TIMEOUT_GRACE_MS);
  });

  test("shell grace is the shared grace", () => {
    expect(SHELL_TIMEOUT_GRACE_MS).toBe(HANDLER_TIMEOUT_GRACE_MS);
  });
});

// code-execute had the shell's old defect: the timeout killed only `bun`, so a
// child the code spawned (holding stdout) kept the read open past the kill,
// and a timed-out run came back as a bare non-zero exit.
describe("code-execute (host) — a timeout kills the process group and is marked", () => {
  test("a stdout-holding child cannot outlive a 1s kill; result is timedOut with partial output", async () => {
    const code = [
      "console.log('partial');",
      "require('node:child_process').spawn('sleep', ['30'], { stdio: 'inherit' });",
      "await new Promise(() => {});",
    ].join(" ");
    const start = Date.now();
    const r = (await Effect.runPromise(
      codeExecuteHandler({ sandbox: "host", timeoutMs: 1_000 })({ code }),
    )) as { executed: boolean; timedOut?: boolean; error?: string; output?: string };
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(r.executed).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(r.error).toContain("timed out after 1000ms");
    expect(r.output).toContain("partial");
  }, 20_000);

  test("code that finishes in time carries no timeout marker", async () => {
    const r = (await Effect.runPromise(
      codeExecuteHandler({ sandbox: "host", timeoutMs: 5_000 })({ code: "return 1" }),
    )) as { executed: boolean; timedOut?: boolean };
    expect(r.executed).toBe(true);
    expect(r.timedOut).toBeUndefined();
  });

  test("definition timeout follows the configured kill", () => {
    expect(codeExecuteToolFor({ timeoutMs: 5_000 }).timeoutMs).toBe(5_000 + HANDLER_TIMEOUT_GRACE_MS);
  });
});

describe("shell-execute — a timed-out run is marked for the model", () => {
  test("result carries timedOut: true, success: false, failureKind: timed-out, and non-retryable note", async () => {
    const result = await Effect.runPromise(
      runShell(
        { timeoutMs: 1_000, additionalCommands: ["sleep"] },
        "sleep 0.6 && sleep 0.6 && sleep 0.6",
      ).pipe(Effect.provide(TestToolLayer)),
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe("timed-out");
    const r = result.result as {
      executed: boolean;
      success?: boolean;
      failureKind?: string;
      timedOut?: boolean;
      note?: string;
    };
    expect(r.executed).toBe(true);
    expect(r.success).toBe(false);
    expect(r.failureKind).toBe("timed-out");
    expect(r.timedOut).toBe(true);
    expect(r.note).toContain("timed out after 1000ms");
    expect(r.note?.toLowerCase()).toContain("do not retry");
  });

  test("a normal run carries no timeout marker", async () => {
    const result = await Effect.runPromise(
      runShell({ timeoutMs: 5_000 }, "echo ok").pipe(Effect.provide(TestToolLayer)),
    );
    expect(result.success).toBe(true);
    const r = result.result as { timedOut?: boolean; note?: string };
    expect(r.timedOut).toBeUndefined();
    expect(r.note).toBeUndefined();
  });

  test("literal sleep exceeding configured timeout is rejected upfront before execution and approval", async () => {
    const classifierDef = shellExecuteToolFor({ allowlistMode: "classifier", timeoutMs: 30_000 });
    const preflightErr = classifierDef.preflight?.({ command: "sleep 90" });
    expect(preflightErr).toBeDefined();
    expect(preflightErr).toContain("90");
    expect(preflightErr).toContain("30");

    // Short sleep under timeout is not rejected by preflight
    expect(classifierDef.preflight?.({ command: "sleep 2" })).toBeUndefined();
    // Background sleep is not rejected by foreground timeout check
    expect(classifierDef.preflight?.({ command: "sleep 90", background: true })).toBeUndefined();

    // Handler also rejects immediately without waiting for timeoutMs
    const start = Date.now();
    const res = await Effect.runPromise(
      runShell({ timeoutMs: 1_000, additionalCommands: ["sleep"] }, "sleep 5").pipe(
        Effect.provide(TestToolLayer),
      ),
    );
    expect(Date.now() - start).toBeLessThan(500);
    expect(res.success).toBe(false);
    expect(res.failureKind).toBe("refused");
    const payload = res.result as { executed: boolean; success: boolean; error?: string };
    expect(payload.executed).toBe(false);
    expect(payload.success).toBe(false);
    expect(payload.error).toContain("5");
    expect(payload.error).toContain("1");
  });
});

describe("shell-execute — non-zero exit code honesty", () => {
  test("exit code >= 2 (e.g. exit 5 stderr-only) returns ToolOutput success: false and executed: true", async () => {
    const res = await Effect.runPromise(
      runShell(
        { timeoutMs: 5_000, additionalCommands: ["bun"] },
        `bun -e "console.error('jq: error'); process.exit(5)"`,
      ).pipe(Effect.provide(TestToolLayer)),
    );
    expect(res.success).toBe(false);
    const payload = res.result as {
      executed: boolean;
      success?: boolean;
      exitCode: number;
      output: string;
      stderr: string;
    };
    expect(payload.executed).toBe(true);
    expect(payload.success).toBe(false);
    expect(payload.exitCode).toBe(5);
    expect(payload.output).toBe("");
    expect(payload.stderr).toContain("jq: error");
  });

  test("exit code 1 with non-empty stderr and empty stdout returns success: false", async () => {
    const res = await Effect.runPromise(
      runShell(
        { timeoutMs: 5_000, additionalCommands: ["bun"] },
        `bun -e "console.error('fatal: not a git repo'); process.exit(1)"`,
      ).pipe(Effect.provide(TestToolLayer)),
    );
    expect(res.success).toBe(false);
    const payload = res.result as {
      executed: boolean;
      success?: boolean;
      exitCode: number;
      output: string;
      stderr: string;
    };
    expect(payload.executed).toBe(true);
    expect(payload.success).toBe(false);
    expect(payload.exitCode).toBe(1);
    expect(payload.output).toBe("");
    expect(payload.stderr).toContain("fatal: not a git repo");
  });

  test("benign exit code 1 with empty stderr (grep no match) returns success: true", async () => {
    const res = await Effect.runPromise(
      runShell({ timeoutMs: 5_000 }, "echo hello | grep nonexistent_pattern").pipe(
        Effect.provide(TestToolLayer),
      ),
    );
    expect(res.success).toBe(true);
    const payload = res.result as {
      executed: boolean;
      success?: boolean;
      exitCode: number;
      stderr: string;
    };
    expect(payload.executed).toBe(true);
    expect(payload.success).toBeUndefined();
    expect(payload.exitCode).toBe(1);
    expect(payload.stderr).toBe("");
  });

  test("shellExitOutcome covers all contract branches", () => {
    const PEEK_HINT =
      "Output was empty due to a parse/filter error; inspect the raw input shape first (e.g. pipe to `head -c 500`) before applying filters.";
    expect(shellExitOutcome(0, "ok", "", false, 5_000)).toEqual({});
    // exitCode === 0 with non-empty stdout stays ok even if upstream emitted stderr (e.g. curl | head SIGPIPE)
    expect(shellExitOutcome(0, "line1\n", "curl: (23) Failed writing body", false, 5_000)).toEqual({});
    // exitCode === 0 with benign non-fatal stderr stays ok
    expect(shellExitOutcome(0, "", "notice: using cached index", false, 5_000)).toEqual({});
    // exitCode === 0 with empty stdout + unambiguous upstream pipeline/parser failure returns success: false
    expect(shellExitOutcome(0, "", "jq: error", false, 5_000)).toEqual({
      success: false,
      note: PEEK_HINT,
    });
    expect(shellExitOutcome(0, "", "jq: parse error: Invalid numeric literal", false, 5_000)).toEqual({
      success: false,
      note: PEEK_HINT,
    });
    expect(shellExitOutcome(0, "", "awk: syntax error at source line 1", false, 5_000)).toEqual({
      success: false,
      note: PEEK_HINT,
    });
    expect(shellExitOutcome(0, "", "sed: -e expression #1, char 2: unterminated", false, 5_000)).toEqual({
      success: false,
      note: PEEK_HINT,
    });
    for (const upstreamErr of [
      "Traceback (most recent call last):\n  File \"<string>\", line 1",
      "SyntaxError: Unexpected token",
      "ReferenceError: foo is not defined",
      "TypeError: Cannot read properties of undefined",
      "curl: (7) Failed to connect to 127.0.0.1 port 9",
      "sh: 1: nonexistent_bin: command not found",
      "cat: missing.json: No such file or directory",
    ]) {
      expect(shellExitOutcome(0, "", upstreamErr, false, 5_000)).toEqual({ success: false });
    }
    expect(shellExitOutcome(5, "", 'jq: error: Cannot index string with string "name"', false, 5_000)).toEqual({
      success: false,
      note: PEEK_HINT,
    });
    expect(shellExitOutcome(1, "", "parse error: Invalid numeric literal", false, 5_000)).toEqual({
      success: false,
      note: PEEK_HINT,
    });
    expect(shellExitOutcome(2, "", "awk: syntax error at source line 1", false, 5_000)).toEqual({
      success: false,
      note: PEEK_HINT,
    });
    expect(shellExitOutcome(1, "", "sed: -e expression #1, char 2: unterminated", false, 5_000)).toEqual({
      success: false,
      note: PEEK_HINT,
    });
    // Non-empty stdout suppresses the empty-output parse hint
    expect(shellExitOutcome(5, "partial", "jq: error: Cannot index string", false, 5_000)).toEqual({ success: false });
    // Non-parse errors stay unaffected (no note)
    expect(shellExitOutcome(2, "partial", "", false, 5_000)).toEqual({ success: false });
    expect(shellExitOutcome(1, "", "fatal error", false, 5_000)).toEqual({ success: false });
    expect(shellExitOutcome(127, "", "sh: 1: foo: not found", false, 5_000)).toEqual({ success: false });
    expect(shellExitOutcome(1, "", "", false, 5_000)).toEqual({});
    expect(shellExitOutcome(1, "diff line", "", false, 5_000)).toEqual({});
    expect(shellExitOutcome(1, "diff line", "warn", false, 5_000)).toEqual({});
    const timed = shellExitOutcome(143, "partial", "", true, 1_000);
    expect(timed.timedOut).toBe(true);
    expect(timed.success).toBe(false);
    expect(timed.failureKind).toBe("timed-out");
    expect(timed.note).toContain("timed out after 1000ms");
  });

  test("stderr-only jq parse failure includes the 1-line raw-input peek hint end-to-end", async () => {
    const res = await Effect.runPromise(
      runShell({ timeoutMs: 5_000 }, `echo '"not-an-object"' | jq '.name'`).pipe(
        Effect.provide(TestToolLayer),
      ),
    );
    expect(res.success).toBe(false);
    const payload = res.result as {
      executed: boolean;
      success?: boolean;
      exitCode: number;
      output: string;
      stderr: string;
      note?: string;
    };
    expect(payload.executed).toBe(true);
    expect(payload.success).toBe(false);
    expect(payload.output.trim()).toBe("");
    expect(payload.stderr).toMatch(/Cannot index/i);
    expect(payload.note).toBe(
      "Output was empty due to a parse/filter error; inspect the raw input shape first (e.g. pipe to `head -c 500`) before applying filters.",
    );
  });

  test("Stage 3b: pipeline with jq: error + empty stdout reports success: false even when final stage exits 0, while printf | head stays success: true", async () => {
    const brokenPipe = await Effect.runPromise(
      runShell({ timeoutMs: 5_000 }, `echo '"not-an-object"' | jq '.name' | sort`).pipe(
        Effect.provide(TestToolLayer),
      ),
    );
    expect(brokenPipe.success).toBe(false);
    const brokenPayload = brokenPipe.result as {
      executed: boolean;
      success?: boolean;
      exitCode: number;
      output: string;
      stderr: string;
    };
    expect(brokenPayload.executed).toBe(true);
    expect(brokenPayload.exitCode).toBe(0);
    expect(brokenPayload.output.trim()).toBe("");
    expect(brokenPayload.stderr).toMatch(/jq:\s*error/i);
    expect(brokenPayload.success).toBe(false);

    const headPipe = await Effect.runPromise(
      runShell({ timeoutMs: 5_000 }, `printf "a\\nb\\n" | head -n 1`).pipe(
        Effect.provide(TestToolLayer),
      ),
    );
    expect(headPipe.success).toBe(true);
    const headPayload = headPipe.result as {
      executed: boolean;
      success?: boolean;
      exitCode: number;
      output: string;
    };
    expect(headPayload.executed).toBe(true);
    expect(headPayload.exitCode).toBe(0);
    expect(headPayload.output).toBe("a\n");
    expect(headPayload.success).toBeUndefined();
  });

  test("CLI flag/subcommand/usage errors with empty stdout and exit 0 return success: false, while preserving warnings and non-empty stdout", () => {
    for (const cliUsageErr of [
      "unknown flag: --limit\n\nUsage:  gh repo <command> [flags]\n",
      "unknown flag: --number\n\nUsage:  gh repo <command> [flags]\n",
      'unknown command "commits" for "gh repo"',
      "unknown shorthand flag: 'z' in -z",
      "error: unknown option 'foo'",
      "grep: unrecognized option '--bad-flag'",
      "ls: invalid option -- 'Z'",
      "flag provided but not defined: -bogus",
      "error: unexpected argument '--nope' found",
      "git: 'bogus' is not a git command.",
      "error: missing required flag --repo",
    ]) {
      expect(shellExitOutcome(0, "", cliUsageErr, false, 5_000)).toEqual({ success: false });
    }

    // Non-empty stdout with stderr warning/notice stays ok on exit 0.
    expect(
      shellExitOutcome(0, "commit-1\n", "unknown flag: --limit\nwarning: ignored", false, 5_000),
    ).toEqual({});
    // Empty stdout with benign non-error stderr warning stays ok on exit 0.
    expect(
      shellExitOutcome(0, "", "warning: deprecated flag --old; use --new instead", false, 5_000),
    ).toEqual({});
    // Benign exit-1 grep/diff preserved.
    expect(shellExitOutcome(1, "", "", false, 5_000)).toEqual({});
    expect(shellExitOutcome(1, "1c1\n< a\n---\n> b\n", "diff: warning", false, 5_000)).toEqual({});
  });

  test("end-to-end pipeline: upstream CLI unknown flag piped to jq exits 0 with empty stdout and reports success: false", async () => {
    const res = await Effect.runPromise(
      runShell(
        { timeoutMs: 5_000, additionalCommands: ["bun"] },
        `bun -e "console.error('unknown flag: --limit\\n\\nUsage:  gh repo <command> [flags]'); process.exit(1)" | jq -r '.[]'`,
      ).pipe(Effect.provide(TestToolLayer)),
    );
    expect(res.success).toBe(false);
    const payload = res.result as {
      executed: boolean;
      success?: boolean;
      exitCode: number;
      output: string;
      stderr: string;
      note?: string;
    };
    expect(payload.executed).toBe(true);
    expect(payload.exitCode).toBe(0);
    expect(payload.output.trim()).toBe("");
    expect(payload.stderr).toContain("unknown flag: --limit");
    expect(payload.success).toBe(false);
    expect(payload.note).toBeUndefined();

    // Non-empty stdout + stderr warning exiting 0 stays success: true.
    const okWarn = await Effect.runPromise(
      runShell(
        { timeoutMs: 5_000, additionalCommands: ["bun"] },
        `bun -e "console.log('ok'); console.error('warning: deprecated flag'); process.exit(0)" | cat`,
      ).pipe(Effect.provide(TestToolLayer)),
    );
    expect(okWarn.success).toBe(true);
    const okPayload = okWarn.result as {
      executed: boolean;
      success?: boolean;
      exitCode: number;
      output: string;
    };
    expect(okPayload.executed).toBe(true);
    expect(okPayload.exitCode).toBe(0);
    expect(okPayload.output.trim()).toBe("ok");
    expect(okPayload.success).toBeUndefined();
  });
});
