/**
 * A chat turn detached from the SSE connection that started it.
 *
 * The streamed chat turn used to live exactly as long as its request: closing or
 * reloading the page dropped the connection, which aborted the run (a live approval
 * or question wait went with it). Here the turn is pumped to its end in the
 * background into a replayable event buffer, and any number of connections attach
 * to it (`attach`): the one that started it, and the one a reloaded page opens.
 * Stop stays explicit (`ChatSessionService.stopTurn`); a dropped connection no
 * longer stops anything.
 *
 * Events are numbered by absolute position (`id:` on the wire). A reconnecting
 * client sends the last id it saw (`cursor`) and gets every later event, so a
 * flaky connection resumes without a gap. The buffer is bounded
 * ({@link MAX_BUFFERED_EVENTS}); a reader that fell behind the oldest kept event
 * resumes from it.
 */
import type { AgentStreamEvent } from "@reactive-agents/runtime";
import { causeLineOf, type StepEvent } from "@reactive-agents/ui-core";

/**
 * Cortex's own stream event: the run a streamed turn runs under (its chat root), sent once, as soon as the bus
 * reports the run. The runtime stream names its run only when it ends; a steering request names this one so
 * a request that arrives after the turn ended cannot land on the next turn (`api/chat-steer-route.ts`).
 */
export interface ChatRunStarted {
  readonly _tag: "ChatRunStarted";
  readonly runId: string;
}

/**
 * Cortex's own stream event: a live user steering message was queued onto a running
 * turn or subagent worker (`UserSteeringQueued`) before the kernel applies it.
 */
export interface ChatSteeringQueuedEvent {
  readonly _tag: "UserSteeringQueued";
  readonly id: string;
  readonly text: string;
}

/** What a chat turn's SSE carries: the runtime's stream events, Cortex's live strategy `StepEvent`s (strategy-steps.ts), {@link ChatRunStarted}, and {@link ChatSteeringQueuedEvent}. */
export type ChatStreamEvent = AgentStreamEvent | StepEvent | ChatRunStarted | ChatSteeringQueuedEvent;

/** Most events kept for replay per turn; older ones are dropped first. */
export const MAX_BUFFERED_EVENTS = 20_000;
/** How long a finished turn stays attachable (a client that reconnects just after the end still gets its last events). */
export const FINISHED_TURN_RETENTION_MS = 60_000;

const isTerminal = (e: ChatStreamEvent): boolean =>
  e._tag === "StreamCompleted" || e._tag === "StreamError" || e._tag === "StreamCancelled";

/** One buffered event with its absolute position. */
export interface NumberedEvent {
  readonly id: number;
  readonly event: ChatStreamEvent;
}

/** One tool call captured in an in-flight turn's live snapshot. */
export interface LiveTurnToolCallSnapshot {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "done" | "failed";
  readonly iteration: number;
  readonly args?: unknown;
  readonly result?: string;
  readonly error?: string;
}

/** One reasoning step captured in an in-flight turn's live snapshot. */
export interface LiveTurnStepSnapshot {
  readonly iteration: number;
  readonly thought: string;
  readonly thinking?: string;
}

/** In-memory summary of an in-flight turn's accumulated tokens, tool calls, and reasoning steps. */
export interface LiveTurnSnapshot {
  readonly content: string;
  readonly tokensUsed: number;
  readonly toolCalls: readonly LiveTurnToolCallSnapshot[];
  readonly reasoningSteps: readonly LiveTurnStepSnapshot[];
  readonly eventCount: number;
}

/** What a reconnecting client needs to draw the turn before its events arrive. */
export interface DetachedTurnInfo {
  readonly sessionId: string;
  /** The user message the turn answers (it is stored with the turn only when the turn ends). */
  readonly message: string;
  readonly startedAt: number;
  /** True until the turn's stream ended. */
  readonly active: boolean;
  /** True when the user prompt turn is already persisted in `cortex_chat_turns` (e.g. subagent worker drill-in). */
  readonly userTurnPersisted?: boolean;
  /** Accumulated live assistant progress so a reattaching client renders tokens/tools immediately. */
  readonly liveSnapshot?: LiveTurnSnapshot;
}

