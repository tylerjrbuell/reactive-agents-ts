// File: src/execution/docker-sandbox.ts
/**
 * Docker Sandbox — runs code in a hardened, isolated Docker container.
 *
 * Security model (12 layers):
 *   1.  Custom minimal images (`rax-sandbox:*`) — no shell, no package manager
 *   2.  Non-root execution (uid 65534, sandbox user)
 *   3.  --cap-drop ALL — zero Linux capabilities
 *   4.  --security-opt no-new-privileges — no privilege escalation
 *   5.  --network none — no network access (defense-in-depth)
 *   6.  --read-only — immutable root filesystem
 *   7.  --tmpfs /tmp (noexec, nosuid, 64 MB) — only writable mount
 *   8.  --pids-limit 50 — fork bomb prevention
 *   9.  --memory / --cpus — resource quotas
 *  10.  Seccomp profile — syscall allowlist (blocks mount, ptrace, bpf, etc.)
 *  11.  Labeled, two-phase container lifecycle (create → attach → always
 *       `rm -f`, incl. on timeout and fiber interruption) plus a stale-container
 *       reaper — see `sandbox-lifecycle.ts`
 *  12.  Output truncation — prevent context flooding from malicious output
 *
 * Falls back to upstream Alpine images when custom images are not built.
 */
import { Effect } from "effect";
import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { errorMessage } from "@reactive-agents/core";
import { spawn } from "@reactive-agents/runtime-shim";
import type { SpawnResult } from "@reactive-agents/runtime-shim";
import { ToolExecutionError, ToolTimeoutError } from "../errors.js";
import {
  attachSandboxContainer,
  buildSandboxCreateArgs,
  createSandboxContainer,
  reapStaleSandboxes,
  removeSandboxContainer,
  sandboxOwnerId,
} from "./sandbox-lifecycle.js";

export { runSandboxEffect } from "./sandbox-lifecycle.js";

// ─── Configuration ───

export interface DockerSandboxConfig {
  /** Base Docker image for execution (overridden by SANDBOX_IMAGES when available). */
  readonly image: string;
  /** Memory limit in MB. */
  readonly memoryMb: number;
  /** CPU quota (1.0 = 1 full core). */
  readonly cpuQuota: number;
  /** Execution timeout in ms. */
  readonly timeoutMs: number;
  /**
   * @deprecated Ignored. Sandbox containers are always removed after the call
   * (`--rm` plus a forced `docker rm -f` on success, failure, timeout and
   * interruption), so a config spread can never leave containers behind.
   */
  readonly autoRemove: boolean;
  /** Network mode: "none" for full isolation, "host" for network access. */
  readonly network: "none" | "host" | "bridge";
  /** Read-only filesystem (prevents writes outside /tmp). */
  readonly readOnlyFs: boolean;
  /** Maximum output characters (stdout + stderr). Prevents context flooding. */
  readonly maxOutputChars: number;
  /** Whether to use the custom seccomp profile for syscall filtering. */
  readonly useSeccomp: boolean;
  /**
   * Whether to prefer the hardened `rax-sandbox:*` images over upstream Alpine images.
   * When true (default), falls back to upstream if custom images are not built.
   */
  readonly preferHardenedImage: boolean;
  /**
   * Image used by {@link DockerSandbox.executeShell} for shell commands. Must
   * contain a POSIX `sh` (the hardened `rax-sandbox:*` images have no shell, so
   * they cannot be used here). Defaults to an Alpine-based image with BusyBox
   * coreutils; supply a richer image if the agent needs git/jq/gh.
   */
  readonly shellImage: string;
}

export const DEFAULT_DOCKER_CONFIG: DockerSandboxConfig = {
  image: "oven/bun:1-alpine",
  memoryMb: 256,
  cpuQuota: 0.5,
  timeoutMs: 30_000,
  autoRemove: true,
  network: "none",
  readOnlyFs: true,
  maxOutputChars: 4000,
  useSeccomp: true,
  preferHardenedImage: true,
  shellImage: "oven/bun:1-alpine",
};

// ─── Prebuilt image names ───

/** Upstream (fallback) Alpine images — used when custom images are not available. */
export const RUNNER_IMAGES = {
  bun: "oven/bun:1-alpine",
  node: "node:22-alpine3.22",
  python: "python:3.12-alpine3.22",
} as const;

/** Hardened custom images — no shell, no package manager, non-root, minimal surface. */
export const SANDBOX_IMAGES = {
  bun: "rax-sandbox:bun",
  node: "rax-sandbox:node",
  python: "rax-sandbox:python",
} as const;

