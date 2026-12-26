/**
 * BackgroundProcessService — Effect-TS service for non-blocking background
 * commands with bounded stdout/stderr ring buffers, clean process-group
 * shutdown (`SIGTERM` -> grace -> `SIGKILL`), EventBus lifecycle events, and
 * reactive `onExit` callbacks for 0-token wakeups.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import type { Readable } from "node:stream";
import { Context, Effect, Layer, Option, Scope } from "effect";
import {
  EventBus,
  type BackgroundProcessCompletedEvent,
  type BackgroundProcessStartedEvent,
  type BackgroundProcessStatus,
} from "@reactive-agents/core";

const signals: Readonly<Record<string, number>> = constants.signals;

/** Default maximum retained output lines per process. */
export const DEFAULT_MAX_BUFFER_LINES = 200;
/** Default maximum retained output bytes per process (32 KB). */
export const DEFAULT_MAX_BUFFER_BYTES = 32 * 1024;
/** Default grace period between SIGTERM and SIGKILL in milliseconds. */
export const DEFAULT_KILL_GRACE_MS = 500;
/** Default maximum number of finished process records retained for `list()`. */
export const DEFAULT_MAX_RETAINED_PROCESSES = 100;

/** Runtime state of a background process. */
export type BackgroundProcessState = "running" | BackgroundProcessStatus;

/** Optional callback invoked when a background process reaches a terminal state. */
export type BackgroundProcessExitCallback = (
  event: BackgroundProcessCompletedEvent,
) => Effect.Effect<void, never> | void;

/** Request accepted by {@link BackgroundProcessServiceApi.start}. */
export interface StartBackgroundProcessRequest {
  /** Shell command to run via `sh -c <command>`. */
  readonly command: string;
  /** Working directory where the process spawns. */
  readonly cwd?: string;
  /** Optional human-readable label. */
  readonly label?: string;
  /** True when intended as a long-running daemon. */
  readonly isDaemon?: boolean;
  /** Optional wall-clock timeout; kills the process group and marks `"timed_out"`. */
  readonly timeoutMs?: number;
  /** Correlating task identifier for EventBus events and `list(taskId)`. */
  readonly taskId?: string;
  /** Environment variables for the process, merged onto `process.env` unless {@link inheritEnv} is `false`. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Whether the process inherits `process.env` (default `true`). With `false`,
   * {@link env} is the whole environment, so nothing from the host, such as a
   * provider API key, reaches the command; include `PATH` when it needs one.
   */
  readonly inheritEnv?: boolean;
  /** Optional per-process exit callback for reactive wakeups. */
  readonly onExit?: BackgroundProcessExitCallback;
}

/** Immediate non-blocking response returned by {@link BackgroundProcessServiceApi.start}. */
export interface BackgroundProcessStartResult {
  readonly processId: string;
  readonly pid: number;
  readonly command: string;
  readonly label?: string;
  readonly status: "running";
  readonly startedAt: number;
}

/** Snapshot of a running or recent background process. */
export interface BackgroundProcessSnapshot {
  readonly processId: string;
  readonly pid: number;
  readonly taskId: string;
  readonly command: string;
  readonly label?: string;
  readonly cwd?: string;
  readonly isDaemon: boolean;
  readonly status: BackgroundProcessState;
  readonly exitCode?: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly durationMs: number;
  readonly lastLine: string;
  readonly tail: string;
  readonly truncated: boolean;
}

/** Output snapshot returned by {@link BackgroundProcessServiceApi.getOutput}. */
export interface BackgroundProcessOutput {
  readonly processId: string;
  readonly status: BackgroundProcessState;
  readonly lines: readonly string[];
  readonly tail: string;
  readonly truncated: boolean;
}

/** Result returned by {@link BackgroundProcessServiceApi.stop}. */
export interface StopBackgroundProcessResult {
  readonly processId: string;
  readonly stopped: boolean;
  readonly status?: BackgroundProcessState;
  readonly message?: string;
}

