// Run: bun test packages/tools/tests/skills/shell-result-contract-seam.test.ts --timeout 15000
//
// Seam pin: every path of shell-execute that ran a command (host, Docker
// sandbox, Docker escalation) returns the ShellResult fields from
// @reactive-agents/core, and a command that printed nothing has an empty
// `output`. The text "(no output)" belongs to renderShellResult, not to the
// result.
//
// No container is started: see helpers/fake-docker.ts.
//
// RED-ON-CUT: put `|| "(no output)"` back on `output` in either Docker path of
// skills/shell-execution.ts and that path's empty-run case fails.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { renderShellResult, type ShellResult } from "@reactive-agents/core";
import { shellExecuteHandler, type ShellExecuteConfig } from "../../src/skills/shell-execution.js";
import { installFakeDocker, type FakeDocker } from "../helpers/fake-docker.js";

let docker: FakeDocker;
/** The docker subcommands the handler ran, in order. */
const dockerCalls = () => docker.calls.map((call) => call[1]);

beforeEach(() => {
  docker = installFakeDocker();
});

afterEach(() => docker.restore());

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
    expect(dockerCalls()).toEqual([]);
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
    docker.container = { stdout: "out", stderr: "boom", exitCode: 3 };
    const result = await run(config, command);
    expect(result[marker]).toBe(true);
    expect(result.executed).toBe(true);
    expect((result as { success?: boolean }).success).toBe(false);
    expect(result.error).toBe("boom");
    expect(dockerCalls()).toContain("start");
    expectShellResult(result, { output: "out", stderr: "boom", exitCode: 3 });
    expect(renderShellResult(result)).toBe("out\n\n[stderr]\nboom\n\n[exit code 3]");
  }, 15000);

  test("returns executed: false when Docker is unavailable", async () => {
    docker.available = false;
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
    expect(dockerCalls()).toContain("start");
    expectShellResult(result, { output: "", stderr: "", exitCode: 0 });
  }, 15000);
});
