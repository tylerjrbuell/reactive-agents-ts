/**
 * bot-tools.ts — First-class agent tools for persistent bot primitives (Train 4.2D).
 *
 * Exposes three Effect.Schema-validated tools backed strictly by the shipped C1
 * {@link RunStore} services (zero new DBs, zero duplicate state):
 * - `wait` — park on `event OR deadline` via {@link WaitServiceApi} with ledger
 *   dedupKey and at-most-once delivery semantics.
 * - `ask_owner` — open a durable {@link DecisionGate} linked to a {@link WorkItem}
 *   via {@link RunLedgerFactsStore.openDecisionGate} with single-active-question semantics.
 * - `bot_send` — send a single-hop `"question"`, `"handoff"`, or passive-only
 *   `"status"` message via {@link BotSendServiceShape}, enforcing loop immunity
 *   (`MAX_BOT_SEND_HOPS = 1`) and self-send denial.
 */
import { Effect, ParseResult, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { ToolExecutionError, type ToolDefinition } from "@reactive-agents/tools";
import {
  BOT_SEND_KINDS,
  BotSendKindSchema,
  type BotSendServiceShape,
} from "./bot-send.js";
import {
  DECISION_GATE_KINDS,
  DecisionGateKindSchema,
  type DecisionGate,
  type RunLedgerFactsStore,
} from "./run-ledger-facts.js";
import type { DurableWait, WaitOutcome, WaitServiceApi } from "./wait-service.js";

// ─── Tool Names ───

/** Canonical tool name for the durable event-or-deadline {@link WaitServiceApi} tool. */
export const WAIT_TOOL_NAME = "wait" as const;

/** Canonical tool name for the {@link DecisionGate} owner-question tool. */
export const ASK_OWNER_TOOL_NAME = "ask_owner" as const;

/** Canonical tool name for the single-hop {@link BotSendServiceShape} tool. */
export const BOT_SEND_TOOL_NAME = "bot_send" as const;

// ─── Input Schemas ───

/** Modes supported by the `wait` tool (`"await"` blocks; `"register"` persists only). */
export const WAIT_TOOL_MODES = ["await", "register"] as const;

/** Effect Schema for {@link WaitToolMode}. */
export const WaitToolModeSchema = Schema.Literal(...WAIT_TOOL_MODES);

/** Execution mode of the `wait` tool. */
export type WaitToolMode = typeof WaitToolModeSchema.Type;

/** Effect Schema validating inputs to the `wait` tool. */
export const WaitToolInputSchema = Schema.Struct({
  dedupKey: Schema.NonEmptyTrimmedString,
  eventName: Schema.NonEmptyTrimmedString,
  deadlineAt: Schema.optional(Schema.Finite),
  timeoutMs: Schema.optional(Schema.Finite.pipe(Schema.greaterThanOrEqualTo(0))),
  waitId: Schema.optional(Schema.NonEmptyTrimmedString),
  entityKey: Schema.optional(Schema.NonEmptyTrimmedString),
  workItemId: Schema.optional(Schema.NonEmptyTrimmedString),
  runId: Schema.optional(Schema.NonEmptyTrimmedString),
  mode: Schema.optional(WaitToolModeSchema),
});

/** Validated input payload for the `wait` tool. */
export type WaitToolInput = typeof WaitToolInputSchema.Type;

/** Effect Schema validating inputs to the `ask_owner` (`DecisionGate`) tool. */
export const AskOwnerToolInputSchema = Schema.Struct({
  workItemId: Schema.NonEmptyTrimmedString,
  prompt: Schema.NonEmptyTrimmedString,
  kind: Schema.optional(DecisionGateKindSchema),
  gateId: Schema.optional(Schema.NonEmptyTrimmedString),
  options: Schema.optional(Schema.Array(Schema.NonEmptyTrimmedString)),
  runId: Schema.optional(Schema.NonEmptyTrimmedString),
  approvalGateId: Schema.optional(Schema.NonEmptyTrimmedString),
  interactionId: Schema.optional(Schema.NonEmptyTrimmedString),
});

/** Validated input payload for the `ask_owner` tool. */
export type AskOwnerToolInput = typeof AskOwnerToolInputSchema.Type;

/** Effect Schema validating inputs to the `bot_send` tool. */
export const BotSendToolInputSchema = Schema.Struct({
  toBotId: Schema.NonEmptyTrimmedString,
  kind: BotSendKindSchema,
  body: Schema.NonEmptyTrimmedString,
  fromBotId: Schema.optional(Schema.NonEmptyTrimmedString),
  messageId: Schema.optional(Schema.NonEmptyTrimmedString),
  hopCount: Schema.optional(Schema.Int.pipe(Schema.greaterThanOrEqualTo(0))),
  originChain: Schema.optional(Schema.Array(Schema.NonEmptyTrimmedString)),
  correlationId: Schema.optional(Schema.NonEmptyTrimmedString),
  metadata: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
});

/** Validated input payload for the `bot_send` tool. */
export type BotSendToolInput = typeof BotSendToolInputSchema.Type;

// ─── Result Types ───

/** Output returned by the `wait` tool when `mode` is `"await"`. */
export interface WaitToolAwaitOutput {
  readonly mode: "await";
  readonly outcome: WaitOutcome;
  readonly wait: DurableWait;
  readonly payload?: unknown;
}

/** Output returned by the `wait` tool when `mode` is `"register"`. */
export interface WaitToolRegisterOutput {
  readonly mode: "register";
  readonly created: boolean;
  readonly wait: DurableWait;
}

/** Discriminated output union returned by the `wait` tool handler. */
export type WaitToolOutput = WaitToolAwaitOutput | WaitToolRegisterOutput;

/** Output returned by the `ask_owner` tool handler after persisting a {@link DecisionGate}. */
export interface AskOwnerToolOutput {
  readonly gateId: string;
  readonly workItemId: string;
  readonly kind: DecisionGate["kind"];
  readonly status: DecisionGate["status"];
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly createdAt: number;
}

/** Output returned by the `bot_send` tool handler. */
export interface BotSendToolOutput {
  readonly messageId: string;
  readonly delivered: boolean;
  readonly wokeTarget: boolean;
  readonly hopCount: number;
  readonly kind: BotSendToolInput["kind"];
  readonly passiveOnly: boolean;
}

// ─── Tool Entry & Option Types ───

/** Callable Effect handler shape compatible with `ToolService.register`. */
export type BotToolHandler = (
  args: Record<string, unknown>,
) => Effect.Effect<unknown, ToolExecutionError>;

/** Pair of {@link ToolDefinition} and Effect handler for a bot primitive tool. */
export interface BotToolEntry {
  readonly definition: ToolDefinition;
  readonly handler: BotToolHandler;
}

/** Optional configuration for {@link createBotSendTool}. */
export interface BotSendToolOptions {
  /** Default sender bot id used when the tool call omits `fromBotId`. */
  readonly defaultFromBotId?: string;
}

/** Minimal ledger dependency required by {@link createAskOwnerTool}. */
export type DecisionGateOpener = Pick<RunLedgerFactsStore, "openDecisionGate">;

/** Service dependencies required to construct all three Train 4.2D bot tools. */
export interface BotToolsDeps {
  /** Shipped C1-backed {@link WaitServiceApi}. */
  readonly waitService: WaitServiceApi;
  /** Shipped C1 {@link RunStore} / {@link RunLedgerFactsStore} slice. */
  readonly ledgerStore: DecisionGateOpener;
  /** Shipped single-hop {@link BotSendServiceShape}. */
  readonly botSendService: BotSendServiceShape;
  /** Optional default sender bot id for `bot_send`. */
  readonly defaultFromBotId?: string;
}

// ─── Tool Definitions ───

/** {@link ToolDefinition} for the durable event-or-deadline `wait` tool. */
export const waitToolDefinition: ToolDefinition = {
  name: WAIT_TOOL_NAME,
  description:
    "Park durably on an event OR deadline using the RunLedger WaitService. Supply a unique dedupKey for at-most-once delivery and either timeoutMs or deadlineAt. Set mode='register' to persist the wait without blocking.",
  parameters: [
    {
      name: "dedupKey",
      type: "string",
      description: "Unique ledger deduplication key guaranteeing at-most-once delivery.",
      required: true,
    },
    {
      name: "eventName",
      type: "string",
      description: "Logical event name to wait for.",
      required: true,
    },
    {
      name: "timeoutMs",
      type: "number",
      description: "Relative timeout in milliseconds from now (supply timeoutMs or deadlineAt).",
      required: false,
    },
    {
      name: "deadlineAt",
      type: "number",
      description: "Absolute epoch-ms deadline timestamp (supply deadlineAt or timeoutMs).",
      required: false,
    },
    {
      name: "waitId",
      type: "string",
      description: "Optional explicit durable wait identifier.",
      required: false,
    },
    {
      name: "entityKey",
      type: "string",
      description: "Optional entity scope key for correlating events.",
      required: false,
    },
    {
      name: "workItemId",
      type: "string",
      description: "Optional WorkItem id linked to this wait.",
      required: false,
    },
    {
      name: "runId",
      type: "string",
      description: "Optional run id linked to this wait.",
      required: false,
    },
    {
      name: "mode",
      type: "string",
      description: "Execution mode: 'await' (default, parks until event/deadline) or 'register' (persist only).",
      required: false,
      enum: [...WAIT_TOOL_MODES],
    },
  ],
  returnType:
    "{ mode: 'await', outcome: 'event' | 'deadline' | 'cancelled', wait: DurableWait, payload?: unknown } | { mode: 'register', created: boolean, wait: DurableWait }",
  category: "system",
  riskLevel: "low",
  timeoutMs: 60_000,
  requiresApproval: false,
  mutatesExternalState: false,
  cardinality: "single",
  source: "builtin",
};

/** {@link ToolDefinition} for the `ask_owner` (`DecisionGate`) tool. */
export const askOwnerToolDefinition: ToolDefinition = {
  name: ASK_OWNER_TOOL_NAME,
  description:
    "Open a durable DecisionGate linked to a WorkItem to ask the owner a single question or request approval. Enforces single-active-question semantics: fails if the WorkItem already has a pending DecisionGate.",
  parameters: [
    {
      name: "workItemId",
      type: "string",
      description: "Existing WorkItem id to attach this DecisionGate to.",
      required: true,
    },
    {
      name: "prompt",
      type: "string",
      description: "Single concise question or approval request shown to the owner.",
      required: true,
    },
    {
      name: "kind",
      type: "string",
      description: "Gate category: 'decision' (default), 'approval', or 'interaction'.",
      required: false,
      enum: [...DECISION_GATE_KINDS],
    },
    {
      name: "gateId",
      type: "string",
      description: "Optional explicit DecisionGate identifier.",
      required: false,
    },
    {
      name: "options",
      type: "array",
      description: "Optional list of candidate choices shown to the owner.",
      required: false,
      items: { type: "string" },
    },
    {
      name: "runId",
      type: "string",
      description: "Optional run id linked to this DecisionGate.",
      required: false,
    },
    {
      name: "approvalGateId",
      type: "string",
      description: "Optional linked Arc 2 approval gate id.",
      required: false,
    },
    {
      name: "interactionId",
      type: "string",
      description: "Optional linked Arc 2 interaction id.",
      required: false,
    },
  ],
  returnType:
    "{ gateId: string, workItemId: string, kind: DecisionGateKind, status: DecisionGateStatus, prompt: string, options?: string[], createdAt: number }",
  category: "system",
  riskLevel: "low",
  timeoutMs: 15_000,
  requiresApproval: false,
  mutatesExternalState: false,
  cardinality: "single",
  source: "builtin",
};

/** {@link ToolDefinition} for the single-hop `bot_send` tool. */
export const botSendToolDefinition: ToolDefinition = {
  name: BOT_SEND_TOOL_NAME,
  description:
    "Send a single-hop cross-bot message ('question', 'handoff', or passive-only 'status'). Status messages are recorded without waking the target. Self-sends and multi-hop chains (> 1 hop) are rejected.",
  parameters: [
    {
      name: "toBotId",
      type: "string",
      description: "Recipient bot identifier.",
      required: true,
    },
    {
      name: "kind",
      type: "string",
      description: "Message kind: 'question' or 'handoff' (may wake target), or 'status' (passive only, never wakes).",
      required: true,
      enum: [...BOT_SEND_KINDS],
    },
    {
      name: "body",
      type: "string",
      description: "Non-empty message body.",
      required: true,
    },
    {
      name: "fromBotId",
      type: "string",
      description: "Sender bot identifier (optional when a default sender bot id is bound).",
      required: false,
    },
    {
      name: "messageId",
      type: "string",
      description: "Optional explicit message identifier.",
      required: false,
    },
    {
      name: "hopCount",
      type: "number",
      description: "Prior hop count (must be 0; single-hop limit rejects next hop > 1).",
      required: false,
    },
    {
      name: "originChain",
      type: "array",
      description: "Prior sender chain (length must be 0; single-hop limit rejects next hop > 1).",
      required: false,
      items: { type: "string" },
    },
    {
      name: "correlationId",
      type: "string",
      description: "Optional correlation id for tracing.",
      required: false,
    },
    {
      name: "metadata",
      type: "object",
      description: "Optional structured metadata record.",
      required: false,
    },
  ],
  returnType:
    "{ messageId: string, delivered: boolean, wokeTarget: boolean, hopCount: number, kind: BotSendKind, passiveOnly: boolean }",
  category: "system",
  riskLevel: "medium",
  timeoutMs: 15_000,
  requiresApproval: false,
  mutatesExternalState: true,
  cardinality: "single",
  source: "builtin",
};

// ─── Internal Decode Helper ───

function decodeToolArgs<A, I>(
  toolName: string,
  schema: Schema.Schema<A, I, never>,
  args: Record<string, unknown>,
): Effect.Effect<A, ToolExecutionError> {
  return Schema.decodeUnknown(schema, { errors: "all" })(args).pipe(
    Effect.mapError(
      (parseErr) =>
        new ToolExecutionError({
          toolName,
          input: args,
          message: `Invalid ${toolName} arguments: ${ParseResult.TreeFormatter.formatErrorSync(parseErr)}`,
          cause: parseErr,
        }),
    ),
  );
}

// ─── Tool Factories ───

/**
 * Create the `wait` agent tool backed strictly by a shipped {@link WaitServiceApi}.
 *
 * @param waitService - Durable event-or-deadline wait service backed by C1 `RunStore`.
 */
export function createWaitTool(waitService: WaitServiceApi): BotToolEntry {
  const handler: BotToolHandler = (args) =>
    Effect.gen(function* () {
      const input = yield* decodeToolArgs(WAIT_TOOL_NAME, WaitToolInputSchema, args);
      if (input.deadlineAt === undefined && input.timeoutMs === undefined) {
        return yield* Effect.fail(
          new ToolExecutionError({
            toolName: WAIT_TOOL_NAME,
            input: args,
            message: "wait requires either deadlineAt or timeoutMs.",
          }),
        );
      }

      const mode = input.mode ?? "await";
      const waitInput = {
        dedupKey: input.dedupKey,
        eventName: input.eventName,
        ...(input.waitId !== undefined ? { waitId: input.waitId } : {}),
        ...(input.entityKey !== undefined ? { entityKey: input.entityKey } : {}),
        ...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      };

      if (mode === "register") {
        const res = yield* waitService.registerWait(waitInput).pipe(
          Effect.mapError(
            (err) =>
              new ToolExecutionError({
                toolName: WAIT_TOOL_NAME,
                input: args,
                message: err.message,
                cause: err,
              }),
          ),
        );
        const output: WaitToolRegisterOutput = {
          mode: "register",
          created: res.created,
          wait: res.wait,
        };
        return output;
      }

      const res = yield* waitService.awaitWait(waitInput).pipe(
        Effect.mapError(
          (err) =>
            new ToolExecutionError({
              toolName: WAIT_TOOL_NAME,
              input: args,
              message: err.message,
              cause: err,
            }),
        ),
      );
      const output: WaitToolAwaitOutput = {
        mode: "await",
        outcome: res.outcome,
        wait: res.wait,
        ...(res.payload !== undefined ? { payload: res.payload } : {}),
      };
      return output;
    });

  return { definition: waitToolDefinition, handler };
}

/**
 * Create the `ask_owner` agent tool backed strictly by {@link RunLedgerFactsStore.openDecisionGate}.
 *
 * @param ledgerStore - C1 `RunStore` slice implementing `openDecisionGate`.
 */
export function createAskOwnerTool(ledgerStore: DecisionGateOpener): BotToolEntry {
  const handler: BotToolHandler = (args) =>
    Effect.gen(function* () {
      const input = yield* decodeToolArgs(
        ASK_OWNER_TOOL_NAME,
        AskOwnerToolInputSchema,
        args,
      );

      const gate = yield* ledgerStore
        .openDecisionGate({
          gateId: input.gateId ?? `gate_${randomUUID()}`,
          workItemId: input.workItemId,
          kind: input.kind ?? "decision",
          prompt: input.prompt,
          ...(input.options !== undefined ? { options: input.options } : {}),
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(input.approvalGateId !== undefined
            ? { approvalGateId: input.approvalGateId }
            : {}),
          ...(input.interactionId !== undefined
            ? { interactionId: input.interactionId }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new ToolExecutionError({
                toolName: ASK_OWNER_TOOL_NAME,
                input: args,
                message: err.message,
                cause: err,
              }),
          ),
        );

      const output: AskOwnerToolOutput = {
        gateId: gate.gateId,
        workItemId: gate.workItemId,
        kind: gate.kind,
        status: gate.status,
        prompt: gate.prompt,
        ...(gate.options !== undefined ? { options: gate.options } : {}),
        createdAt: gate.createdAt,
      };
      return output;
    });

  return { definition: askOwnerToolDefinition, handler };
}

/**
 * Create the `bot_send` agent tool backed strictly by a shipped {@link BotSendServiceShape}.
 *
 * @param botSendService - Single-hop cross-bot messaging service.
 * @param options - Optional default sender bot id used when `fromBotId` is omitted.
 */
export function createBotSendTool(
  botSendService: BotSendServiceShape,
  options?: BotSendToolOptions,
): BotToolEntry {
  const handler: BotToolHandler = (args) =>
    Effect.gen(function* () {
      const input = yield* decodeToolArgs(
        BOT_SEND_TOOL_NAME,
        BotSendToolInputSchema,
        args,
      );

      const fromBotId = input.fromBotId ?? options?.defaultFromBotId?.trim();
      if (fromBotId === undefined || fromBotId.length === 0) {
        return yield* Effect.fail(
          new ToolExecutionError({
            toolName: BOT_SEND_TOOL_NAME,
            input: args,
            message:
              "bot_send requires fromBotId (or a configured defaultFromBotId).",
          }),
        );
      }

      const res = yield* botSendService
        .send({
          fromBotId,
          toBotId: input.toBotId,
          kind: input.kind,
          body: input.body,
          ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
          ...(input.hopCount !== undefined ? { hopCount: input.hopCount } : {}),
          ...(input.originChain !== undefined ? { originChain: input.originChain } : {}),
          ...(input.correlationId !== undefined
            ? { correlationId: input.correlationId }
            : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new ToolExecutionError({
                toolName: BOT_SEND_TOOL_NAME,
                input: args,
                message: err.message,
                cause: err,
              }),
          ),
        );

      const output: BotSendToolOutput = {
        messageId: res.messageId,
        delivered: res.delivered,
        wokeTarget: res.wokeTarget,
        hopCount: res.hopCount,
        kind: res.kind,
        passiveOnly: res.passiveOnly,
      };
      return output;
    });

  return { definition: botSendToolDefinition, handler };
}

/**
 * Create all three Train 4.2D bot primitive tools (`wait`, `ask_owner`, `bot_send`).
 *
 * @param deps - Shipped C1 `RunStore`, `WaitService`, and `BotSendService` dependencies.
 */
export function createBotTools(deps: BotToolsDeps): readonly BotToolEntry[] {
  return [
    createWaitTool(deps.waitService),
    createAskOwnerTool(deps.ledgerStore),
    createBotSendTool(deps.botSendService, {
      ...(deps.defaultFromBotId !== undefined
        ? { defaultFromBotId: deps.defaultFromBotId }
        : {}),
    }),
  ];
}
