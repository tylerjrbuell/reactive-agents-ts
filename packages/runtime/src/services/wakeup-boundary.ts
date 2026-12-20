/**
 * wakeup-boundary.ts — Strict AgentMessage -> LLMMessage wakeup translation
 * boundary (Train 4 Slice 4).
 *
 * Enforces that every cross-bot or external wakeup stimulus enters the LLM
 * prompt exclusively as a `role: "user"` message with explicit sender
 * attribution, stripped control/role-injection markers, and fenced payload
 * delimiters. Role-spoofing fields (`role: "system"`, `"assistant"`, `"tool"`,
 * etc.) are rejected fail-closed before schema decoding.
 */
import { Data, Effect, ParseResult, Schema } from "effect";
import type { LLMMessage } from "@reactive-agents/llm-provider";
import { emitBotFact } from "./bot-fact-emitter.js";

/** Default maximum payload length (in UTF-16 code units) accepted at the wakeup boundary. */
export const DEFAULT_MAX_WAKEUP_PAYLOAD_LENGTH = 32_768;

/** All valid {@link AgentMessage} kinds. */
export const AGENT_MESSAGE_KINDS = [
  "question",
  "handoff",
  "status",
  "external",
] as const;

/** Effect Schema for {@link AgentMessageKind}. */
export const AgentMessageKindSchema = Schema.Literal(...AGENT_MESSAGE_KINDS);

/** Semantic category of an {@link AgentMessage}. */
export type AgentMessageKind = typeof AgentMessageKindSchema.Type;

/** All valid trust levels for an {@link AgentMessage}. */
export const AGENT_MESSAGE_TRUST_LEVELS = [
  "untrusted",
  "peer",
  "verified-peer",
] as const;

/** Effect Schema for {@link AgentMessageTrust}. */
export const AgentMessageTrustSchema = Schema.Literal(
  ...AGENT_MESSAGE_TRUST_LEVELS,
);

/** Trust classification attached to an {@link AgentMessage}. */
export type AgentMessageTrust = typeof AgentMessageTrustSchema.Type;

/** Effect Schema for a validated {@link AgentMessage} wakeup envelope. */
export const AgentMessageSchema = Schema.Struct({
  messageId: Schema.String,
  senderId: Schema.String,
  recipientId: Schema.optional(Schema.String),
  kind: AgentMessageKindSchema,
  hopCount: Schema.Number,
  trust: AgentMessageTrustSchema,
  origin: Schema.String,
  payload: Schema.String,
  correlationId: Schema.optional(Schema.String),
  timestamp: Schema.Number,
  metadata: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
});

/** Validated cross-bot or external wakeup envelope. */
export type AgentMessage = typeof AgentMessageSchema.Type;

/** Structured failure reasons emitted by {@link WakeupBoundaryError}. */
export type WakeupBoundaryErrorReason =
  | "invalid-envelope"
  | "role-spoofing-detected"
  | "empty-payload"
  | "payload-too-large"
  | "invalid-hop-count";

/**
 * Typed fail-closed error raised when a candidate wakeup message violates the
 * {@link AgentMessage} contract or attempts role spoofing.
 */
export class WakeupBoundaryError extends Data.TaggedError(
  "WakeupBoundaryError",
)<{
  readonly reason: WakeupBoundaryErrorReason;
  readonly message: string;
  readonly field?: string;
  readonly cause?: unknown;
}> {}

/** Options controlling {@link validateAgentMessage} and {@link translateAgentMessageToLLMMessage}. */
export interface WakeupBoundaryOptions {
  /** Maximum permitted payload length (default: {@link DEFAULT_MAX_WAKEUP_PAYLOAD_LENGTH}). */
  readonly maxPayloadLength?: number;
}

/**
 * Narrowed {@link LLMMessage} produced at the wakeup boundary.
 * Guaranteed to have `role: "user"` and a plain `string` content payload.
 */
export interface WakeupLLMMessage {
  readonly role: "user";
  readonly content: string;
}

const decodeAgentMessageStrict = Schema.decodeUnknown(AgentMessageSchema, {
  errors: "all",
  onExcessProperty: "error",
});

// Control chars excluding \t (0x09), \n (0x0A), and \r (0x0D).
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

// Known chat-template role/system boundary injection markers.
const ROLE_INJECTION_MARKERS_RE =
  /<\|im_start\|>|<\|im_end\|>|<\|system\|>|<\|assistant\|>|<\|user\|>|<<SYS>>|<\/?SYS>>|<\/SYS>>/gi;

// Closing fence tag inside untrusted payloads.
const CLOSING_FENCE_RE = /<\/agent_message\s*>/gi;

function boundaryFail(
  reason: WakeupBoundaryErrorReason,
  message: string,
  field?: string,
  cause?: unknown,
): Effect.Effect<never, WakeupBoundaryError> {
  return Effect.fail(
    new WakeupBoundaryError({
      reason,
      message,
      ...(field !== undefined ? { field } : {}),
      ...(cause !== undefined ? { cause } : {}),
    }),
  );
}

