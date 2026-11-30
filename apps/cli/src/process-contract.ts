// File: apps/cli/src/process-contract.ts
//
// The agent-as-process contract: how a running agent maps onto a Unix process.
// One module, used by `rax run` (and later by the `rax build` binary), so every
// way of running an agent from a shell behaves the same.
//
// | OS side                     | Agent side                                      |
// | --------------------------- | ----------------------------------------------- |
// | SIGTERM                     | handle.stop(): graceful, exits with the outcome |
// | second SIGTERM, or SIGINT   | handle.terminate(): hard stop, exits 143 / 130  |
// | SIGTSTP / SIGCONT           | handle.pause() / handle.resume()                |
// | SIGUSR2                     | handle.inspect() snapshot as JSON on stderr     |
// | exit code                   | 0 completed, 1 failed, 2 config/usage error,    |
// |                             | 3 abstained, 4 paused (durable run awaiting a   |
// |                             | decision), 130 SIGINT, 143 SIGTERM              |
//
// SIGUSR1 is not used: Node reserves it for the inspector.

import type { AgentStreamEvent, RunHandle } from "@reactive-agents/runtime";
import { fail, info } from "./ui.js";

/** Exit codes of a `rax run` process. */
export const EXIT_CODES = {
  /** The run completed with an answer. */
  completed: 0,
  /** The run failed, or ended without a terminal event. */
  failed: 1,
  /** A usage or configuration error stopped the process before the run. */
  usage: 2,
  /** The agent abstained: it declined to answer instead of guessing. */
  abstained: 3,
  /**
   * A durable run paused awaiting approval or user input. Not a failure: the
   * run is checkpointed and continues with `rax attach <runId>`.
   */
  paused: 4,
  /** Hard stop by SIGINT (128 + 2). */
  sigint: 130,
  /** Hard stop by a second SIGTERM (128 + 15). */
  sigterm: 143,
} as const;

/**
 * Print a usage or config error on stderr and exit {@link EXIT_CODES.usage}.
 * Every agent-running command (`rax run`, `rax serve`) stops through here, so
 * an unknown flag, a missing flag value or a bad `--provider` exits 2 everywhere.
 *
 * @param message - The error line.
 * @param detail - Optional hint line (for example "Run `rax serve --help` for usage.").
 */
export function exitUsageError(message: string, detail?: string): never {
  console.error(fail(message));
  if (detail) console.error(info(detail));
  process.exit(EXIT_CODES.usage);
}

/** The run controls the process contract drives (the verbs of a {@link RunHandle}). */
export type RunControls = Pick<RunHandle, "pause" | "resume" | "stop" | "terminate" | "status" | "inspect">;

/** The events that end a run stream. */
export type TerminalStreamEvent = Extract<
  AgentStreamEvent,
  { readonly _tag: "StreamCompleted" | "StreamError" | "StreamCancelled" }
>;

/** True for the events that end a run stream. */
export function isTerminalEvent(event: AgentStreamEvent): event is TerminalStreamEvent {
  return event._tag === "StreamCompleted" || event._tag === "StreamError" || event._tag === "StreamCancelled";
}

/**
 * The exit code for how a run ended. Reads the typed result (`outcome`,
 * `success`, `status`), never the output text.
 *
 * @param end - The run's terminal event; `undefined` when the stream ended without one.
 * @param hardStopCode - Set when a signal hard-stopped the run (130 or 143); it wins over the event.
 */
export function exitCodeFor(end: TerminalStreamEvent | undefined, hardStopCode?: number): number {
  if (hardStopCode !== undefined) return hardStopCode;
  if (end === undefined) return EXIT_CODES.failed;
  switch (end._tag) {
    case "StreamError":
    case "StreamCancelled":
      return EXIT_CODES.failed;
    case "StreamCompleted":
      // A paused durable run (awaiting approval or interaction) has not completed,
      // nor failed: a supervisor resumes it with `rax attach <runId>`.
      if (end.status !== undefined) return EXIT_CODES.paused;
      if (end.outcome === "abstained") return EXIT_CODES.abstained;
      if (end.outcome !== undefined) return end.outcome === "success" ? EXIT_CODES.completed : EXIT_CODES.failed;
      return end.success === false ? EXIT_CODES.failed : EXIT_CODES.completed;
  }
}

/** The part of `process` the contract listens on; a test passes an EventEmitter. */
export interface SignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
}

