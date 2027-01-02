/**
 * Single source of truth for active & recent background processes in Cortex.
 *
 * Combines:
 * 1. Direct `BackgroundProcessServiceApi` snapshots (live output tail + clean
 *    SIGTERM/SIGKILL stop when processes are owned by Cortex's runtime).
 * 2. Core EventBus projections (`BackgroundProcessStarted` and
 *    `BackgroundProcessCompleted` ingested via `/ws/ingest` or runtime streams).
 *
 * Broadcasts `cortex.resource.changed` (`resource: "processes"`) on start,
 * completion, and stop so the UI stays live-synced with zero HTTP polling.
 */
import { Effect } from "effect";
import type {
  BackgroundProcessCompletedEvent,
  BackgroundProcessStartedEvent,
  BackgroundProcessStatus,
} from "@reactive-agents/core";
import type {
  BackgroundProcessServiceApi,
  BackgroundProcessSnapshot,
} from "@reactive-agents/tools";
import { ownedProcessView, processOwnerKey, type ProcessOwner } from "./background-process-view.js";
import { emitResourceChanged } from "./resource-events.js";

/** Runtime state of a tracked background process. */
export type CortexBackgroundProcessStatus = "running" | BackgroundProcessStatus;

/** Wire representation returned by `GET /api/processes`. */
export interface CortexBackgroundProcessRecord {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly cwd?: string;
  readonly isDaemon: boolean;
  readonly status: CortexBackgroundProcessStatus;
  readonly exitCode?: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly durationMs: number;
  readonly sessionId?: string;
  readonly botId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly lastLine: string;
  readonly tail: string;
  readonly truncated: boolean;
  readonly canStop: boolean;
}

/** Wire representation returned by `GET /api/processes/:id/output`. */
export interface CortexBackgroundProcessOutput {
  readonly processId: string;
  readonly status: CortexBackgroundProcessStatus;
  readonly lines: readonly string[];
  readonly tail: string;
  readonly truncated: boolean;
}

/** Wire representation returned by `POST /api/processes/:id/stop`. */
export interface CortexBackgroundProcessStopResult {
  readonly processId: string;
  readonly found: boolean;
  readonly stopped: boolean;
  readonly status?: CortexBackgroundProcessStatus;
  readonly message?: string;
}

/** Correlation metadata attached when recording process lifecycle events. */
export interface ProcessCorrelationMeta {
  readonly sessionId?: string;
  readonly botId?: string;
  readonly runId?: string;
  readonly stop?: () => Promise<boolean> | boolean;
}

/** Query filter accepted by {@link BackgroundProcessRegistry.list}. */
export interface ProcessListFilter {
  readonly status?: "running" | "all";
  readonly sessionId?: string;
  readonly botId?: string;
  readonly runId?: string;
}

const MAX_RETAINED_FINISHED = 100;
const MAX_TAIL_LINES = 200;
const MAX_TAIL_BYTES = 32 * 1024;
const MAX_LABEL_CHARS = 48;

interface InternalProcessEntry {
  readonly id: string;
  label: string;
  command: string;
  cwd?: string;
  isDaemon: boolean;
  status: CortexBackgroundProcessStatus;
  exitCode?: number;
  startedAt: number;
  endedAt?: number;
  durationMs: number;
  sessionId?: string;
  botId?: string;
  runId?: string;
  taskId?: string;
  lines: readonly string[];
  tail: string;
  lastLine: string;
  truncated: boolean;
  stopFn?: () => Promise<boolean> | boolean;
}

/** Derive a concise human-readable label from an explicit label or shell command. */
export function deriveProcessLabel(command: string, label?: string): string {
  const cleanLabel = label?.trim();
  if (cleanLabel) return cleanLabel;
  const compact = command.replace(/\s+/g, " ").trim();
  if (!compact) return "Background process";
  return compact.length > MAX_LABEL_CHARS
    ? `${compact.slice(0, MAX_LABEL_CHARS - 1)}…`
    : compact;
}