function escapeFenceAttr(value: string): string {
  return value
    .replace(CONTROL_CHARS_RE, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sanitizeWakeupPayload(raw: string): string {
  return raw
    .replace(CONTROL_CHARS_RE, "")
    .replace(ROLE_INJECTION_MARKERS_RE, "")
    .replace(CLOSING_FENCE_RE, "&lt;/agent_message&gt;");
}

function requireNonEmptyTrimmed(
  value: string,
  field: string,
): Effect.Effect<string, WakeupBoundaryError> {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return boundaryFail(
      "invalid-envelope",
      `AgentMessage field "${field}" must be a non-empty string.`,
      field,
    );
  }
  return Effect.succeed(trimmed);
}

/**
 * Validate an unknown candidate input against the strict {@link AgentMessageSchema}
 * wakeup envelope contract.
 *
 * Fail-closed guarantees:
 * - Rejects non-object inputs with `"invalid-envelope"`.
 * - Rejects any object carrying a `role` property (`"system"`, `"assistant"`,
 *   `"tool"`, or any non-undefined value) with `"role-spoofing-detected"` before
 *   schema decoding.
 * - Rejects excess/unknown fields, empty trimmed identifiers/payloads, negative
 *   or non-integer `hopCount`, and payloads exceeding `maxPayloadLength`.
 *
 * @param input - Candidate wakeup message payload
 * @param options - Optional boundary validation limits
 * @returns Effect producing a validated {@link AgentMessage} or failing with {@link WakeupBoundaryError}
 */
function extractWakeupFactFields(input: unknown): {
  readonly agentId?: string;
  readonly messageId?: string;
  readonly senderId?: string;
  readonly kind?: string;
  readonly hopCount?: number;
  readonly trust?: string;
  readonly origin?: string;
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {};
  }
  const rec = input as Readonly<Record<string, unknown>>;
  return {
    ...(typeof rec.recipientId === "string" && rec.recipientId.trim().length > 0
      ? { agentId: rec.recipientId.trim() }
      : {}),
    ...(typeof rec.messageId === "string" && rec.messageId.trim().length > 0
      ? { messageId: rec.messageId.trim() }
      : {}),
    ...(typeof rec.senderId === "string" && rec.senderId.trim().length > 0
      ? { senderId: rec.senderId.trim() }
      : {}),
    ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
    ...(typeof rec.hopCount === "number" && Number.isFinite(rec.hopCount)
      ? { hopCount: rec.hopCount }
      : {}),
    ...(typeof rec.trust === "string" ? { trust: rec.trust } : {}),
    ...(typeof rec.origin === "string" && rec.origin.trim().length > 0
      ? { origin: rec.origin.trim() }
      : {}),
  };
}

function emitWakeupCompleted(msg: AgentMessage): Effect.Effect<void, never, never> {
  return emitBotFact({
    _tag: "WakeupBoundaryFact",
    ...(msg.recipientId !== undefined ? { agentId: msg.recipientId } : {}),
    messageId: msg.messageId,
    senderId: msg.senderId,
    kind: msg.kind,
    outcome: "completed",
    hopCount: msg.hopCount,
    trust: msg.trust,
    origin: msg.origin,
    timestamp: Date.now(),
  });
}

function emitWakeupRejected(
  input: unknown,
  err: WakeupBoundaryError,
): Effect.Effect<void, never, never> {
  return emitBotFact({
    _tag: "WakeupBoundaryFact",
    ...extractWakeupFactFields(input),
    outcome: "rejected",
    reason: err.reason,
    ...(err.field !== undefined ? { field: err.field } : {}),
    timestamp: Date.now(),
  });
}