/** Public Effect service interface for managing background processes. */
export interface BackgroundProcessServiceApi {
  readonly start: (
    req: StartBackgroundProcessRequest,
  ) => Effect.Effect<BackgroundProcessStartResult>;
  readonly list: (
    taskId?: string,
  ) => Effect.Effect<readonly BackgroundProcessSnapshot[]>;
  readonly getOutput: (
    processId: string,
    tailLines?: number,
  ) => Effect.Effect<BackgroundProcessOutput | undefined>;
  readonly stop: (
    processId: string,
  ) => Effect.Effect<StopBackgroundProcessResult>;
  readonly stopAll: () => Effect.Effect<number>;
}

/** Effect Context.Tag for {@link BackgroundProcessServiceApi}. */
export class BackgroundProcessService extends Context.Tag("BackgroundProcessService")<
  BackgroundProcessService,
  BackgroundProcessServiceApi
>() {}

/** Options for constructing a {@link BackgroundProcessServiceApi}. */
export interface BackgroundProcessServiceOptions {
  readonly eventBus?: Context.Tag.Service<typeof EventBus>;
  readonly onExit?: BackgroundProcessExitCallback;
  readonly maxLines?: number;
  readonly maxBytes?: number;
  readonly killGraceMs?: number;
  readonly maxRetained?: number;
}

class BoundedLineBuffer {
  private readonly lines: string[] = [];
  private totalBytes = 0;
  private partial = "";
  private _truncated = false;

  constructor(
    private readonly maxLines: number,
    private readonly maxBytes: number,
  ) {}

