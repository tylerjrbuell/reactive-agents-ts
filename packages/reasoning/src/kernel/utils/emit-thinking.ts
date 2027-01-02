// File: src/kernel/utils/emit-thinking.ts
//
// `ThinkingEmitted` publisher, moved verbatim out of diagnostics.ts (2026-11-11)
// to keep that file under the 1,000-LOC new-giant bar. diagnostics.ts
// re-exports both names, so every import path is unchanged.

import { Effect, Option, Ref } from "effect";
import { EventBus, emitErrorSwallowed, errorTag } from "@reactive-agents/core";

/** Max chars of readable thinking published on `ThinkingEmitted`. */
export const THINKING_EMIT_MAX = 12_000;

/** Default throttle interval (ms) between live streamed `ThinkingEmitted` chunks. */
export const THINKING_STREAM_FLUSH_MS = 250;

/** Default buffer threshold (chars) to flush a live streamed `ThinkingEmitted` chunk. */
export const THINKING_STREAM_FLUSH_CHARS = 200;

function publishThinkingChunk(args: {
  readonly busOpt: Option.Option<import("effect").Context.Tag.Service<typeof EventBus>>;
  readonly taskId: string;
  readonly iteration: number;
  readonly content: string;
  readonly truncated: boolean;
  readonly timestamp: number;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const resolvedBus =
      args.busOpt._tag === "Some" ? args.busOpt : yield* Effect.serviceOption(EventBus);
    if (resolvedBus._tag !== "Some") return;
    yield* resolvedBus.value
      .publish({
        _tag: "ThinkingEmitted",
        taskId: args.taskId,
        iteration: args.iteration,
        content: args.content,
        ...(args.truncated ? { truncated: true } : {}),
        timestamp: args.timestamp,
      })
      .pipe(
        Effect.catchAll((err) =>
          emitErrorSwallowed({
            site: "reasoning/src/kernel/utils/diagnostics.ts:emitThinking",
            tag: errorTag(err),
          }),
        ),
      );
  });
}

/**
 * Publish the provider's readable thinking channel as ONE `ThinkingEmitted`
 * event (capped at THINKING_EMIT_MAX, `truncated: true` when cut). No event for
 * blank/absent thinking. Best-effort; no-op when no EventBus is ambient.
 */
export function emitThinking(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly thinking: string | undefined;
}): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const thinking = args.thinking;
    if (typeof thinking !== "string" || thinking.trim().length === 0) return;
    const busOpt = yield* Effect.serviceOption(EventBus);
    if (busOpt._tag !== "Some") return;
    const cut = thinking.length > THINKING_EMIT_MAX;
    yield* publishThinkingChunk({
      busOpt,
      taskId: args.taskId,
      iteration: args.iteration,
      content: cut ? thinking.slice(0, THINKING_EMIT_MAX) : thinking,
      truncated: cut,
      timestamp: Date.now(),
    });
  });
}

/** Throttled, bounded live publisher for incremental `thinking_delta` chunks. */
export interface ThinkingStreamEmitter {
  readonly push: (delta: string) => Effect.Effect<void, never>;
  readonly flush: () => Effect.Effect<void, never>;
  readonly hasEmitted: () => Effect.Effect<boolean, never>;
}

interface ThinkingStreamState {
  readonly buffer: string;
  readonly totalEmitted: number;
  readonly lastEmitAt: number;
  readonly emittedAny: boolean;
  readonly capped: boolean;
}

/**
 * Create a per-stream throttled `ThinkingEmitted` publisher:
 * - emits the first non-whitespace chunk promptly (clearing UI "Loading model"),
 * - batches subsequent deltas until `flushIntervalMs` (250ms) or `flushChars` (200 chars),
 * - caps total emitted chars at `maxChars` (`THINKING_EMIT_MAX`), flagging `truncated: true` if cut,
 * - flushes any trailing buffered delta on `flush()`.
 */
