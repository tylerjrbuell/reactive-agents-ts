/**
 * bot-send.ts — Single-hop cross-bot messaging service (Train 4 Slice 4).
 *
 * Implements `bot:send` with three semantic message kinds:
 * - `"question"` and `"handoff"`: gated by `preWake` and translated through the
 *   strict `AgentMessage -> WakeupLLMMessage` boundary before waking the target.
 * - `"status"`: strictly passive-only — recorded in the target's inbox and
 *   NEVER invokes `preWake` or wakes the target bot.
 *
 * Enforces loop-free delivery via `MAX_BOT_SEND_HOPS = 1` (any message whose
 * next hop exceeds 1 is rejected with `hop-limit-exceeded`) and denies
 * self-sends (`fromBotId === toBotId`).
 */
import { Cause, Context, Data, Effect, Layer, Ref, Schema } from "effect";
import { randomUUID } from "node:crypto";
import {
  evaluateBotWakeup,
  type BotLifecycleHooksService,
  type HookReturn,
  type PreWakeDecision,
} from "./bot-lifecycle-hooks.js";
import {
  translateAgentMessageToLLMMessage,
  validateAgentMessage,
  type AgentMessage,
  type WakeupBoundaryOptions,
  type WakeupLLMMessage,
} from "./wakeup-boundary.js";

/** Maximum permitted hop count for `bot:send` messages (single-hop only). */
export const MAX_BOT_SEND_HOPS = 1 as const;

/** All valid `bot:send` message kinds. */
export const BOT_SEND_KINDS = ["question", "handoff", "status"] as const;

/** Effect Schema for {@link BotSendKind}. */
export const BotSendKindSchema = Schema.Literal(...BOT_SEND_KINDS);

/** Semantic kind of a `bot:send` message. */
export type BotSendKind = typeof BotSendKindSchema.Type;

/** Effect Schema for a {@link BotSendRequest}. */
export const BotSendRequestSchema = Schema.Struct({
  messageId: Schema.optional(Schema.String),
  fromBotId: Schema.String,
  toBotId: Schema.String,
  kind: BotSendKindSchema,
  body: Schema.String,
  hopCount: Schema.optional(Schema.Number),
  originChain: Schema.optional(Schema.Array(Schema.String)),
  correlationId: Schema.optional(Schema.String),
  metadata: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
  timestamp: Schema.optional(Schema.Number),
});

/** Input payload accepted by {@link BotSendServiceShape.send}. */
export type BotSendRequest = typeof BotSendRequestSchema.Type;

/** Structured failure reasons emitted by {@link BotSendError}. */
export type BotSendErrorReason =
  | "hop-limit-exceeded"
  | "self-send-denied"
  | "invalid-request"
  | "delivery-failed";

/**
 * Typed fail-closed error raised by {@link BotSendService} when a cross-bot
 * send violates single-hop, self-send, envelope, or delivery invariants.
 */
export class BotSendError extends Data.TaggedError("BotSendError")<{
  readonly reason: BotSendErrorReason;
  readonly message: string;
  readonly fromBotId?: string;
  readonly toBotId?: string;
  readonly hopCount?: number;
  readonly cause?: unknown;
}> {}

/** Payload delivered to `onWake` when a `"question"` or `"handoff"` wakes a target bot. */
export interface BotSendWakePayload {
  readonly toBotId: string;
  readonly fromBotId: string;
  readonly kind: "question" | "handoff";
  readonly agentMessage: AgentMessage;
  readonly llmMessage: WakeupLLMMessage;
  readonly preWakeDecision: PreWakeDecision;
}

/** Inbox delivery record stored for every delivered `bot:send` message. */
export interface BotSendDeliveryRecord {
  readonly messageId: string;
  readonly fromBotId: string;
  readonly toBotId: string;
  readonly kind: BotSendKind;
  readonly hopCount: number;
  readonly passiveOnly: boolean;
  readonly wokeTarget: boolean;
  readonly agentMessage: AgentMessage;
  readonly wakeDecision?: PreWakeDecision;
  readonly deliveredAt: number;
}