export type RunnerLanguage = keyof typeof RUNNER_IMAGES;

// ─── Seccomp profile path ───

/**
 * Absolute path to the seccomp profile (co-located with Dockerfiles).
 * Lazy — `import.meta.url` is unavailable on some bundled edge runtimes
 * (e.g. workerd), so this must not run at module import time.
 */
export const getSeccompProfilePath = (): string =>
  join(dirname(new URL(import.meta.url).pathname), "sandbox-image", "seccomp-sandbox.json");

/**
 * Resolve the seccomp profile a sandbox run applies. Fails closed: when
 * `useSeccomp` is on and the profile file is missing, the run fails with a
 * `ToolExecutionError` naming the expected path instead of silently running
 * without syscall filtering. `useSeccomp: false` is the explicit opt-out
 * (resolves to `null`, no profile applied).
 */
export const resolveSeccompProfile = (
  useSeccomp: boolean,
  profilePath: string = getSeccompProfilePath(),
): Effect.Effect<string | null, ToolExecutionError> => {
  if (!useSeccomp) return Effect.succeed(null);
  if (existsSync(profilePath)) return Effect.succeed(profilePath);
  return Effect.fail(
    new ToolExecutionError({
      message:
        `Seccomp profile not found at ${profilePath}; refusing to run the Docker sandbox without syscall filtering. ` +
        "Reinstall @reactive-agents/tools, or set useSeccomp: false to opt out explicitly.",
      toolName: "docker-execute",
      cause: undefined,
    }),
  );
};

// ─── Docker Availability & Image Checks ───

/**
 * Default timeout (ms) for quick Docker CLI availability/inspection probes
 * (`docker info`, `docker image inspect`). Kept well below Bun's 5s test-hook
 * timeout so unreachable or slow Docker daemons fail fast without hanging.
 */
export const DEFAULT_DOCKER_PROBE_TIMEOUT_MS = 3_000;

/**
 * Run a short-lived Docker CLI probe command (`docker info`, `docker image inspect`).
 * Bounded by `timeoutMs`: if the process does not exit in time it is killed with
 * `SIGKILL` and awaited so no dangling process is left behind.
 */
export const runDockerProbe = async (
  argv: readonly string[],
  timeoutMs: number = DEFAULT_DOCKER_PROBE_TIMEOUT_MS,
  spawnFn: typeof spawn = spawn,
): Promise<boolean> => {
  let proc: SpawnResult;
  try {
    proc = spawnFn([...argv], {
      stdout: "ignore",
      stderr: "ignore",
    });
  } catch {
    return false;
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already exited */
    }
  }, timeoutMs);

  try {
    const code = await proc.exited;
    return !timedOut && code === 0;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};

/** Answers a Docker CLI availability/inspection command with success or failure. */
export type DockerProbe = (argv: readonly string[]) => Promise<boolean>;

/** Collaborators of {@link makeDockerSandbox} that are not container configuration. */
export interface DockerSandboxDeps {
  /**
   * Replaces {@link runDockerProbe} for every daemon and image check the sandbox
   * makes, so a test can fix the answer without depending on a real daemon.
   */
  readonly probe?: DockerProbe;
}

/** Check if Docker daemon is reachable. */
const isDockerAvailable = (probe: DockerProbe): Promise<boolean> =>
  probe(["docker", "info"]);

/** Check if a specific Docker image exists locally. */
const isImageAvailable = (probe: DockerProbe, image: string): Promise<boolean> =>
  probe(["docker", "image", "inspect", image]);

/**
 * Build a hardened sandbox image from the co-located Dockerfiles.
 * Returns true if the build succeeded.
 */
export const buildSandboxImage = async (
  language: RunnerLanguage,
): Promise<boolean> => {
  const dockerfileDir = join(
    dirname(new URL(import.meta.url).pathname),
    "sandbox-image",
  );
  const dockerfilePath = join(dockerfileDir, `Dockerfile.${language}`);

  if (!existsSync(dockerfilePath)) return false;

  try {
    const proc = spawn(
      ["docker", "build", "-t", SANDBOX_IMAGES[language], "-f", dockerfilePath, dockerfileDir],
      { stdout: "pipe", stderr: "pipe" },
    );
    const code = await proc.exited;
    return code === 0;
  } catch {
    return false;
  }
};

// ─── Docker Sandbox ───

