/**
 * Lifecycle events for background commands and processes managed by
 * `BackgroundProcessService`. Kept in its own module so `core-events.ts`
 * stays under its 1,000-LOC ceiling.
 */

/** Terminal status of a background command/process. */
export type BackgroundProcessStatus = "completed" | "failed" | "stopped" | "timed_out";

/**
 * Emitted when a background command/process starts running.
 */
export interface BackgroundProcessStartedEvent {
  readonly _tag: "BackgroundProcessStarted";
  /** Unique identifier assigned to the background process. */
  readonly processId: string;
  /** Task identifier correlating the process with its originating run. */
  readonly taskId: string;
  /** Command string passed to the shell. */
  readonly command: string;
  /** Working directory where the command was spawned, when known. */
  readonly cwd?: string;
  /** Optional human-readable label for the process. */
  readonly label?: string;
  /** True when the process was started as a long-running daemon. */
  readonly isDaemon?: boolean;
  /** Epoch-ms timestamp when the process started. */
  readonly timestamp: number;
}

/**
 * Emitted when a background command/process reaches a terminal state.
 */
export interface BackgroundProcessCompletedEvent {
  readonly _tag: "BackgroundProcessCompleted";
  /** Unique identifier assigned to the background process. */
  readonly processId: string;
  /** Task identifier correlating the process with its originating run. */
  readonly taskId: string;
  /** Command string passed to the shell. */
  readonly command: string;
  /** Terminal outcome of the process. */
  readonly status: BackgroundProcessStatus;
  /** Numeric exit code when reported by the OS. */
  readonly exitCode?: number;
  /** Recent bounded stdout/stderr tail collected before exit. */
  readonly tail: string;
  /** Elapsed wall-clock duration in milliseconds. */
  readonly durationMs: number;
  /** Epoch-ms timestamp when the process finished. */
  readonly timestamp: number;
}

/** Union of background process lifecycle events. */
export type BackgroundProcessEvent =
  | BackgroundProcessStartedEvent
  | BackgroundProcessCompletedEvent;
