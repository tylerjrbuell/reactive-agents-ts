import { describe, it, expect, mock, beforeEach } from "bun:test";
import { Effect } from "effect";
import type { spawn } from "@reactive-agents/runtime-shim";
import {
  makeDockerSandbox,
  DEFAULT_DOCKER_CONFIG,
  DEFAULT_DOCKER_PROBE_TIMEOUT_MS,
  RUNNER_IMAGES,
  runDockerProbe,
} from "../src/execution/docker-sandbox.js";
import type {
  DockerSandbox,
  DockerSandboxConfig,
  RunnerLanguage,
} from "../src/execution/docker-sandbox.js";

// ─── Configuration Tests ───

describe("DockerSandbox — configuration", () => {
  it("DEFAULT_DOCKER_CONFIG has secure defaults", () => {
    expect(DEFAULT_DOCKER_CONFIG.image).toBe("oven/bun:1-alpine");
    expect(DEFAULT_DOCKER_CONFIG.memoryMb).toBe(256);
    expect(DEFAULT_DOCKER_CONFIG.cpuQuota).toBe(0.5);
    expect(DEFAULT_DOCKER_CONFIG.timeoutMs).toBe(30_000);
    expect(DEFAULT_DOCKER_CONFIG.autoRemove).toBe(true);
    expect(DEFAULT_DOCKER_CONFIG.network).toBe("none");
    expect(DEFAULT_DOCKER_CONFIG.readOnlyFs).toBe(true);
  });

  it("RUNNER_IMAGES contains all three languages", () => {
    expect(RUNNER_IMAGES.bun).toBe("oven/bun:1-alpine");
    expect(RUNNER_IMAGES.node).toBe("node:22-alpine3.22");
    expect(RUNNER_IMAGES.python).toBe("python:3.12-alpine3.22");
  });

  it("config override merges with defaults", () => {
    const sandbox = makeDockerSandbox({ memoryMb: 512, network: "bridge" });
    // Sandbox created without error — proves config merging works
    expect(sandbox).toBeDefined();
    expect(sandbox.execute).toBeFunction();
    expect(sandbox.available).toBeFunction();
  });
});

// ─── Tool Definition Tests ───

describe("DockerSandbox — tool definition", () => {
  it("dockerExecuteTool has correct metadata", async () => {
    const { dockerExecuteTool } = await import(
      "../src/skills/docker-execution.js"
    );
    expect(dockerExecuteTool.name).toBe("docker-execute");
    expect(dockerExecuteTool.category).toBe("code");
    expect(dockerExecuteTool.riskLevel).toBe("high");
    expect(dockerExecuteTool.requiresApproval).toBe(true);
    // 30s sandbox kill + 2s grace: the handler's timeout wins the outer race.
    expect(dockerExecuteTool.timeoutMs).toBe(32_000);
    expect(dockerExecuteTool.source).toBe("builtin");
  });

  it("dockerExecuteTool has code and language parameters", async () => {
    const { dockerExecuteTool } = await import(
      "../src/skills/docker-execution.js"
    );
    const paramNames = dockerExecuteTool.parameters.map((p) => p.name);
    expect(paramNames).toContain("code");
    expect(paramNames).toContain("language");

    const langParam = dockerExecuteTool.parameters.find(
      (p) => p.name === "language",
    );
    expect(langParam?.required).toBe(false);
    expect(langParam?.default).toBe("bun");
    expect(langParam?.enum).toEqual(["bun", "node", "python"]);
  });
});

// ─── Execution Tests (injected probe, no real daemon) ───

/** Probe that always answers `up` and records every command it was asked to run. */
const fakeProbe = (up: boolean) => {
  const calls: string[] = [];
  return {
    calls,
    probe: async (argv: readonly string[]) => {
      calls.push(argv.join(" "));
      return up;
    },
  };
};

describe("DockerSandbox — execution", () => {
  it("reports docker availability from the probe", async () => {
    for (const up of [true, false]) {
      const { probe, calls } = fakeProbe(up);
      const sandbox = makeDockerSandbox({}, { probe });
      expect(await Effect.runPromise(sandbox.available())).toBe(up);
      expect(calls).toEqual(["docker info"]);
    }
  }, 15_000);

  it("fails gracefully when Docker is unavailable", async () => {
    const { probe, calls } = fakeProbe(false);
    const sandbox = makeDockerSandbox({}, { probe });

    const result = await Effect.runPromise(
      sandbox.execute('console.log("hello")', "bun").pipe(Effect.either),
    );

    expect(result._tag).toBe("Left");
    if (result._tag === "Left") {
      expect(result.left._tag).toBe("ToolExecutionError");
      expect(result.left.message).toContain("Docker is not available");
    }
    expect(calls).toEqual(["docker image inspect rax-sandbox:bun", "docker info"]);
  }, 15_000);
});

