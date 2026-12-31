// Run: bun test packages/tools/tests/skills/shell-result-contract-seam.test.ts --timeout 15000
//
// Seam pin: every path of shell-execute that ran a command (host, Docker
// sandbox, Docker escalation) returns the ShellResult fields from
// @reactive-agents/core, and a command that printed nothing has an empty
// `output`. The text "(no output)" belongs to renderShellResult, not to the
// result.
//
// No container is started: Bun.spawn is replaced for `docker` argv only, and an
// unexpected docker subcommand fails the call.
//
// RED-ON-CUT: put `|| "(no output)"` back on `output` in either Docker path of
// skills/shell-execution.ts and that path's empty-run case fails.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { renderShellResult, type ShellResult } from "@reactive-agents/core";
import { shellExecuteHandler, type ShellExecuteConfig } from "../../src/skills/shell-execution.js";

/** What the fake container prints and how it exits; set per test. */
let container = { stdout: "", stderr: "", exitCode: 0 };
/** Whether `docker info` reports the daemon as available; set per test. */
let dockerAvailable = true;
/** The docker subcommands the handler ran, in order. */
let dockerCalls: string[] = [];
let restoreSpawn: () => void = () => {};

beforeEach(() => {
  container = { stdout: "", stderr: "", exitCode: 0 };
  dockerAvailable = true;
  dockerCalls = [];
  const realSpawn = Bun.spawn.bind(Bun);
  const fakeSpawn = (cmd: string[], options?: Parameters<typeof Bun.spawn>[1]) => {
    if (cmd[0] !== "docker") return realSpawn(cmd, options);
    const subcommand = cmd[1] ?? "";
    dockerCalls.push(subcommand);
    if (subcommand === "info" && !dockerAvailable) {
      return realSpawn(["/bin/sh", "-c", "exit 1"], options);
    }
    if (subcommand === "start") {
      const script = 'printf %s "$1"; printf %s "$2" >&2; exit "$3"';
      const { stdout, stderr, exitCode } = container;
      return realSpawn(["/bin/sh", "-c", script, "sh", stdout, stderr, String(exitCode)], options);
    }
    // `ps` is the background reaper; an empty listing means nothing to remove.
    const known = ["info", "image", "create", "rm", "ps"].includes(subcommand);
    return realSpawn(["/bin/sh", "-c", known ? "exit 0" : "exit 97"], options);
  };
  const spy = spyOn(Bun, "spawn").mockImplementation(fakeSpawn as typeof Bun.spawn);
  restoreSpawn = () => spy.mockRestore();
});

afterEach(() => restoreSpawn());

type DockerFields = { readonly dockerSandboxed?: true; readonly dockerEscalated?: true; readonly error?: string };

const run = async (config: ShellExecuteConfig, command: string) =>
  (await Effect.runPromise(shellExecuteHandler(config)({ command }))) as ShellResult & DockerFields;

const expectShellResult = (result: ShellResult, expected: Pick<ShellResult, "output" | "stderr" | "exitCode">) => {
  expect(result).toMatchObject({ ...expected, truncated: false });
  expect(typeof result.executed).toBe("boolean");
};

describe("shell-execute result contract: host", () => {
  const host: ShellExecuteConfig = { sandbox: "host" };

  test("a run with stdout, stderr and a non-zero exit has every ShellResult field", async () => {
    const result = await run(host, "echo out; ls ./missing-file");
    expect(result.output).toBe("out\n");
    expect(result.stderr).toContain("missing-file");
    expect(result.exitCode).not.toBe(0);
    expect(result.truncated).toBe(false);
    expect(result.executed).toBe(true);
    expect(dockerCalls).toEqual([]);
  });

  test("a run that printed nothing has an empty output", async () => {
    expectShellResult(await run(host, "true"), { output: "", stderr: "", exitCode: 0 });
  });
});

describe.each([
  ["Docker sandbox", { sandbox: "docker" }, "echo hi", "dockerSandboxed"],
  [
    "Docker escalation",
    { sandbox: "host", additionalCommands: ["node"], dockerEscalation: { enabled: true } },
    'node --eval "1"',
    "dockerEscalated",
  ],
] as const)("shell-execute result contract: %s", (_name, config, command, marker) => {
  test("a run with stdout, stderr and a non-zero exit has every ShellResult field", async () => {
    container = { stdout: "out", stderr: "boom", exitCode: 3 };
    const result = await run(config, command);
    expect(result[marker]).toBe(true);
    expect(result.executed).toBe(true);
    expect((result as { success?: boolean }).success).toBe(false);
    expect(result.error).toBe("boom");
    expect(dockerCalls).toContain("start");
    expectShellResult(result, { output: "out", stderr: "boom", exitCode: 3 });
    expect(renderShellResult(result)).toBe("out\n\n[stderr]\nboom\n\n[exit code 3]");
  }, 15000);

  test("returns executed: false when Docker is unavailable", async () => {
    dockerAvailable = false;
    const result = await run(config, command);
    expect(result[marker]).toBe(true);
    expect(result.executed).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain("Docker is not available");
  }, 15000);

  test("a run that printed nothing has an empty output", async () => {
    const result = await run(config, command);
    expect(result[marker]).toBe(true);
    expect(result.executed).toBe(true);
    expect(dockerCalls).toContain("start");
    expectShellResult(result, { output: "", stderr: "", exitCode: 0 });
  }, 15000);
});