function boundTail(rawTail: string): {
  readonly lines: readonly string[];
  readonly tail: string;
  readonly lastLine: string;
  readonly truncated: boolean;
} {
  if (!rawTail) {
    return { lines: [], tail: "", lastLine: "", truncated: false };
  }
  const rawLines = rawTail.replace(/\r\n/g, "\n").split("\n");
  // Drop a single trailing empty line produced by a terminal newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  let truncated = false;
  let sliced = rawLines;
  if (sliced.length > MAX_TAIL_LINES) {
    sliced = sliced.slice(-MAX_TAIL_LINES);
    truncated = true;
  }
  let joined = sliced.join("\n");
  if (Buffer.byteLength(joined, "utf8") > MAX_TAIL_BYTES) {
    truncated = true;
    const kept: string[] = [];
    let bytes = 0;
    for (let i = sliced.length - 1; i >= 0; i -= 1) {
      const line = sliced[i]!;
      const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
      if (bytes + lineBytes > MAX_TAIL_BYTES && kept.length > 0) break;
      kept.push(line);
      bytes += lineBytes;
    }
    kept.reverse();
    sliced = kept;
    joined = sliced.join("\n");
  }
  const lastNonEmpty = [...sliced].reverse().find((l) => l.trim().length > 0) ?? "";
  return { lines: sliced, tail: joined, lastLine: lastNonEmpty, truncated };
}

function toRecordFromEntry(entry: InternalProcessEntry, now: number): CortexBackgroundProcessRecord {
  const durationMs =
    entry.status === "running" ? Math.max(0, now - entry.startedAt) : entry.durationMs;
  return {
    id: entry.id,
    label: entry.label,
    command: entry.command,
    ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
    isDaemon: entry.isDaemon,
    status: entry.status,
    ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
    startedAt: entry.startedAt,
    ...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}),
    durationMs,
    ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
    ...(entry.botId !== undefined ? { botId: entry.botId } : {}),
    ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
    ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
    lastLine: entry.lastLine,
    tail: entry.tail,
    truncated: entry.truncated,
    canStop: entry.status === "running",
  };
}