/** Result returned by {@link BotSendServiceShape.send}. */
export interface BotSendResult {
  readonly messageId: string;
  readonly delivered: boolean;
  readonly wokeTarget: boolean;
  readonly hopCount: number;
  readonly kind: BotSendKind;
  readonly passiveOnly: boolean;
  readonly wakeDecision?: PreWakeDecision;
}

/** Configuration options for {@link makeBotSendService} and {@link BotSendServiceLive}. */
export interface BotSendServiceOptions {
  /** Optional explicit lifecycle hooks service (falls back to ambient `BotLifecycleHooks`). */
  readonly hooks?: BotLifecycleHooksService;
  /** Optional callback invoked when a message is recorded in the target inbox. */
  readonly onDeliver?: (record: BotSendDeliveryRecord) => HookReturn<void>;
  /** Optional callback invoked when a `"question"` or `"handoff"` wakes the target bot. */
  readonly onWake?: (payload: BotSendWakePayload) => HookReturn<void>;
  /** Optional wakeup boundary validation options (e.g. `maxPayloadLength`). */
  readonly boundaryOptions?: WakeupBoundaryOptions;
  /** Optional custom message ID generator (defaults to `msg_<uuid>`). */
  readonly messageIdGenerator?: () => string;
}

/** Effect service interface for single-hop cross-bot messaging. */
export interface BotSendServiceShape {
  /** Send a cross-bot message enforcing single-hop, passive-status, preWake, and boundary translation. */
  readonly send: (
    req: BotSendRequest,
  ) => Effect.Effect<BotSendResult, BotSendError>;
  /** Retrieve all delivered inbox records for `botId` in delivery order. */
  readonly getInbox: (
    botId: string,
  ) => Effect.Effect<readonly BotSendDeliveryRecord[], never>;
}

/** Effect Context.Tag for {@link BotSendServiceShape}. */
export class BotSendService extends Context.Tag("BotSendService")<
  BotSendService,
  BotSendServiceShape
>() {}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

function invokeCallback(
  fn: () => HookReturn<void>,
  context: { readonly fromBotId: string; readonly toBotId: string; readonly hopCount: number; readonly label: string },
): Effect.Effect<void, BotSendError> {
  return Effect.suspend(() => {
    const result = fn();
    if (Effect.isEffect(result)) {
      return result as Effect.Effect<void, never, never>;
    }
    if (isPromiseLike(result)) {
      return Effect.tryPromise({
        try: () => result as Promise<void>,
        catch: (cause) =>
          new BotSendError({
            reason: "delivery-failed",
            message: `bot:send ${context.label} callback rejected: ${String(cause)}`,
            fromBotId: context.fromBotId,
            toBotId: context.toBotId,
            hopCount: context.hopCount,
            cause,
          }),
      });
    }
    return Effect.void;
  }).pipe(
    Effect.catchAllCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.fail(
            new BotSendError({
              reason: "delivery-failed",
              message: `bot:send ${context.label} callback failed: ${Cause.pretty(cause)}`,
              fromBotId: context.fromBotId,
              toBotId: context.toBotId,
              hopCount: context.hopCount,
              cause,
            }),
          ),
    ),
  );
}

/**
 * Construct a {@link BotSendServiceShape} instance with an in-memory mailbox
 * and single-hop loop protection.
 *
 * @param options - Optional lifecycle hooks, delivery/wake observers, and boundary limits
 * @returns Effect producing a {@link BotSendServiceShape}
 */