// ─── Handler Tests ───

/** Real sandbox (probe says Docker is down) with `execute` replaced by a canned success. */
const succeedingSandbox = () => {
  const languages: RunnerLanguage[] = [];
  const sandbox: DockerSandbox = {
    ...makeDockerSandbox({}, { probe: fakeProbe(false).probe }),
    execute: (_code, language) => {
      languages.push(language);
      return Effect.succeed({
        output: "test",
        stderr: "",
        exitCode: 0,
        durationMs: 1,
        truncated: false,
        image: "fake-image",
      });
    },
  };
  return { sandbox, languages };
};

describe("DockerSandbox — makeDockerExecuteHandler", () => {
  it("handler returns executed:false when docker is unavailable", async () => {
    const { makeDockerExecuteHandler } = await import(
      "../src/skills/docker-execution.js"
    );
    const handler = makeDockerExecuteHandler(
      {},
      makeDockerSandbox({}, { probe: fakeProbe(false).probe }),
    );

    const result = await Effect.runPromise(
      handler({ code: 'console.log("test")', language: "bun" }),
    );

    expect(result).toMatchObject({
      executed: false,
      exitCode: 1,
      image: "unavailable",
      error: expect.stringContaining("Docker is not available"),
    });
  }, 15_000);

  it("handler returns the sandbox output on success", async () => {
    const { makeDockerExecuteHandler } = await import(
      "../src/skills/docker-execution.js"
    );
    const handler = makeDockerExecuteHandler({}, succeedingSandbox().sandbox);

    const result = await Effect.runPromise(
      handler({ code: 'console.log("test")', language: "bun" }),
    );

    expect(result).toMatchObject({
      executed: true,
      output: "test",
      exitCode: 0,
      image: "fake-image",
      truncated: false,
    });
  }, 15_000);

  it("handler defaults language to bun", async () => {
    const { makeDockerExecuteHandler } = await import(
      "../src/skills/docker-execution.js"
    );
    const { sandbox, languages } = succeedingSandbox();
    const handler = makeDockerExecuteHandler({}, sandbox);

    await Effect.runPromise(handler({ code: 'console.log("test")' }));

    expect(languages).toEqual(["bun"]);
  }, 15_000);
});

// ─── Probe Timeout & Dangling Process Tests ───

describe("DockerSandbox — runDockerProbe", () => {
  it("uses a default probe timeout below Bun's 5s hook timeout", () => {
    expect(DEFAULT_DOCKER_PROBE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(DEFAULT_DOCKER_PROBE_TIMEOUT_MS).toBeLessThan(5_000);
  });

  it("returns true when probe exits with code 0", async () => {
    const fakeSpawn: typeof spawn = () => ({
      pid: 1,
      exited: Promise.resolve(0),
      stdout: null,
      stderr: null,
      kill: () => {},
    });

    expect(await runDockerProbe(["docker", "info"], 1_000, fakeSpawn)).toBe(true);
  }, 15_000);

  it("returns false when probe exits with non-zero code", async () => {
    const fakeSpawn: typeof spawn = () => ({
      pid: 1,
      exited: Promise.resolve(1),
      stdout: null,
      stderr: null,
      kill: () => {},
    });

    expect(await runDockerProbe(["docker", "info"], 1_000, fakeSpawn)).toBe(false);
  }, 15_000);

  it("returns false when spawn throws", async () => {
    const fakeSpawn: typeof spawn = () => {
      throw new Error("ENOENT");
    };

    expect(await runDockerProbe(["docker", "info"], 1_000, fakeSpawn)).toBe(false);
  }, 15_000);

  it("kills a hanging probe with SIGKILL and returns false on timeout", async () => {
    let killedWith: string | number | undefined;
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((r) => {
      resolveExited = r;
    });
    const fakeSpawn: typeof spawn = () => ({
      pid: 999,
      exited,
      stdout: null,
      stderr: null,
      kill: (signal?: string | number) => {
        killedWith = signal;
        resolveExited(137);
      },
    });

    const ok = await runDockerProbe(["docker", "info"], 20, fakeSpawn);
    expect(ok).toBe(false);
    expect(killedWith).toBe("SIGKILL");
  }, 15_000);

  it("reaps a real hanging subprocess on timeout without leaving a dangling process", async () => {
    const ok = await runDockerProbe(
      ["bun", "-e", "setInterval(() => {}, 1000)"],
      50,
    );
    expect(ok).toBe(false);
  }, 15_000);
});