  pushChunk(chunk: Buffer | string): void {
    // A flooding child can deliver multi-megabyte chunks; only the last `maxBytes` can survive
    // eviction, so decode and split just a bounded window (2x, to keep whole lines) of the
    // chunk. The cut head is dropped up to its first newline, and the truncation is recorded.
    const window = this.maxBytes * 2;
    if (chunk.length > window) {
      const head = typeof chunk === "string" ? chunk.slice(chunk.length - window) : chunk.subarray(chunk.length - window).toString("utf8");
      const nl = head.indexOf("\n");
      this.lines.length = 0;
      this.totalBytes = 0;
      this.partial = "";
      this._truncated = true;
      this.pushText(nl === -1 ? head : head.slice(nl + 1));
      return;
    }
    this.pushText(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  }

  private pushText(text: string): void {
    const combined = this.partial + text;
    const parts = combined.split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    for (const line of parts) {
      this.appendLine(line);
    }
  }

  flush(): void {
    if (this.partial.length > 0) {
      this.appendLine(this.partial);
      this.partial = "";
    }
  }

  private appendLine(raw: string): void {
    const line =
      raw.length > this.maxBytes
        ? ((this._truncated = true), raw.slice(raw.length - this.maxBytes))
        : raw;
    this.lines.push(line);
    this.totalBytes += Buffer.byteLength(line, "utf8") + 1;
    while (this.lines.length > this.maxLines || this.totalBytes > this.maxBytes) {
      const removed = this.lines.shift();
      if (removed === undefined) break;
      this.totalBytes -= Buffer.byteLength(removed, "utf8") + 1;
      this._truncated = true;
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  snapshot(tailLines?: number): {
    readonly lines: readonly string[];
    readonly tail: string;
    readonly lastLine: string;
    readonly truncated: boolean;
  } {
    const all = this.partial.length > 0 ? [...this.lines, this.partial] : [...this.lines];
    const sliced =
      tailLines !== undefined && tailLines >= 0 && all.length > tailLines
        ? all.slice(all.length - tailLines)
        : all;
    const tail = sliced.join("\n");
    const lastLine = all.length > 0 ? all[all.length - 1]! : "";
    return { lines: sliced, tail, lastLine, truncated: this._truncated };
  }
}

interface ProcessRecord {
  readonly processId: string;
  readonly pid: number;
  readonly taskId: string;
  readonly command: string;
  readonly label?: string;
  readonly cwd?: string;
  readonly isDaemon: boolean;
  readonly startedAt: number;
  readonly buffer: BoundedLineBuffer;
  readonly child: ChildProcess;
  readonly groupKill: boolean;
  readonly onExit?: BackgroundProcessExitCallback;
  status: BackgroundProcessState;
  exitCode?: number;
  endedAt?: number;
  stopRequested: boolean;
  timedOut: boolean;
  settled: boolean;
  timeoutId?: ReturnType<typeof setTimeout>;
  killGraceId?: ReturnType<typeof setTimeout>;
  readonly exitPromise: Promise<void>;
  resolveExit: () => void;
}

function sendSignal(record: ProcessRecord, sig: NodeJS.Signals): void {
  try {
    if (record.groupKill && record.pid > 0) {
      process.kill(-record.pid, sig);
    } else {
      record.child.kill(sig);
    }
  } catch {
    // Process group may already have exited.
  }
}

/**
 * Output backpressure: after this much handler time in one burst the stream is paused.
 * A child that floods stdout (`seq 1 900000000`) otherwise keeps the host event loop busy
 * in `data` handlers (line splitting dominates, not bytes), starving timers, Stop and the
 * exit event. A time budget bounds the loop's duty cycle whatever the chunk shape.
 */
const FLOOD_BURST_MS = 4;
/** How long a paused stream rests before it is resumed; the loop serves other work meanwhile. */
const FLOOD_PAUSE_MS = 20;

function attachStream(stream: Readable | null, buffer: BoundedLineBuffer): void {
  if (!stream) return;
  let burstMs = 0;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  const clearResume = (): void => {
    if (resumeTimer !== undefined) {
      clearTimeout(resumeTimer);
      resumeTimer = undefined;
    }
  };
  stream.on("data", (chunk: Buffer) => {
    const startedAt = performance.now();
    buffer.pushChunk(chunk);
    burstMs += performance.now() - startedAt;
    if (burstMs >= FLOOD_BURST_MS && resumeTimer === undefined) {
      burstMs = 0;
      stream.pause();
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined;
        stream.resume();
      }, FLOOD_PAUSE_MS);
    }
  });
  // A paused stream must never outlive the pipe: clear the timer so close is observed.
  stream.once("end", clearResume);
  stream.once("close", clearResume);
  stream.once("error", clearResume);
}

function runCallbackSafely(
  cb: BackgroundProcessExitCallback | undefined,
  event: BackgroundProcessCompletedEvent,
): void {
  if (!cb) return;
  try {
    const result = cb(event);
    if (result && typeof result === "object" && "_tag" in result) {
      void Effect.runPromise(
        result.pipe(Effect.catchAll(() => Effect.void)),
      ).catch(() => {});
    }
  } catch {
    // Exit callbacks must never disrupt process bookkeeping.
  }
}

/**
 * Construct a scoped {@link BackgroundProcessServiceApi}. Closing the scope
 * automatically invokes `stopAll()` so zero child processes are leaked.
 */
export const makeBackgroundProcessService = (
  options?: BackgroundProcessServiceOptions,
): Effect.Effect<BackgroundProcessServiceApi, never, Scope.Scope> =>
  Effect.gen(function* () {
    const maxLines = options?.maxLines ?? DEFAULT_MAX_BUFFER_LINES;
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    const killGraceMs = options?.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const maxRetained = options?.maxRetained ?? DEFAULT_MAX_RETAINED_PROCESSES;
    const eventBus = options?.eventBus;
    const serviceOnExit = options?.onExit;

    const records = new Map<string, ProcessRecord>();

    const pruneFinished = (): void => {
      if (records.size <= maxRetained) return;
      for (const [id, rec] of records) {
        if (records.size <= maxRetained) break;
        if (rec.status !== "running") {
          records.delete(id);
        }
      }
    };

    const finalizeRecord = (
      record: ProcessRecord,
      exitCode: number | undefined,
    ): void => {
      if (record.settled) return;
      record.settled = true;
      if (record.timeoutId !== undefined) {
        clearTimeout(record.timeoutId);
        record.timeoutId = undefined;
      }
      if (record.killGraceId !== undefined) {
        clearTimeout(record.killGraceId);
        record.killGraceId = undefined;
      }
      record.buffer.flush();
      const endedAt = Date.now();
      record.endedAt = endedAt;
      if (exitCode !== undefined) {
        record.exitCode = exitCode;
      }
      if (record.stopRequested) {
        record.status = "stopped";
      } else if (record.timedOut) {
        record.status = "timed_out";
      } else if (exitCode === 0) {
        record.status = "completed";
      } else {
        record.status = "failed";
      }

      const snap = record.buffer.snapshot();
      const completedEvent: BackgroundProcessCompletedEvent = {
        _tag: "BackgroundProcessCompleted",
        processId: record.processId,
        taskId: record.taskId,
        command: record.command,
        status: record.status,
        ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
        tail: snap.tail,
        durationMs: Math.max(0, endedAt - record.startedAt),
        timestamp: endedAt,
      };

      if (eventBus) {
        void Effect.runPromise(
          eventBus.publish(completedEvent).pipe(Effect.catchAll(() => Effect.void)),
        ).catch(() => {});
      }
      runCallbackSafely(record.onExit, completedEvent);
      runCallbackSafely(serviceOnExit, completedEvent);
      pruneFinished();
      record.resolveExit();
    };

    const stopOne = (record: ProcessRecord): Promise<StopBackgroundProcessResult> => {
      if (record.settled || record.status !== "running") {
        return Promise.resolve({
          processId: record.processId,
          stopped: false,
          status: record.status,
          message: `Process ${record.processId} is already ${record.status}.`,
        });
      }
      record.stopRequested = true;
      sendSignal(record, "SIGTERM");
      if (record.killGraceId === undefined) {
        record.killGraceId = setTimeout(() => {
          if (!record.settled) {
            sendSignal(record, "SIGKILL");
          }
        }, killGraceMs);
      }
      return record.exitPromise.then(() => ({
        processId: record.processId,
        stopped: true,
        status: record.status,
      }));
    };

    const api: BackgroundProcessServiceApi = {
      start: (req) =>
        Effect.sync(() => {
          const processId = `proc-${randomUUID().slice(0, 12)}`;
          const taskId = req.taskId ?? "default";
          const startedAt = Date.now();
          const groupKill = process.platform !== "win32";
          const buffer = new BoundedLineBuffer(maxLines, maxBytes);

          const child = spawn("sh", ["-c", req.command], {
            stdio: ["ignore", "pipe", "pipe"],
            cwd: req.cwd ?? process.cwd(),
            env: { ...(req.inheritEnv === false ? {} : process.env), ...req.env },
            detached: groupKill,
          });

          let resolveExit!: () => void;
          const exitPromise = new Promise<void>((resolve) => {
            resolveExit = resolve;
          });

          const record: ProcessRecord = {
            processId,
            pid: child.pid ?? 0,
            taskId,
            command: req.command,
            ...(req.label !== undefined ? { label: req.label } : {}),
            ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
            isDaemon: req.isDaemon === true,
            startedAt,
            buffer,
            child,
            groupKill,
            ...(req.onExit !== undefined ? { onExit: req.onExit } : {}),
            status: "running",
            stopRequested: false,
            timedOut: false,
            settled: false,
            exitPromise,
            resolveExit,
          };

          records.set(processId, record);
          attachStream(child.stdout, buffer);
          attachStream(child.stderr, buffer);

          child.once("error", () => {
            finalizeRecord(record, 127);
          });

          child.once("close", (code, signal) => {
            const derived =
              code ?? (signal ? 128 + (signals[signal] ?? 0) : 1);
            finalizeRecord(record, derived);
          });

          if (req.timeoutMs !== undefined && req.timeoutMs > 0) {
            record.timeoutId = setTimeout(() => {
              if (record.settled) return;
              record.timedOut = true;
              sendSignal(record, "SIGTERM");
              record.killGraceId = setTimeout(() => {
                if (!record.settled) {
                  sendSignal(record, "SIGKILL");
                }
              }, killGraceMs);
            }, req.timeoutMs);
          }

          if (eventBus) {
            const startedEvent: BackgroundProcessStartedEvent = {
              _tag: "BackgroundProcessStarted",
              processId,
              taskId,
              command: req.command,
              ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
              ...(req.label !== undefined ? { label: req.label } : {}),
              ...(req.isDaemon !== undefined ? { isDaemon: req.isDaemon } : {}),
              timestamp: startedAt,
            };
            void Effect.runPromise(
              eventBus.publish(startedEvent).pipe(Effect.catchAll(() => Effect.void)),
            ).catch(() => {});
          }

          return {
            processId,
            pid: record.pid,
            command: record.command,
            ...(record.label !== undefined ? { label: record.label } : {}),
            status: "running" as const,
            startedAt,
          };
        }),

      list: (taskId) =>
        Effect.sync(() => {
          const now = Date.now();
          const out: BackgroundProcessSnapshot[] = [];
          for (const rec of records.values()) {
            if (taskId !== undefined && rec.taskId !== taskId) continue;
            const buf = rec.buffer.snapshot();
            out.push({
              processId: rec.processId,
              pid: rec.pid,
              taskId: rec.taskId,
              command: rec.command,
              ...(rec.label !== undefined ? { label: rec.label } : {}),
              ...(rec.cwd !== undefined ? { cwd: rec.cwd } : {}),
              isDaemon: rec.isDaemon,
              status: rec.status,
              ...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
              startedAt: rec.startedAt,
              ...(rec.endedAt !== undefined ? { endedAt: rec.endedAt } : {}),
              durationMs: Math.max(0, (rec.endedAt ?? now) - rec.startedAt),
              lastLine: buf.lastLine,
              tail: buf.tail,
              truncated: buf.truncated,
            });
          }
          return out;
        }),

      getOutput: (processId, tailLines) =>
        Effect.sync(() => {
          const rec = records.get(processId);
          if (!rec) return undefined;
          const snap = rec.buffer.snapshot(tailLines);
          return {
            processId: rec.processId,
            status: rec.status,
            lines: snap.lines,
            tail: snap.tail,
            truncated: snap.truncated,
          };
        }),

      stop: (processId) =>
        Effect.promise(() => {
          const rec = records.get(processId);
          if (!rec) {
            return Promise.resolve<StopBackgroundProcessResult>({
              processId,
              stopped: false,
              message: `Unknown background process: ${processId}`,
            });
          }
          return stopOne(rec);
        }),

      stopAll: () =>
        Effect.promise(async () => {
          const running = [...records.values()].filter(
            (r) => !r.settled && r.status === "running",
          );
          if (running.length === 0) return 0;
          await Promise.all(running.map((r) => stopOne(r)));
          return running.length;
        }),
    };

    yield* Effect.addFinalizer(() => api.stopAll().pipe(Effect.asVoid));
    return api;
  });

/**
 * Live Effect Layer for {@link BackgroundProcessService}. Picks up `EventBus`
 * optionally when provided in context and always shuts down all running child
 * processes when the Layer scope closes.
 */
export const BackgroundProcessServiceLive: Layer.Layer<BackgroundProcessService> =
  Layer.scoped(
    BackgroundProcessService,
    Effect.gen(function* () {
      const eventBusOpt = yield* Effect.serviceOption(EventBus);
      return yield* makeBackgroundProcessService(
        Option.isSome(eventBusOpt) ? { eventBus: eventBusOpt.value } : undefined,
      );
    }),
  );