function toRecordFromSnapshot(
  snap: BackgroundProcessSnapshot,
  meta?: InternalProcessEntry,
): CortexBackgroundProcessRecord {
  const sessionId = meta?.sessionId;
  const botId = meta?.botId;
  const runId = meta?.runId;
  return {
    id: snap.processId,
    label: deriveProcessLabel(snap.command, snap.label ?? meta?.label),
    command: snap.command,
    ...(snap.cwd !== undefined ? { cwd: snap.cwd } : {}),
    isDaemon: snap.isDaemon,
    status: snap.status,
    ...(snap.exitCode !== undefined ? { exitCode: snap.exitCode } : {}),
    startedAt: snap.startedAt,
    ...(snap.endedAt !== undefined ? { endedAt: snap.endedAt } : {}),
    durationMs: snap.durationMs,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(botId !== undefined ? { botId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(snap.taskId ? { taskId: snap.taskId } : {}),
    lastLine: snap.lastLine,
    tail: snap.tail,
    truncated: snap.truncated,
    canStop: snap.status === "running",
  };
}

function matchesFilter(rec: CortexBackgroundProcessRecord, filter?: ProcessListFilter): boolean {
  if (!filter) return true;
  if (filter.status === "running" && rec.status !== "running") return false;
  if (filter.sessionId && rec.sessionId !== filter.sessionId) return false;
  if (filter.botId && rec.botId !== filter.botId) return false;
  if (filter.runId && rec.runId !== filter.runId) return false;
  return true;
}

/**
 * In-memory registry projecting `BackgroundProcessStarted` / `BackgroundProcessCompleted`
 * core events and optional live `BackgroundProcessServiceApi` state.
 */
export class BackgroundProcessRegistry {
  private readonly entries = new Map<string, InternalProcessEntry>();
  private service: BackgroundProcessServiceApi | null;

  constructor(service?: BackgroundProcessServiceApi) {
    this.service = service ?? null;
  }

  /** Attach or swap the underlying live `BackgroundProcessServiceApi`. */
  attachService(service: BackgroundProcessServiceApi | null): void {
    this.service = service;
  }

  /**
   * The process service an agent of `owner` gets: it starts processes under that owner, records them
   * here with the owner's ids and answers only for them (`background-process-view.ts`). `undefined`
   * when no service is attached or the owner has no id.
   */
  viewFor(owner: ProcessOwner): BackgroundProcessServiceApi | undefined {
    const key = processOwnerKey(owner);
    if (!this.service || key === undefined) return undefined;
    return ownedProcessView(this.service, key, (started, request) => {
      this.recordStarted(
        {
          _tag: "BackgroundProcessStarted",
          processId: started.processId,
          taskId: key,
          command: started.command,
          ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
          ...(started.label !== undefined ? { label: started.label } : {}),
          ...(request.isDaemon !== undefined ? { isDaemon: request.isDaemon } : {}),
          timestamp: started.startedAt,
        },
        owner,
      );
    });
  }

  /** Whether `owner` has a background process, running or recently finished. */
  owns(owner: ProcessOwner): boolean {
    const key = processOwnerKey(owner);
    return key !== undefined && [...this.entries.values()].some((entry) => entry.taskId === key);
  }

  /** Project a `BackgroundProcessStarted` core event and broadcast `processes` invalidation. */
  recordStarted(
    event: BackgroundProcessStartedEvent,
    meta?: ProcessCorrelationMeta,
  ): CortexBackgroundProcessRecord {
    const existing = this.entries.get(event.processId);
    const sessionId = meta?.sessionId ?? existing?.sessionId;
    const botId = meta?.botId ?? existing?.botId;
    const runId = meta?.runId ?? existing?.runId;
    const stopFn = meta?.stop ?? existing?.stopFn;
    const entry: InternalProcessEntry = {
      id: event.processId,
      label: deriveProcessLabel(event.command, event.label),
      command: event.command,
      ...(event.cwd !== undefined ? { cwd: event.cwd } : {}),
      isDaemon: event.isDaemon ?? false,
      status: "running",
      startedAt: event.timestamp,
      durationMs: 0,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(botId !== undefined ? { botId } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(event.taskId ? { taskId: event.taskId } : {}),
      lines: existing?.lines ?? [],
      tail: existing?.tail ?? "",
      lastLine: existing?.lastLine ?? "",
      truncated: existing?.truncated ?? false,
      ...(stopFn !== undefined ? { stopFn } : {}),
    };
    this.entries.set(event.processId, entry);
    emitResourceChanged("processes", "started", event.processId);
    return toRecordFromEntry(entry, Date.now());
  }

  /** Project a `BackgroundProcessCompleted` core event and broadcast `processes` invalidation. */
  recordCompleted(
    event: BackgroundProcessCompletedEvent,
    meta?: ProcessCorrelationMeta,
  ): CortexBackgroundProcessRecord {
    const existing = this.entries.get(event.processId);
    const bounded = boundTail(event.tail);
    const startedAt =
      existing?.startedAt ?? Math.max(0, event.timestamp - Math.max(0, event.durationMs));
    const sessionId = meta?.sessionId ?? existing?.sessionId;
    const botId = meta?.botId ?? existing?.botId;
    const runId = meta?.runId ?? existing?.runId;
    const taskId = event.taskId || existing?.taskId;
    const entry: InternalProcessEntry = {
      id: event.processId,
      label: existing?.label ?? deriveProcessLabel(event.command),
      command: event.command || existing?.command || "",
      ...(existing?.cwd !== undefined ? { cwd: existing.cwd } : {}),
      isDaemon: existing?.isDaemon ?? false,
      status: event.status,
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
      startedAt,
      endedAt: event.timestamp,
      durationMs: Math.max(0, event.durationMs),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(botId !== undefined ? { botId } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(taskId !== undefined && taskId !== "" ? { taskId } : {}),
      lines: bounded.lines,
      tail: bounded.tail,
      lastLine: bounded.lastLine,
      truncated: bounded.truncated,
    };
    this.entries.set(event.processId, entry);
    this.pruneFinished();
    emitResourceChanged("processes", "completed", event.processId);
    return toRecordFromEntry(entry, event.timestamp);
  }

  /** List active and recent background processes (running first, then newest). */
  async list(filter?: ProcessListFilter): Promise<readonly CortexBackgroundProcessRecord[]> {
    const now = Date.now();
    const merged = new Map<string, CortexBackgroundProcessRecord>();

    for (const entry of this.entries.values()) {
      merged.set(entry.id, toRecordFromEntry(entry, now));
    }

    if (this.service) {
      const snaps = await Effect.runPromise(this.service.list());
      for (const snap of snaps) {
        const meta = this.entries.get(snap.processId);
        merged.set(snap.processId, toRecordFromSnapshot(snap, meta));
      }
    }

    const items = [...merged.values()].filter((rec) => matchesFilter(rec, filter));
    items.sort((a, b) => {
      const aRunning = a.status === "running" ? 0 : 1;
      const bRunning = b.status === "running" ? 0 : 1;
      if (aRunning !== bRunning) return aRunning - bRunning;
      return b.startedAt - a.startedAt;
    });
    return items;
  }

  /** Fetch bounded stdout/stderr tail for one process. */
  async getOutput(
    processId: string,
    tailLines?: number,
  ): Promise<CortexBackgroundProcessOutput | undefined> {
    if (this.service) {
      const liveOut = await Effect.runPromise(this.service.getOutput(processId, tailLines));
      if (liveOut) {
        return {
          processId: liveOut.processId,
          status: liveOut.status,
          lines: liveOut.lines,
          tail: liveOut.tail,
          truncated: liveOut.truncated,
        };
      }
    }
    const entry = this.entries.get(processId);
    if (!entry) return undefined;
    const clampedLines =
      tailLines !== undefined && tailLines > 0
        ? entry.lines.slice(-Math.min(tailLines, MAX_TAIL_LINES))
        : entry.lines;
    return {
      processId: entry.id,
      status: entry.status,
      lines: clampedLines,
      tail: clampedLines.join("\n"),
      truncated: entry.truncated || clampedLines.length < entry.lines.length,
    };
  }

  /** Stop a running background process cleanly and emit `processes` WS invalidation. */
  async stop(processId: string): Promise<CortexBackgroundProcessStopResult> {
    if (this.service) {
      const res = await Effect.runPromise(this.service.stop(processId));
      if (res.stopped || res.status !== undefined) {
        const existing = this.entries.get(processId);
        if (existing && res.status) {
          existing.status = res.status;
          existing.endedAt = Date.now();
          existing.durationMs = Math.max(0, existing.endedAt - existing.startedAt);
        }
        emitResourceChanged("processes", "stopped", processId);
        return {
          processId,
          found: true,
          stopped: res.stopped,
          ...(res.status !== undefined ? { status: res.status } : {}),
          ...(res.message !== undefined ? { message: res.message } : {}),
        };
      }
    }

    const entry = this.entries.get(processId);
    if (!entry) {
      return {
        processId,
        found: false,
        stopped: false,
        message: "Process not found",
      };
    }

    if (entry.status !== "running") {
      return {
        processId,
        found: true,
        stopped: false,
        status: entry.status,
        message: `Process already ${entry.status}`,
      };
    }

    if (entry.stopFn) {
      await Promise.resolve(entry.stopFn());
    }
    const now = Date.now();
    entry.status = "stopped";
    entry.endedAt = now;
    entry.durationMs = Math.max(0, now - entry.startedAt);
    this.pruneFinished();
    emitResourceChanged("processes", "stopped", processId);
    return {
      processId,
      found: true,
      stopped: true,
      status: "stopped",
    };
  }

  /** Stop all live processes owned by the attached service (called on server shutdown). */
  async stopAll(): Promise<number> {
    if (!this.service) return 0;
    return Effect.runPromise(this.service.stopAll());
  }

  /** Clear all event-projected records (used in tests). */
  clear(): void {
    this.entries.clear();
  }

  private pruneFinished(): void {
    const finished = [...this.entries.values()]
      .filter((e) => e.status !== "running")
      .sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
    const excess = finished.length - MAX_RETAINED_FINISHED;
    if (excess <= 0) return;
    for (const item of finished.slice(0, excess)) {
      this.entries.delete(item.id);
    }
  }
}

let installedRegistry: BackgroundProcessRegistry | null = null;

/** Install (or clear with `null`) the process-wide background process registry. */
export function installBackgroundProcessRegistry(
  registry: BackgroundProcessRegistry | null,
): void {
  installedRegistry = registry;
}

/** Return the currently installed process-wide background process registry, if any. */
export function getBackgroundProcessRegistry(): BackgroundProcessRegistry | null {
  return installedRegistry;
}
