/**
 * Background execution support for `shell-execute`. Kept in a leaf module so
 * `shell-execution.ts` stays at its exact LOC ceiling.
 */
import { Effect } from "effect";
import type { BackgroundProcessServiceApi } from "../execution/background-process-service.js";
import { prepareHostShellEnv } from "./shell-host-process.js";
import type { ShellRunConfig } from "./shell-run-config.js";

/**
 * Config extension enabling non-blocking background execution on `shell-execute`.
 * Also carries {@link ShellRunConfig} (child env, trusted rules, read-only mode)
 * so `shell-execution.ts` gains no lines.
 */
export interface ShellBackgroundConfig extends ShellRunConfig {
  /**
   * Service that runs a `shell-execute` call with `background: true`. Without
   * it such a call fails and the command does not run.
   */
  readonly backgroundProcessService?: BackgroundProcessServiceApi;
}

/** Immediate response returned when `shell-execute` starts a background command. */
export interface BackgroundShellStartResponse {
  readonly processId: string;
  readonly pid: number;
  readonly status: "running";
  readonly message: string;
}

/** A `background: true` call that started nothing; ToolService records it as a failed observation. */
export interface BackgroundShellFailure {
  readonly executed: false;
  readonly success: false;
  readonly error: string;
}

/** Fixed user/model message for background shell starts. */
export const BACKGROUND_SHELL_MESSAGE =
  "Running in background. You are not notified when it finishes: use manage-processes to see its output or stop it.";

const backgroundFailure = (cause: string): BackgroundShellFailure => ({
  executed: false,
  success: false,
  error: `${cause} Run it without background: the call then waits for the command to finish, up to the shell's time limit.`,
});

/**
 * Why a `background: true` call cannot start, or `undefined` when it can.
 * `inDocker`: the command would run in a container. Those runs are synchronous,
 * and starting it on the host instead would drop the isolation.
 * `readOnlyShell`: the shell has no service by design (`readOnlyShellConfig`
 * drops it), so the refusal names that rule.
 */
export const backgroundShellRefusal = (
  service: BackgroundProcessServiceApi | undefined,
  inDocker: boolean,
  readOnlyShell: boolean,
): BackgroundShellFailure | undefined => {
  if (inDocker) return backgroundFailure("The command was not run: a command in the Docker sandbox cannot run in the background.");
  if (service !== undefined) return undefined;
  return backgroundFailure(
    readOnlyShell
      ? "The command was not run: the read-only shell does not run background commands."
      : "The command was not run: this shell has no background process support.",
  );
};

/** The tool result for a start: a process that never spawned (pid 0) is a failure, not a running one. */
export const backgroundShellResult = (
  started: BackgroundShellStartResponse,
): BackgroundShellStartResponse | BackgroundShellFailure =>
  started.pid > 0 ? started : backgroundFailure("The background process could not be started, so the command was not run.");

/**
 * Start a validated shell command in the background using the provided
 * {@link BackgroundProcessServiceApi}. The process gets the environment a
 * foreground command gets for the same parameters ({@link prepareHostShellEnv})
 * and nothing else from the host. Its temporary files are removed when it exits.
 */
export const startBackgroundShell = (
  service: BackgroundProcessServiceApi,
  params: {
    readonly command: string;
    readonly cwd: string;
    readonly path: string;
    readonly homeInCwd: boolean;
    readonly granted: ReadonlyArray<string>;
    /** Give git a per-call config with only the user's identity (`HostShellRequest.gitConfig`). */
    readonly gitConfig?: boolean;
    /** Turn repository hooks and fsmonitor off (`HostShellRequest.gitReadOnly`). */
    readonly gitReadOnly?: boolean;
    /** Extra child environment from `ShellRunConfig.env`. */
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly label?: string;
    readonly isDaemon?: boolean;
  },
): Effect.Effect<BackgroundShellStartResponse> =>
  Effect.suspend(() => {
    const { env, cleanup } = prepareHostShellEnv(params);
    const removeTemporaryFiles = (): void => {
      try {
        cleanup();
      } catch {
        // Ignore cleanup failures for the scratch HOME and git files.
      }
    };
    return service
      .start({
        command: params.command,
        cwd: params.cwd,
        env,
        inheritEnv: false,
        ...(params.label !== undefined ? { label: params.label } : {}),
        ...(params.isDaemon !== undefined ? { isDaemon: params.isDaemon } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        onExit: removeTemporaryFiles,
      })
      .pipe(
        // A start that dies never reaches onExit.
        Effect.onError(() => Effect.sync(removeTemporaryFiles)),
        Effect.map((started) => ({
          processId: started.processId,
          pid: started.pid,
          status: "running" as const,
          message: BACKGROUND_SHELL_MESSAGE,
        })),
      );
  });