export function makeThinkingStreamEmitter(args: {
  readonly taskId: string;
  readonly iteration: number;
  readonly now?: () => number;
  readonly flushIntervalMs?: number;
  readonly flushChars?: number;
  readonly maxChars?: number;
}): Effect.Effect<ThinkingStreamEmitter, never> {
  return Effect.gen(function* () {
    const busOpt = yield* Effect.serviceOption(EventBus);
    const now = args.now ?? Date.now;
    const flushIntervalMs = args.flushIntervalMs ?? THINKING_STREAM_FLUSH_MS;
    const flushChars = args.flushChars ?? THINKING_STREAM_FLUSH_CHARS;
    const maxChars = args.maxChars ?? THINKING_EMIT_MAX;

    const stateRef = yield* Ref.make<ThinkingStreamState>({
      buffer: "",
      totalEmitted: 0,
      lastEmitAt: 0,
      emittedAny: false,
      capped: false,
    });

    const emitIfPresent = (
      chunk: { readonly content: string; readonly truncated: boolean; readonly timestamp: number } | undefined,
    ): Effect.Effect<void, never> => {
      if (chunk === undefined || chunk.content.length === 0) return Effect.void;
      return publishThinkingChunk({
        busOpt,
        taskId: args.taskId,
        iteration: args.iteration,
        content: chunk.content,
        truncated: chunk.truncated,
        timestamp: chunk.timestamp,
      });
    };

    return {
      push: (delta: string) =>
        Effect.gen(function* () {
          if (delta.length === 0) return;
          const nowMs = now();
          const chunk = yield* Ref.modify(stateRef, (s) => {
            if (s.capped) return [undefined, s] as const;
            const nextBuf = s.buffer + delta;
            if (!s.emittedAny && nextBuf.trim().length === 0) {
              return [undefined, { ...s, buffer: nextBuf }] as const;
            }
            const remaining = maxChars - s.totalEmitted;
            if (remaining <= 0) {
              return [undefined, { ...s, buffer: "", capped: true }] as const;
            }
            const shouldFlush =
              !s.emittedAny ||
              nextBuf.length >= flushChars ||
              nowMs - s.lastEmitAt >= flushIntervalMs ||
              nextBuf.length >= remaining;
            if (!shouldFlush) {
              return [undefined, { ...s, buffer: nextBuf }] as const;
            }
            const cut = nextBuf.length > remaining;
            const content = cut ? nextBuf.slice(0, remaining) : nextBuf;
            const nextTotal = s.totalEmitted + content.length;
            return [
              { content, truncated: cut, timestamp: nowMs },
              {
                buffer: "",
                totalEmitted: nextTotal,
                lastEmitAt: nowMs,
                emittedAny: true,
                capped: cut,
              },
            ] as const;
          });
          yield* emitIfPresent(chunk);
        }),
      flush: () =>
        Effect.gen(function* () {
          const nowMs = now();
          const chunk = yield* Ref.modify(stateRef, (s) => {
            if (s.capped || s.buffer.length === 0) return [undefined, s] as const;
            if (!s.emittedAny && s.buffer.trim().length === 0) {
              return [undefined, { ...s, buffer: "" }] as const;
            }
            const remaining = maxChars - s.totalEmitted;
            if (remaining <= 0) {
              return [undefined, { ...s, buffer: "", capped: true }] as const;
            }
            const cut = s.buffer.length > remaining;
            const content = cut ? s.buffer.slice(0, remaining) : s.buffer;
            const nextTotal = s.totalEmitted + content.length;
            return [
              { content, truncated: cut, timestamp: nowMs },
              {
                buffer: "",
                totalEmitted: nextTotal,
                lastEmitAt: nowMs,
                emittedAny: true,
                capped: cut,
              },
            ] as const;
          });
          yield* emitIfPresent(chunk);
        }),
      hasEmitted: () => Ref.get(stateRef).pipe(Effect.map((s) => s.emittedAny)),
    };
  });
}