function validateAgentMessageImpl(
  input: unknown,
  options?: WakeupBoundaryOptions,
): Effect.Effect<AgentMessage, WakeupBoundaryError> {
  return Effect.gen(function* () {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return yield* boundaryFail(
        "invalid-envelope",
        "AgentMessage input must be a non-null plain object.",
      );
    }

    const candidate = input as Readonly<Record<string, unknown>>;
    if (
      Object.prototype.hasOwnProperty.call(candidate, "role") &&
      candidate.role !== undefined
    ) {
      return yield* boundaryFail(
        "role-spoofing-detected",
        `AgentMessage must not declare a "role" field (received ${JSON.stringify(candidate.role)}).`,
        "role",
      );
    }

    const decoded = yield* decodeAgentMessageStrict(input).pipe(
      Effect.mapError(
        (parseErr) =>
          new WakeupBoundaryError({
            reason: "invalid-envelope",
            message: `Invalid AgentMessage envelope: ${ParseResult.TreeFormatter.formatErrorSync(parseErr)}`,
            cause: parseErr,
          }),
      ),
    );

    const messageId = yield* requireNonEmptyTrimmed(decoded.messageId, "messageId");
    const senderId = yield* requireNonEmptyTrimmed(decoded.senderId, "senderId");
    const origin = yield* requireNonEmptyTrimmed(decoded.origin, "origin");

    const recipientId =
      decoded.recipientId !== undefined
        ? yield* requireNonEmptyTrimmed(decoded.recipientId, "recipientId")
        : undefined;

    const correlationId =
      decoded.correlationId !== undefined
        ? yield* requireNonEmptyTrimmed(decoded.correlationId, "correlationId")
        : undefined;

    if (!Number.isFinite(decoded.timestamp)) {
      return yield* boundaryFail(
        "invalid-envelope",
        `AgentMessage field "timestamp" must be a finite number (received ${String(decoded.timestamp)}).`,
        "timestamp",
      );
    }

    if (
      !Number.isFinite(decoded.hopCount) ||
      !Number.isInteger(decoded.hopCount) ||
      decoded.hopCount < 0
    ) {
      return yield* boundaryFail(
        "invalid-hop-count",
        `AgentMessage field "hopCount" must be a non-negative integer (received ${String(decoded.hopCount)}).`,
        "hopCount",
      );
    }

    if (decoded.payload.trim().length === 0) {
      return yield* boundaryFail(
        "empty-payload",
        `AgentMessage field "payload" must not be empty or whitespace-only.`,
        "payload",
      );
    }

    const maxPayloadLength =
      options?.maxPayloadLength ?? DEFAULT_MAX_WAKEUP_PAYLOAD_LENGTH;
    if (decoded.payload.length > maxPayloadLength) {
      return yield* boundaryFail(
        "payload-too-large",
        `AgentMessage payload length (${decoded.payload.length}) exceeds maximum (${maxPayloadLength}).`,
        "payload",
      );
    }

    return {
      ...decoded,
      messageId,
      senderId,
      origin,
      ...(recipientId !== undefined ? { recipientId } : {}),
      ...(correlationId !== undefined ? { correlationId } : {}),
    };
  });
}

export function validateAgentMessage(
  input: unknown,
  options?: WakeupBoundaryOptions,
): Effect.Effect<AgentMessage, WakeupBoundaryError> {
  return validateAgentMessageImpl(input, options).pipe(
    Effect.tap(emitWakeupCompleted),
    Effect.tapError((err) => emitWakeupRejected(input, err)),
  );
}

/**
 * Validate and translate an {@link AgentMessage} into a safe `role: "user"`
 * {@link WakeupLLMMessage}.
 *
 * Strips control characters and known chat-template role-injection markers,
 * escapes closing `</agent_message>` tags, and fences the payload with explicit
 * sender attribution metadata.
 *
 * @param input - Candidate wakeup message payload
 * @param options - Optional boundary validation limits
 * @returns Effect producing a {@link WakeupLLMMessage} or failing with {@link WakeupBoundaryError}
 */
export function translateAgentMessageToLLMMessage(
  input: unknown,
  options?: WakeupBoundaryOptions,
): Effect.Effect<WakeupLLMMessage, WakeupBoundaryError> {
  return Effect.gen(function* () {
    const msg = yield* validateAgentMessageImpl(input, options);
    const sanitized = sanitizeWakeupPayload(msg.payload);
    if (sanitized.trim().length === 0) {
      return yield* boundaryFail(
        "empty-payload",
        "AgentMessage payload is empty after stripping control and role-injection markers.",
        "payload",
      );
    }

    const attrs: string[] = [
      `messageId="${escapeFenceAttr(msg.messageId)}"`,
      `senderId="${escapeFenceAttr(msg.senderId)}"`,
      `kind="${escapeFenceAttr(msg.kind)}"`,
      `origin="${escapeFenceAttr(msg.origin)}"`,
      `trust="${escapeFenceAttr(msg.trust)}"`,
      `hopCount="${String(msg.hopCount)}"`,
    ];
    if (msg.recipientId !== undefined) {
      attrs.push(`recipientId="${escapeFenceAttr(msg.recipientId)}"`);
    }
    if (msg.correlationId !== undefined) {
      attrs.push(`correlationId="${escapeFenceAttr(msg.correlationId)}"`);
    }

    const content = `<agent_message ${attrs.join(" ")}>\n${sanitized}\n</agent_message>`;
    yield* emitWakeupCompleted(msg);
    return {
      role: "user" as const,
      content,
    };
  }).pipe(
    Effect.tapError((err) => emitWakeupRejected(input, err)),
  );
}

/**
 * Type guard verifying that an {@link LLMMessage} conforms to the wakeup
 * boundary invariant (`role === "user"` and plain string `content`).
 *
 * @param msg - Candidate LLMMessage
 * @returns `true` if `msg` is a safe {@link WakeupLLMMessage}
 */
export function isSafeWakeupLLMMessage(
  msg: LLMMessage,
): msg is WakeupLLMMessage {
  return msg.role === "user" && typeof msg.content === "string";
}
