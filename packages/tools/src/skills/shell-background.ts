/**
 * Background execution support for `shell-execute`. Kept in a leaf module so
 * `shell-execution.ts` stays at its exact LOC ceiling.
 */
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackgroundProcessServiceApi } from "../execution/background-process-service.js";
import { buildHostShellEnv } from "./shell-host-process.js";
import type { ShellRunConfig } from "./shell-run-config.js";

/**
 * Config extension enabling non-blocking background execution on `shell-execute`.
 * Also carries {@link ShellRunConfig} (child env, trusted rules, read-only mode)
 * so `shell-execution.ts` gains no lines.
 */
export interface ShellBackgroundConfig extends ShellRunConfig {
  /** Optional service used when `shell-execute` is invoked with `background: true`. */
  readonly backgroundProcessService?: BackgroundProcessServiceApi;
}

/** Immediate response returned when `shell-execute` starts a background command. */
export interface BackgroundShellStartResponse {
  readonly processId: string;
  readonly pid: number;
  readonly status: "running";
  readonly message: string;
}

/** Fixed user/model message for background shell starts (zero polling). */
export const BACKGROUND_SHELL_MESSAGE =
  "Running in background; you will be notified automatically when it finishes. Use manage-processes only to list, inspect output, or stop.";

/**
 * Start a validated shell command in the background using the provided
 * {@link BackgroundProcessServiceApi}.
 */
export const startBackgroundShell = (
  service: BackgroundProcessServiceApi,
  params: {
    readonly command: string;
    readonly cwd: string;
    readonly path: string;
    readonly homeInCwd: boolean;
    readonly granted: ReadonlyArray<string>;
    /** Extra child environment from `ShellRunConfig.env`. */
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly label?: string;
    readonly isDaemon?: boolean;
  },
): Effect.Effect<BackgroundShellStartResponse> =>
  Effect.suspend(() => {
    const home = params.homeInCwd
      ? params.cwd
      : mkdtempSync(join(tmpdir(), "rax-shell-bg-home-"));
    const env = buildHostShellEnv(params.path, home, undefined, params.granted, params.env);
    return service
      .start({
        command: params.command,
        cwd: params.cwd,
        env,
        ...(params.label !== undefined ? { label: params.label } : {}),
        ...(params.isDaemon !== undefined ? { isDaemon: params.isDaemon } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        ...(!params.homeInCwd
          ? {
              onExit: () => {
                try {
                  rmSync(home, { recursive: true, force: true });
                } catch {
                  // Ignore cleanup failures for scratch HOME.
                }
              },
            }
          : {}),
      })
      .pipe(
        Effect.map((started) => ({
          processId: started.processId,
          pid: started.pid,
          status: "running" as const,
          message: BACKGROUND_SHELL_MESSAGE,
        })),
      );
  });