export function makeBotSendService(
  options?: BotSendServiceOptions,
): Effect.Effect<BotSendServiceShape, never> {
  return Effect.gen(function* () {
    const inboxRef = yield* Ref.make<
      ReadonlyMap<string, readonly BotSendDeliveryRecord[]>
    >(new Map());

    const appendInbox = (
      botId: string,
      record: BotSendDeliveryRecord,
    ): Effect.Effect<void, never> =>
      Ref.update(inboxRef, (current) => {
        const next = new Map(current);
        const existing = next.get(botId) ?? [];
        next.set(botId, [...existing, record]);
        return next;
      });

    const send = (
      req: BotSendRequest,
    ): Effect.Effect<BotSendResult, BotSendError> =>
      Effect.gen(function* () {
        if (typeof req !== "object" || req === null) {
          return yield* Effect.fail(
            new BotSendError({
              reason: "invalid-request",
              message: "bot:send request must be a non-null object.",
            }),
          );
        }

        const fromBotId =
          typeof req.fromBotId === "string" ? req.fromBotId.trim() : "";
        const toBotId =
          typeof req.toBotId === "string" ? req.toBotId.trim() : "";
        const body = typeof req.body === "string" ? req.body : "";

        if (fromBotId.length === 0) {
          return yield* Effect.fail(
            new BotSendError({
              reason: "invalid-request",
              message: 'bot:send field "fromBotId" must be a non-empty string.',
            }),
          );
        }

        if (toBotId.length === 0) {
          return yield* Effect.fail(
            new BotSendError({
              reason: "invalid-request",
              message: 'bot:send field "toBotId" must be a non-empty string.',
              fromBotId,
            }),
          );
        }

        if (
          req.kind !== "question" &&
          req.kind !== "handoff" &&
          req.kind !== "status"
        ) {
          return yield* Effect.fail(
            new BotSendError({
              reason: "invalid-request",
              message: `bot:send field "kind" must be "question", "handoff", or "status" (received ${JSON.stringify(req.kind)}).`,
              fromBotId,
              toBotId,
            }),
          );
        }

        if (body.trim().length === 0) {
          return yield* Effect.fail(
            new BotSendError({
              reason: "invalid-request",
              message: 'bot:send field "body" must be a non-empty string.',
              fromBotId,
              toBotId,
            }),
          );
        }

        if (fromBotId === toBotId) {
          return yield* Effect.fail(
            new BotSendError({
              reason: "self-send-denied",
              message: `Bot "${fromBotId}" cannot send a bot:send message to itself.`,
              fromBotId,
              toBotId,
            }),
          );
        }

        if (req.hopCount !== undefined) {
          if (
            !Number.isFinite(req.hopCount) ||
            !Number.isInteger(req.hopCount) ||
            req.hopCount < 0
          ) {
            return yield* Effect.fail(
              new BotSendError({
                reason: "invalid-request",
                message: `bot:send field "hopCount" must be a non-negative integer (received ${String(req.hopCount)}).`,
                fromBotId,
                toBotId,
              }),
            );
          }
        }

        const priorHops = Math.max(
          req.hopCount ?? 0,
          req.originChain?.length ?? 0,
        );
        const nextHopCount = priorHops + 1;

        if (nextHopCount > MAX_BOT_SEND_HOPS) {
          return yield* Effect.fail(
            new BotSendError({
              reason: "hop-limit-exceeded",
              message: `bot:send single-hop limit exceeded: next hop ${nextHopCount} > ${MAX_BOT_SEND_HOPS} (${fromBotId} -> ${toBotId}).`,
              fromBotId,
              toBotId,
              hopCount: nextHopCount,
            }),
          );
        }

        const timestamp = req.timestamp ?? Date.now();
        const messageId =
          req.messageId !== undefined && req.messageId.trim().length > 0
            ? req.messageId.trim()
            : options?.messageIdGenerator
              ? options.messageIdGenerator()
              : `msg_${randomUUID()}`;

        const candidateEnvelope = {
          messageId,
          senderId: fromBotId,
          recipientId: toBotId,
          kind: req.kind,
          hopCount: nextHopCount,
          trust: "peer" as const,
          origin: "bot:send",
          payload: body,
          ...(req.correlationId !== undefined
            ? { correlationId: req.correlationId }
            : {}),
          timestamp,
          ...(req.metadata !== undefined ? { metadata: req.metadata } : {}),
        };

        const agentMessage = yield* validateAgentMessage(
          candidateEnvelope,
          options?.boundaryOptions,
        ).pipe(
          Effect.mapError(
            (err) =>
              new BotSendError({
                reason: "invalid-request",
                message: `Invalid bot:send envelope: ${err.message}`,
                fromBotId,
                toBotId,
                hopCount: nextHopCount,
                cause: err,
              }),
          ),
        );

        // Hard invariant: "status" is strictly passive-only and NEVER invokes preWake or wakes the target.
        if (req.kind === "status") {
          const record: BotSendDeliveryRecord = {
            messageId: agentMessage.messageId,
            fromBotId,
            toBotId,
            kind: "status",
            hopCount: nextHopCount,
            passiveOnly: true,
            wokeTarget: false,
            agentMessage,
            deliveredAt: timestamp,
          };
          yield* appendInbox(toBotId, record);
          if (options?.onDeliver !== undefined) {
            yield* invokeCallback(() => options.onDeliver!(record), {
              fromBotId,
              toBotId,
              hopCount: nextHopCount,
              label: "onDeliver",
            });
          }
          return {
            messageId: agentMessage.messageId,
            delivered: true,
            wokeTarget: false,
            hopCount: nextHopCount,
            kind: "status",
            passiveOnly: true,
          };
        }

        const wakeupEval = yield* evaluateBotWakeup(
          {
            botId: toBotId,
            origin: "bot:send",
            message: agentMessage,
            prompt: agentMessage.payload,
            metadata: {
              fromBotId,
              kind: req.kind,
              hopCount: nextHopCount,
              ...(req.metadata ?? {}),
            },
            timestamp,
          },
          options?.hooks,
        );

        if (!wakeupEval.shouldWake) {
          const record: BotSendDeliveryRecord = {
            messageId: agentMessage.messageId,
            fromBotId,
            toBotId,
            kind: req.kind,
            hopCount: nextHopCount,
            passiveOnly: false,
            wokeTarget: false,
            agentMessage,
            wakeDecision: wakeupEval.decision,
            deliveredAt: timestamp,
          };
          yield* appendInbox(toBotId, record);
          if (options?.onDeliver !== undefined) {
            yield* invokeCallback(() => options.onDeliver!(record), {
              fromBotId,
              toBotId,
              hopCount: nextHopCount,
              label: "onDeliver",
            });
          }
          return {
            messageId: agentMessage.messageId,
            delivered: true,
            wokeTarget: false,
            hopCount: nextHopCount,
            kind: req.kind,
            passiveOnly: false,
            wakeDecision: wakeupEval.decision,
          };
        }

        const llmMessage = yield* translateAgentMessageToLLMMessage(
          agentMessage,
          options?.boundaryOptions,
        ).pipe(
          Effect.mapError(
            (err) =>
              new BotSendError({
                reason: "invalid-request",
                message: `Wakeup boundary rejected bot:send message: ${err.message}`,
                fromBotId,
                toBotId,
                hopCount: nextHopCount,
                cause: err,
              }),
          ),
        );

        const record: BotSendDeliveryRecord = {
          messageId: agentMessage.messageId,
          fromBotId,
          toBotId,
          kind: req.kind,
          hopCount: nextHopCount,
          passiveOnly: false,
          wokeTarget: true,
          agentMessage,
          wakeDecision: wakeupEval.decision,
          deliveredAt: timestamp,
        };
        yield* appendInbox(toBotId, record);

        if (options?.onDeliver !== undefined) {
          yield* invokeCallback(() => options.onDeliver!(record), {
            fromBotId,
            toBotId,
            hopCount: nextHopCount,
            label: "onDeliver",
          });
        }

        if (options?.onWake !== undefined) {
          const wakePayload: BotSendWakePayload = {
            toBotId,
            fromBotId,
            kind: req.kind,
            agentMessage,
            llmMessage,
            preWakeDecision: wakeupEval.decision,
          };
          yield* invokeCallback(() => options.onWake!(wakePayload), {
            fromBotId,
            toBotId,
            hopCount: nextHopCount,
            label: "onWake",
          });
        }

        return {
          messageId: agentMessage.messageId,
          delivered: true,
          wokeTarget: true,
          hopCount: nextHopCount,
          kind: req.kind,
          passiveOnly: false,
          wakeDecision: wakeupEval.decision,
        };
      });

    const getInbox = (
      botId: string,
    ): Effect.Effect<readonly BotSendDeliveryRecord[], never> =>
      Ref.get(inboxRef).pipe(Effect.map((map) => map.get(botId) ?? []));

    return {
      send,
      getInbox,
    };
  });
}

/**
 * Build an Effect Layer providing {@link BotSendService}.
 *
 * @param options - Optional lifecycle hooks, delivery/wake observers, and boundary limits
 * @returns Layer providing `BotSendService`
 */
export function BotSendServiceLive(
  options?: BotSendServiceOptions,
): Layer.Layer<BotSendService> {
  return Layer.effect(BotSendService, makeBotSendService(options));
}