/** One running (or just finished) turn with its replay buffer. */
export class DetachedTurn {
  readonly startedAt = Date.now();
  private events: ChatStreamEvent[] = [];
  /** Absolute id of `events[0]` (events dropped from the front advance it). */
  private base = 0;
  private done = false;
  private readonly wake = new Set<() => void>();
  private readonly settle: Promise<void>;
  private resolveSettle: () => void = () => {};

  constructor(
    readonly sessionId: string,
    readonly message: string,
    readonly userTurnPersisted = false,
  ) {
    this.settle = new Promise<void>((r) => {
      this.resolveSettle = r;
    });
  }

  /** Resolves once the source stream has fully ended (the producer's cleanup, e.g. persisting the turn, has run). */
  whenEnded(): Promise<void> {
    return this.settle;
  }

  /** True until the turn's stream ended. */
  get active(): boolean {
    return !this.done;
  }

  /** Fold buffered events into an immediate JSON snapshot for clients reattaching mid-turn. */
  liveSnapshot(): LiveTurnSnapshot {
    let content = "";
    let tokensUsed = 0;
    let currentIteration = 1;
    const toolCalls: Array<{
      id: string;
      name: string;
      status: "running" | "done" | "failed";
      iteration: number;
      args?: unknown;
      result?: string;
      error?: string;
    }> = [];
    const reasoningSteps: Array<{ iteration: number; thought: string; thinking?: string }> = [];

    for (const raw of this.events) {
      switch (raw._tag) {
        case "TextDelta":
          content += raw.text;
          break;
        case "IterationProgress":
          if (raw.iteration > 0) currentIteration = raw.iteration;
          break;
        case "ThoughtEmitted": {
          const text = raw.content.trim();
          const iter = raw.iteration > 0 ? raw.iteration : currentIteration;
          if (text) {
            const existing = reasoningSteps.find((s) => s.iteration === iter);
            if (existing) existing.thought = existing.thought ? `${existing.thought}\n${text}` : text;
            else reasoningSteps.push({ iteration: iter, thought: text });
          }
          break;
        }
        case "ThinkingEmitted": {
          const text = raw.content.trim();
          const iter = raw.iteration > 0 ? raw.iteration : currentIteration;
          if (text) {
            const existing = reasoningSteps.find((s) => s.iteration === iter);
            if (existing) existing.thinking = existing.thinking ? `${existing.thinking}\n${text}` : text;
            else reasoningSteps.push({ iteration: iter, thought: "", thinking: text });
          }
          break;
        }
        case "ToolCallStarted": {
          const name = raw.toolName;
          const id = raw.callId || `${name}-${toolCalls.length + 1}`;
          if (name && !toolCalls.some((c) => c.id === id)) {
            toolCalls.push({
              id,
              name,
              status: "running",
              iteration: currentIteration,
              ...(raw.args !== undefined ? { args: raw.args } : {}),
            });
          }
          break;
        }
        case "ToolCallCompleted": {
          const name = raw.toolName;
          const id = raw.callId || `${name}-${toolCalls.length + 1}`;
          const status = raw.success === false ? "failed" : "done";
          const existing = toolCalls.find((c) => c.id === id);
          if (existing) {
            existing.status = status;
            if (raw.args !== undefined && existing.args === undefined) existing.args = raw.args;
            if (typeof raw.result === "string") existing.result = raw.result;
            if (typeof raw.error === "string") existing.error = raw.error;
          } else if (name) {
            toolCalls.push({
              id,
              name,
              status,
              iteration: currentIteration,
              ...(raw.args !== undefined ? { args: raw.args } : {}),
              ...(typeof raw.result === "string" ? { result: raw.result } : {}),
              ...(typeof raw.error === "string" ? { error: raw.error } : {}),
            });
          }
          break;
        }
        case "TokenUsage":
          if (Number.isFinite(raw.tokensTotal)) tokensUsed += raw.tokensTotal;
          break;
        case "StreamCompleted":
          if (raw.output.trim().length > 0) content = raw.output;
          break;
      }
    }

    return {
      content,
      tokensUsed,
      toolCalls,
      reasoningSteps,
      eventCount: this.events.length,
    };
  }

  /** Info for a client that attaches after the fact. */
  info(): DetachedTurnInfo {
    return {
      sessionId: this.sessionId,
      message: this.message,
      startedAt: this.startedAt,
      active: !this.done,
      ...(this.userTurnPersisted ? { userTurnPersisted: true } : {}),
      liveSnapshot: this.liveSnapshot(),
    };
  }

