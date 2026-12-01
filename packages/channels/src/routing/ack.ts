import { Effect, Schedule } from "effect";
import type { RouteSpec } from "./types.js";

/** Default delay before the acknowledgement message (`canned` source). */
export const DEFAULT_ACK_AFTER_MS = 4000;
/** Default acknowledgement message (`canned` source). */
export const DEFAULT_ACK_TEXT = "On it...";
/** `narration` source: default delay before the one canned line, sent only when nothing went out yet. */
export const DEFAULT_STILL_WORKING_AFTER_MS = 20_000;
/** `narration` source: default canned line for a long turn that narrated nothing. */
export const DEFAULT_STILL_WORKING_TEXT = "Still working on it…";
/** Platforms expire a typing pulse after about 5 seconds; refresh a little sooner. */
export const TYPING_REFRESH_MS = 4000;
/** Longest agent-written ack (forwarded narration), in characters. */
export const MAX_ACK_CHARS = 300;

/** A route's `ack` with defaults applied. */
export interface ResolvedAck {
  readonly afterMs: number;
  readonly texts: readonly string[];
  readonly typing: boolean;
  /** The retired `"model"` source resolves to `"narration"`. */
  readonly source: "canned" | "narration";
}

/**
 * Apply defaults. Absent or `false` is off: no typing, no message. The source defaults to
 * `narration`, whose canned line waits longer ({@link DEFAULT_STILL_WORKING_AFTER_MS}) and reads
 * {@link DEFAULT_STILL_WORKING_TEXT}; `canned` keeps the 4 s "On it..." defaults. The retired
 * `"model"` source is `narration` in every respect (no side completion); `modelTimeoutMs` is ignored.
 */
export const resolveAck = (ack: RouteSpec["ack"]): ResolvedAck | undefined => {
  if (!ack) return undefined;
  const source = ack.source === "canned" ? "canned" : "narration";
  const fallback = source === "narration" ? DEFAULT_STILL_WORKING_TEXT : DEFAULT_ACK_TEXT;
  const given = ack.text === undefined ? [fallback] : typeof ack.text === "string" ? [ack.text] : ack.text;
  return {
    afterMs: ack.afterMs ?? (source === "narration" ? DEFAULT_STILL_WORKING_AFTER_MS : DEFAULT_ACK_AFTER_MS),
    texts: given.length > 0 ? given : [fallback],
    typing: ack.typing ?? true,
    source,
  };
};

/** The one line logged when a route still uses the retired `ack.source: "model"`. */
export const MODEL_ACK_RETIRED_NOTICE =
  'channels: ack.source "model" is retired and now behaves as "narration" (the agent\'s own first narration, ' +
  'no side completion). Set ack.source to "narration" or "canned"; ack.modelTimeoutMs is ignored.';

/** A notice that logs at most once per process; `fired` tells whether it already did. */
export interface OnceNotice {
  readonly emit: Effect.Effect<void>;
  readonly fired: boolean;
}

/** Build a once-per-process notice that logs `message` as a warning the first time `emit` runs. */
export const makeOnceNotice = (message: string): OnceNotice => {
  let fired = false;
  return {
    emit: Effect.suspend(() => {
      if (fired) return Effect.void;
      fired = true;
      return Effect.logWarning(message);
    }),
    get fired() {
      return fired;
    },
  };
};

/** Logged once per process by `validateRoutes` when any route uses `ack.source: "model"`. */
export const modelAckRetiredNotice: OnceNotice = makeOnceNotice(MODEL_ACK_RETIRED_NOTICE);

/** Deterministic pick: the same message id always gets the same text. */
export const pickAckText = (texts: readonly string[], seed: string): string => {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return texts[h % texts.length] ?? DEFAULT_ACK_TEXT;
};

/**
 * Make agent text safe to send as one plain chat message: drop code fences and markdown markers
 * (the ack goes out as plain text), keep link labels, collapse all whitespace to single spaces and
 * cap at {@link MAX_ACK_CHARS}. Returns `undefined` when nothing readable is left.
 */
export const sanitizeAckText = (raw: string): string | undefined => {
  const text = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return undefined;
  return text.length > MAX_ACK_CHARS ? `${text.slice(0, MAX_ACK_CHARS - 1).trimEnd()}…` : text;
};

/**
 * The final answer minus narration the sender already got as the ack: `""` when the answer only
 * repeats it, the remainder when it starts with it, else the answer unchanged. Keeps a narrated
 * line from arriving twice.
 */
export const stripSentNarration = (answer: string, narration: string | undefined): string => {
  const sent = narration?.trim();
  if (!sent) return answer;
  const trimmed = answer.trim();
  if (trimmed === sent) return "";
  return trimmed.startsWith(sent) ? trimmed.slice(sent.length).trimStart() : answer;
};

/**
 * Run `turn` while two scoped helper fibers act on the chat: a typing pulse every
 * {@link TYPING_REFRESH_MS} from the start, and one acknowledgement after `afterMs`. Both are
 * interrupted (and awaited) when the turn ends, so an ack never lands after the final reply and a
 * quick turn is never acknowledged. `pulse` / `sendAck` must not fail; the caller swallows errors.
 */
export const withTurnAck = <A, E, R>(
  turn: Effect.Effect<A, E, R>,
  plan: {
    readonly ack: ResolvedAck;
    readonly pulse: Effect.Effect<void> | undefined;
    readonly sendAck: Effect.Effect<void>;
    /** Started with the turn (the narration forwarder); interrupted with it. Must not fail. */
    readonly background?: Effect.Effect<void>;
  },
): Effect.Effect<A, E, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      if (plan.background) yield* Effect.forkScoped(plan.background);
      if (plan.ack.typing && plan.pulse) {
        yield* Effect.forkScoped(Effect.repeat(plan.pulse, Schedule.spaced(TYPING_REFRESH_MS)));
      }
      yield* Effect.forkScoped(Effect.zipRight(Effect.sleep(plan.ack.afterMs), plan.sendAck));
      return yield* turn;
    }),
  );