export interface DockerSandbox {
  /** Execute code in a Docker container. */
  readonly execute: (
    code: string,
    language: RunnerLanguage,
    config?: Partial<DockerSandboxConfig>,
  ) => Effect.Effect<DockerExecResult, ToolExecutionError | ToolTimeoutError>;
  /**
   * Execute a shell command in a fully-isolated hardened container: a writable
   * tmpfs working directory (`/work`, ephemeral — no host filesystem is
   * mounted), no network, read-only rootfs, cap-drop ALL, non-root, seccomp. An
   * escape (e.g. `cat <(id)`) is confined to the throwaway container and cannot
   * touch the host. Output returns via stdout. Fails if Docker is unavailable.
   */
  readonly executeShell: (
    command: string,
    config?: Partial<DockerSandboxConfig>,
  ) => Effect.Effect<DockerExecResult, ToolExecutionError | ToolTimeoutError>;
  /** Check if Docker is available. */
  readonly available: () => Effect.Effect<boolean, never>;
  /** Build hardened sandbox images for all languages. Returns per-language results. */
  readonly buildImages: () => Effect.Effect<
    Record<RunnerLanguage, boolean>,
    ToolExecutionError
  >;
  /** Check which sandbox images are available locally. */
  readonly imageStatus: () => Effect.Effect<
    Record<RunnerLanguage, { hardened: boolean; fallback: boolean }>,
    never
  >;
}

export interface DockerExecResult {
  readonly output: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly containerId?: string;
  /** Whether stdout was truncated due to maxOutputChars. */
  readonly truncated: boolean;
  /** The Docker image that was actually used for execution. */
  readonly image: string;
}

/**
 * Resolve the best available image for a language.
 * Prefers hardened rax-sandbox:* images, falls back to upstream Alpine.
 */
const resolveImage = async (
  language: RunnerLanguage,
  preferHardened: boolean,
  configImage: string,
  probe: DockerProbe,
): Promise<string> => {
  if (preferHardened) {
    const hardened = SANDBOX_IMAGES[language];
    if (await isImageAvailable(probe, hardened)) return hardened;
  }
  // Fall back to upstream
  return RUNNER_IMAGES[language] ?? configImage;
};

/**
 * Create a Docker sandbox for isolated code execution.
 *
 * The sandbox automatically uses hardened `rax-sandbox:*` images when
 * available, falling back to upstream Alpine images. Build the hardened
 * images once with `sandbox.buildImages()` or the CLI build script.
 */