/** Options for {@link attachProcessContract}. */
export interface ProcessContractOptions {
  /** Where notices and SIGUSR2 snapshots go. Default: process stderr. */
  readonly stderr?: (line: string) => void;
  /** Called when a hard stop does not end the run in time. Default: `process.exit`. */
  readonly forceExit?: (code: number) => void;
  /** How long a hard stop may take before {@link forceExit}. Default 5000 ms. */
  readonly forceExitAfterMs?: number;
  /** Platform; the POSIX-only signals are skipped on `win32`. Default: `process.platform`. */
  readonly platform?: NodeJS.Platform;
}

/** A process contract attached to one run. */
export interface ProcessContract {
  /** 130 or 143 once a signal hard-stopped the run, else `undefined`. */
  readonly hardStopCode: () => number | undefined;
  /** True once SIGTERM asked for a graceful stop. */
  readonly stopRequested: () => boolean;
  /** Remove the signal listeners and any pending force-exit timer. */
  readonly dispose: () => void;
}

/**
 * Map OS signals onto a run's controls for the run's lifetime. Call
 * {@link ProcessContract.dispose} when the stream ends.
 *
 * @param handle - The run to control (a {@link RunHandle}).
 * @param source - Signal source, usually `process`.
 * @param options - Output and timing hooks; see {@link ProcessContractOptions}.
 */
export function attachProcessContract(
  handle: RunControls,
  source: SignalSource,
  options: ProcessContractOptions = {},
): ProcessContract {
  const stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const forceExit = options.forceExit ?? ((code: number) => process.exit(code));
  const forceExitAfterMs = options.forceExitAfterMs ?? 5000;
  const posix = (options.platform ?? process.platform) !== "win32";

  let stopRequested = false;
  let hardStopCode: number | undefined;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  // A paused run waits on a promise only; nothing else keeps the event loop
  // alive, so the process would exit 0 mid-run. Hold a timer while paused.
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  const release = (): void => {
    if (keepAlive !== undefined) clearInterval(keepAlive);
    keepAlive = undefined;
  };

  const hardStop = (code: number, signal: string): void => {
    if (hardStopCode !== undefined) {
      // A further signal after a hard stop: the run is not ending, so leave now.
      forceExit(hardStopCode);
      return;
    }
    hardStopCode = code;
    stderr(`rax: ${signal}, terminating the run`);
    handle.terminate({ reason: signal });
    release();
    forceTimer = setTimeout(() => forceExit(code), forceExitAfterMs);
    forceTimer.unref?.();
  };

  const listeners: Array<[NodeJS.Signals, () => void]> = [
    [
      "SIGTERM",
      () => {
        if (stopRequested) return hardStop(EXIT_CODES.sigterm, "SIGTERM");
        stopRequested = true;
        stderr("rax: SIGTERM, stopping gracefully (send SIGTERM again to terminate)");
        handle.stop({ reason: "SIGTERM" });
      },
    ],
    ["SIGINT", () => hardStop(EXIT_CODES.sigint, "SIGINT")],
  ];
  if (posix) {
    listeners.push(
      [
        "SIGTSTP",
        () => {
          handle.pause();
          keepAlive ??= setInterval(() => undefined, 60_000);
          stderr("rax: SIGTSTP, pausing at the next iteration (SIGCONT resumes)");
        },
      ],
      [
        "SIGCONT",
        () => {
          handle.resume();
          release();
          stderr("rax: SIGCONT, resuming");
        },
      ],
      ["SIGUSR2", () => stderr(JSON.stringify({ status: handle.status(), inspection: handle.inspect() ?? null }))],
    );
  }
  for (const [signal, listener] of listeners) source.on(signal, listener);

  return {
    hardStopCode: () => hardStopCode,
    stopRequested: () => stopRequested,
    dispose: () => {
      for (const [signal, listener] of listeners) source.off(signal, listener);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      release();
    },
  };
}

/**
 * Read the task from stdin when stdin is piped (not a TTY). Returns `""` when
 * stdin is a terminal or empty.
 */
export async function readStdinTask(stdin: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (stdin.isTTY) return "";
  return readAllStdin(stdin);
}

/**
 * Read all of a non-TTY stdin as trimmed UTF-8. Uses `data`/`end` events, not
 * `for await`: under Bun 1.3, async iteration of a file-redirected stdin
 * (`rax run < task.txt`) yields nothing once chalk has been imported.
 */
export function readAllStdin(stdin: NodeJS.ReadStream = process.stdin): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    stdin.on("data", (chunk: unknown) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    });
    stdin.once("end", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
    stdin.once("error", reject);
  });
}