  /** Append an event and wake the readers. */
  push(event: ChatStreamEvent): void {
    this.events.push(event);
    if (this.events.length > MAX_BUFFERED_EVENTS) {
      const drop = this.events.length - MAX_BUFFERED_EVENTS;
      this.events.splice(0, drop);
      this.base += drop;
    }
    this.notify();
  }

  /** Mark the stream ended; readers drain what is buffered, then finish. */
  end(): void {
    this.done = true;
    this.resolveSettle();
    this.notify();
  }

  /** Oldest absolute id still buffered. */
  get oldestId(): number {
    return this.base;
  }

  /** One past the newest absolute id. */
  get nextId(): number {
    return this.base + this.events.length;
  }

  private notify(): void {
    const waiting = [...this.wake];
    this.wake.clear();
    for (const w of waiting) w();
  }

  /**
   * Replay from `fromId` (0 = the start), then follow live events until the turn
   * ends or `signal` aborts. An id older than the buffer resumes from the oldest.
   */
  async *attach(fromId = 0, signal?: AbortSignal): AsyncGenerator<NumberedEvent> {
    let next = Math.max(fromId, 0);
    for (;;) {
      if (signal?.aborted) return;
      if (next < this.base) next = this.base;
      while (next < this.base + this.events.length) {
        const event = this.events[next - this.base]!;
        const id = next;
        next += 1;
        yield { id, event };
        if (isTerminal(event)) return;
      }
      if (this.done) return;
      // Wait for the next event, the turn's end, or the reader leaving.
      await new Promise<void>((resolve) => {
        const wakeUp = (): void => {
          signal?.removeEventListener("abort", wakeUp);
          this.wake.delete(wakeUp);
          resolve();
        };
        this.wake.add(wakeUp);
        signal?.addEventListener("abort", wakeUp, { once: true });
      });
    }
  }
}

/** The session's detached turns (one in flight per session, plus the one that just finished). */
export class DetachedTurns {
  private readonly turns = new Map<string, DetachedTurn>();

  /**
   * Run `source` to its end in the background, buffering every event, and return the
   * turn to attach to. A source that throws ends the turn with a `StreamError`.
   * `retentionMs` is how long the finished turn stays attachable.
   */
  start(
    sessionId: string,
    message: string,
    source: AsyncIterable<ChatStreamEvent>,
    retentionMs = FINISHED_TURN_RETENTION_MS,
  ): DetachedTurn {
    const turn = new DetachedTurn(sessionId, message);
    this.turns.set(sessionId, turn);
    void (async () => {
      try {
        for await (const event of source) turn.push(event);
      } catch (e) {
        turn.push({ _tag: "StreamError", cause: causeLineOf(e) ?? "Chat stream failed" });
      } finally {
        turn.end();
        const timer = setTimeout(() => {
          if (this.turns.get(sessionId) === turn) this.turns.delete(sessionId);
        }, retentionMs);
        // A pending retention timer must not keep the process (or a test run) alive.
        timer.unref?.();
      }
    })();
    return turn;
  }

  /**
   * Open a push-driven detached turn (used when events are pushed externally, e.g. a
   * bridged runtime subagent worker projecting live events into its drill-in chat session).
   */
  openPush(
    sessionId: string,
    message: string,
    opts: { readonly userTurnPersisted?: boolean; readonly retentionMs?: number } = {},
  ): { readonly turn: DetachedTurn; readonly finish: () => void } {
    const turn = new DetachedTurn(sessionId, message, opts.userTurnPersisted === true);
    this.turns.set(sessionId, turn);
    const retentionMs = opts.retentionMs ?? FINISHED_TURN_RETENTION_MS;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      turn.end();
      const timer = setTimeout(() => {
        if (this.turns.get(sessionId) === turn) this.turns.delete(sessionId);
      }, retentionMs);
      timer.unref?.();
    };
    return { turn, finish };
  }

  /** The session's turn: running, or finished within the retention window. */
  get(sessionId: string): DetachedTurn | undefined {
    return this.turns.get(sessionId);
  }

  /** The session's turn only while it is still running. */
  running(sessionId: string): DetachedTurn | undefined {
    const t = this.turns.get(sessionId);
    return t?.active ? t : undefined;
  }
}

/** One SSE frame: `id:` (the event's absolute position, the client's resume cursor) then the event. */
export const sseFrame = ({ id, event }: NumberedEvent): string => `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