export const makeDockerSandbox = (
  baseConfig: Partial<DockerSandboxConfig> = {},
  deps: DockerSandboxDeps = {},
): DockerSandbox => {
  const defaults = { ...DEFAULT_DOCKER_CONFIG, ...baseConfig };
  const probe: DockerProbe = deps.probe ?? runDockerProbe;

  /** Build the runtime command for the container entrypoint. */
  const buildRunCommand = (
    code: string,
    language: RunnerLanguage,
    image: string,
  ): string[] => {
    // Hardened images have the binary as ENTRYPOINT, so we only pass args.
    // Upstream images need the full binary path.
    const isHardened = Object.values(SANDBOX_IMAGES).includes(image as typeof SANDBOX_IMAGES[RunnerLanguage]);
    switch (language) {
      case "bun":
        return isHardened ? ["--eval", code] : ["bun", "--eval", code];
      case "node":
        return isHardened ? ["--eval", code] : ["node", "--eval", code];
      case "python":
        return isHardened ? ["-c", code] : ["python3", "-c", code];
    }
  };

  /** The stale-container reaper runs once per sandbox instance (first run). */
  let reaperStarted = false;

  /**
   * Run one hardened container to completion. Shared by {@link execute} (code
   * via an interpreter entrypoint) and {@link executeShell} (a mounted shell).
   */
  const runContainer = (
    image: string,
    cmd: readonly string[],
    config: DockerSandboxConfig,
    extra?: {
      readonly mounts?: readonly string[];
      readonly tmpfs?: readonly string[];
      readonly workdir?: string;
    },
  ): Effect.Effect<DockerExecResult, ToolExecutionError | ToolTimeoutError> =>
    Effect.gen(function* () {
      const start = performance.now();

      const dockerAvail = yield* Effect.tryPromise({
        try: () => isDockerAvailable(probe),
        catch: () =>
          new ToolExecutionError({
            message: "Failed to check Docker availability",
            toolName: "docker-execute",
            cause: undefined,
          }),
      });
      if (!dockerAvail) {
        return yield* Effect.fail(
          new ToolExecutionError({
            message:
              "Docker is not available. Install Docker or disable the docker sandbox to run on the host.",
            toolName: "docker-execute",
            cause: undefined,
          }),
        );
      }

      // Best-effort sweep of containers leaked by crashed prior processes —
      // once per sandbox instance, in the background, our label only.
      if (!reaperStarted) {
        reaperStarted = true;
        yield* Effect.forkDaemon(reapStaleSandboxes());
      }

      const containerName = `rax-sandbox-${randomUUID().slice(0, 12)}`;
      const seccompPath = yield* resolveSeccompProfile(config.useSeccomp);

      const createArgs = buildSandboxCreateArgs({
        name: containerName,
        image,
        cmd,
        config,
        seccompPath,
        owner: sandboxOwnerId(),
        // Create + attach are each bounded by timeoutMs; the label says when
        // this call is certainly done with the container.
        deadlineMs: Date.now() + 2 * config.timeoutMs,
        ...extra,
      });

      // Two-phase: create (uninterruptible, bounded) → attach → ALWAYS rm -f,
      // on success, failure, timeout and fiber interruption.
      const attached = yield* Effect.acquireUseRelease(
        createSandboxContainer(createArgs, containerName, config.timeoutMs),
        () => attachSandboxContainer(containerName, config.timeoutMs),
        () => removeSandboxContainer(containerName),
      );

      const maxChars = config.maxOutputChars;
      let outputTrimmed = attached.stdout.trim();
      let truncated = false;
      if (outputTrimmed.length > maxChars) {
        outputTrimmed = outputTrimmed.slice(0, maxChars);
        truncated = true;
      }
      let stderrTrimmed = attached.stderr.trim();
      if (stderrTrimmed.length > maxChars) {
        stderrTrimmed = stderrTrimmed.slice(0, maxChars);
      }
      const result = {
        output: outputTrimmed,
        stderr: stderrTrimmed,
        exitCode: attached.exitCode,
        durationMs: performance.now() - start,
        containerId: containerName,
        truncated,
        image,
        timedOut: attached.timedOut,
      };

      if (result.timedOut || result.durationMs >= config.timeoutMs) {
        return yield* Effect.fail(
          new ToolTimeoutError({
            message: `Docker execution timed out after ${config.timeoutMs}ms`,
            toolName: "docker-execute",
            timeoutMs: config.timeoutMs,
          }),
        );
      }

      return {
        output: result.output,
        stderr: result.stderr,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        containerId: result.containerId,
        truncated: result.truncated,
        image: result.image,
      };
    });

  return {
    execute: (code, language, configOverrides) =>
      Effect.gen(function* () {
        const config = { ...defaults, ...configOverrides };
        const image = yield* Effect.tryPromise({
          try: () => resolveImage(language, config.preferHardenedImage, config.image, probe),
          catch: () =>
            new ToolExecutionError({
              message: "Failed to resolve Docker image",
              toolName: "docker-execute",
              cause: undefined,
            }),
        });
        return yield* runContainer(image, buildRunCommand(code, language, image), config);
      }),

    executeShell: (command, configOverrides) => {
      const config = { ...defaults, ...configOverrides };
      // Ephemeral, writable tmpfs workdir (mode 1777 so the non-root user can
      // write); no host filesystem is mounted, so this works on every Docker
      // setup (incl. Docker Desktop path-sharing) and is maximally isolated.
      return runContainer(config.shellImage, ["sh", "-c", command], config, {
        tmpfs: ["/work:rw,size=64m,mode=1777"],
        workdir: "/work",
      });
    },

    available: () =>
      Effect.tryPromise({
        try: () => isDockerAvailable(probe),
        catch: () => false as never,
      }),

    buildImages: () =>
      Effect.tryPromise({
        try: async () => {
          const languages: RunnerLanguage[] = ["bun", "node", "python"];
          const results = {} as Record<RunnerLanguage, boolean>;
          for (const lang of languages) {
            results[lang] = await buildSandboxImage(lang);
          }
          return results;
        },
        catch: (e) =>
          new ToolExecutionError({
            message: `Failed to build sandbox images: ${errorMessage(e)}`,
            toolName: "docker-execute",
            cause: e,
          }),
      }),

    imageStatus: () =>
      Effect.tryPromise({
        try: async () => {
          const languages: RunnerLanguage[] = ["bun", "node", "python"];
          const results = {} as Record<RunnerLanguage, { hardened: boolean; fallback: boolean }>;
          for (const lang of languages) {
            results[lang] = {
              hardened: await isImageAvailable(probe, SANDBOX_IMAGES[lang]),
              fallback: await isImageAvailable(probe, RUNNER_IMAGES[lang]),
            };
          }
          return results;
        },
        catch: () => ({
          bun: { hardened: false, fallback: false },
          node: { hardened: false, fallback: false },
          python: { hardened: false, fallback: false },
        }) as never,
      }),
  };
};
