/**
 * Fleet delegation and peer messaging `CortexOp`s: `team.delegate`, `peer.send`, `peer.reply`.
 *
 * - `team.delegate` runs a governed delegation plan through the one execution spine,
 *   {@link runGovernedDelegationPlan} (child posture is always a subset of the parent, see `narrowPosture`).
 * - `peer.send` persists an audited row in `cortex_peer_messages`; when a reply is awaited it also
 *   registers the durable wait `peer.reply:<messageId>`. The message reaches the recipient's Home Chat
 *   through the harness `WakeupBoundary`.
 * - `peer.reply` claims the reply slot atomically, resolves the wait and wakes the sender's Home Chat.
 *
 * These ops are registered by `ops/fleet-ops.ts`, which spreads {@link FLEET_PEER_OPS} into `FLEET_OPS`
 * (the `peer` noun is in `CORTEX_OP_NOUNS`).
 */
import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import type { FleetLegExecutor } from "@reactive-agents/runtime";
import {
  claimPeerReply,
  getPeerMessage,
  insertPeerMessage,
  setPeerMessageDelivery,
  type PeerMessageKind,
} from "../db/peer-message-queries.js";
import { getGatewayAgent } from "../db/queries.js";
import {
  CortexOpError,
  UnknownRecordSchema,
  defineCortexOp,
  notifyMutated,
  optBool,
  optNum,
  optStr,
  requireTrimmed,
  type AnyCortexOp,
  type CortexOpDeps,
} from "../ops/types.js";
import { runGovernedDelegationPlan, type PeerLegAssignmentInput } from "./fleet-delegation-runner.js";
import type { DelegationVerb } from "./fleet-team.js";
import { ToolPostureSchema } from "./tool-posture.js";
import {
  deliverPeerReplyEvent,
  getPeerWaitService,
  peerAgentMessage,
  peerReplyWaitKey,
  registerPeerReplyWait,
  wakeBotHomeChat,
} from "./peer-message-wakeup.js";

// Mirrors `fleet-team.ts` `DelegationVerbSchema`. Not imported as a value: `fleet-team.ts` is in an import cycle with
// the op registry (it reaches `ops/` through its own imports), so a top-level use here would read it before it is
// initialised. The `satisfies` keeps this literal in step with `DelegationVerb` at compile time.
const DelegationVerbSchema = Schema.Literal("ask_bot", "delegate_to_bot", "run_team_fanout") satisfies Schema.Schema<DelegationVerb>;

const PeerAssignmentSchema = Schema.Struct({
  peerBotId: Schema.String,
  objective: Schema.optional(Schema.String),
  verb: Schema.optional(DelegationVerbSchema),
  maxCostUsd: Schema.optional(Schema.Number),
  maxTokens: Schema.optional(Schema.Number),
  maxIterations: Schema.optional(Schema.Number),
  toolPosture: Schema.optional(ToolPostureSchema),
});

function toPeerAssignments(
  raw: readonly Schema.Schema.Type<typeof PeerAssignmentSchema>[],
): readonly PeerLegAssignmentInput[] {
  return raw.map((a) => ({
    peerBotId: a.peerBotId,
    ...(a.objective !== undefined ? { objective: a.objective } : {}),
    ...(a.verb !== undefined ? { verb: a.verb } : {}),
    ...(a.maxCostUsd !== undefined ? { maxCostUsd: a.maxCostUsd } : {}),
    ...(a.maxTokens !== undefined ? { maxTokens: a.maxTokens } : {}),
    ...(a.maxIterations !== undefined ? { maxIterations: a.maxIterations } : {}),
    ...(a.toolPosture !== undefined ? { toolPosture: a.toolPosture } : {}),
  }));
}

const DelegateInput = Schema.Struct({
  botId: Schema.String.annotations({ description: "Orchestrator Bot ID that delegates the plan." }),
  task: Schema.String.annotations({ description: "Objective handed to every selected peer Bot." }),
  pattern: Schema.optional(
    Schema.Literal("parallel", "sequential", "router", "fanout-synthesis", "maker-checker").annotations({
      description: "Teamwork pattern; defaults to the pattern stored in the orchestrator team config.",
    }),
  ),
  parentRunId: optStr("Optional parent run ID the delegation legs attach to."),
  maxParallelLegs: optNum("Optional maximum concurrent legs between 1 and 8."),
  peerAssignments: Schema.optional(
    Schema.Array(PeerAssignmentSchema).annotations({
      description: "Optional per-peer overrides; a requested toolPosture is narrowed to never exceed the parent.",
    }),
  ),
});

const SendInput = Schema.Struct({
  fromBotId: Schema.String.annotations({ description: "Sender Bot ID." }),
  toBotId: Schema.String.annotations({ description: "Recipient peer Bot ID." }),
  kind: Schema.Literal("question", "handoff", "status").annotations({
    description: "Message kind: question, handoff, or status.",
  }),
  message: Schema.String.annotations({ description: "Message text for the recipient." }),
  awaitReply: optBool("Wait for a peer.reply (default true for a question, false otherwise)."),
  timeoutMs: optNum("Optional reply wait timeout in milliseconds (default one hour)."),
});

const ReplyInput = Schema.Struct({
  messageId: Schema.String.annotations({ description: "ID returned by peer.send for the message being answered." }),
  fromBotId: Schema.String.annotations({ description: "Replying Bot ID; must be the original recipient." }),
  message: Schema.String.annotations({ description: "Reply text delivered to the sender." }),
});

/** Build the fleet ops; `executeLeg` swaps the live peer executor (used by tests and custom runners). */
export function makeFleetPeerOps(options?: { readonly executeLeg?: FleetLegExecutor }): readonly AnyCortexOp[] {
  return [
    defineCortexOp({
      id: "team.delegate",
      summary: "Run a governed delegation plan from an orchestrator Bot to its peer Bots with budgets and posture never above the parent.",
      effect: "write",
      input: DelegateInput,
      output: UnknownRecordSchema,
      run: (deps, input) =>
        Effect.gen(function* () {
          const botId = yield* requireTrimmed(input.botId, "botId");
          const task = yield* requireTrimmed(input.task, "task");
          const res = yield* Effect.tryPromise({
            try: () =>
              runGovernedDelegationPlan(deps.db, botId, {
                task,
                ...(input.pattern !== undefined ? { pattern: input.pattern } : {}),
                ...(input.parentRunId?.trim() ? { parentRunId: input.parentRunId.trim() } : {}),
                ...(input.maxParallelLegs !== undefined ? { maxParallelLegs: input.maxParallelLegs } : {}),
                ...(input.peerAssignments !== undefined
                  ? { peerAssignments: toPeerAssignments(input.peerAssignments) }
                  : {}),
                ...(options?.executeLeg ? { executeLeg: options.executeLeg } : {}),
              }),
            catch: (cause) => new CortexOpError({ message: String(cause), code: "delegation-failed" }),
          });
          if (!res.ok) {
            return yield* Effect.fail(new CortexOpError({ message: res.error, code: res.code }));
          }
          notifyMutated(deps, "autonomics", "delegate", botId);
          return { ...res };
        }),
    }),

    defineCortexOp({
      id: "peer.send",
      summary: "Send an audited question, handoff or status message to a peer Bot and optionally wait for its reply.",
      effect: "write",
      input: SendInput,
      output: UnknownRecordSchema,
      run: (deps, input) => sendPeerMessage(deps, input),
    }),

    defineCortexOp({
      id: "peer.reply",
      summary: "Answer a peer message once, resolving the sender's durable wait and waking the sender Home Chat.",
      effect: "write",
      input: ReplyInput,
      output: UnknownRecordSchema,
      run: (deps, input) => replyToPeerMessage(deps, input),
    }),
  ];
}

/** `team.delegate`, `peer.send` and `peer.reply` with the live peer executor. */
export const FLEET_PEER_OPS: readonly AnyCortexOp[] = makeFleetPeerOps();

function botName(deps: CortexOpDeps, botId: string): string {
  const row = getGatewayAgent(deps.db, botId);
  return row?.name?.trim() ? row.name.trim() : botId;
}

function sendPeerMessage(
  deps: CortexOpDeps,
  input: Schema.Schema.Type<typeof SendInput>,
): Effect.Effect<Record<string, unknown>, CortexOpError> {
  return Effect.gen(function* () {
    const from = yield* requireTrimmed(input.fromBotId, "fromBotId");
    const to = yield* requireTrimmed(input.toBotId, "toBotId");
    const body = yield* requireTrimmed(input.message, "message");
    const kind: PeerMessageKind = input.kind;
    if (from === to) {
      return yield* Effect.fail(
        new CortexOpError({ message: `Bot "${from}" cannot send a peer message to itself.`, code: "invalid-params" }),
      );
    }
    if (!getGatewayAgent(deps.db, from)) {
      return yield* Effect.fail(new CortexOpError({ message: `Unknown sender bot "${from}".`, code: "unknown-peer" }));
    }
    if (!getGatewayAgent(deps.db, to)) {
      return yield* Effect.fail(new CortexOpError({ message: `Unknown peer bot "${to}".`, code: "unknown-peer" }));
    }
    const awaitsReply = input.awaitReply ?? kind === "question";
    const waitService = awaitsReply ? getPeerWaitService() : null;
    if (awaitsReply && waitService === null) {
      return yield* Effect.fail(
        new CortexOpError({
          message: "A reply was requested but no durable WaitService is installed, so the reply could never wake the sender.",
          code: "wait-service-unavailable",
        }),
      );
    }

    const messageId = `peer_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    // Register the wait before anything can reach the recipient, so a fast reply cannot beat it.
    if (waitService !== null) {
      yield* Effect.tryPromise({
        try: () => registerPeerReplyWait({ waitService, messageId, senderBotId: from, timeoutMs: input.timeoutMs }),
        catch: (cause) => new CortexOpError({ message: String(cause), code: "wait-register-failed" }),
      });
    }
    yield* Effect.try({
      try: () =>
        insertPeerMessage(deps.db, {
          messageId,
          kind,
          senderBotId: from,
          recipientBotId: to,
          body,
          awaitsReply,
          waitDedupKey: awaitsReply ? peerReplyWaitKey(messageId) : null,
          createdAt: Date.now(),
        }),
      catch: (cause) => new CortexOpError({ message: String(cause), code: "peer-message-persist-failed" }),
    });

    const delivery = yield* Effect.promise(() =>
      wakeBotHomeChat(
        deps.db,
        to,
        peerAgentMessage({
          messageId,
          correlationId: messageId,
          senderBotId: from,
          recipientBotId: to,
          kind,
          header: `[Peer ${kind} from ${botName(deps, from)} (${from}) · reply with peer.reply messageId=${messageId}]`,
          body,
        }),
      ),
    );
    setPeerMessageDelivery(deps.db, messageId, delivery);
    notifyMutated(deps, "autonomics", "peer-send", messageId);
    return {
      messageId,
      kind,
      fromBotId: from,
      toBotId: to,
      awaitsReply,
      ...(awaitsReply ? { waitId: peerReplyWaitKey(messageId) } : {}),
      delivery,
    };
  });
}

function replyToPeerMessage(
  deps: CortexOpDeps,
  input: Schema.Schema.Type<typeof ReplyInput>,
): Effect.Effect<Record<string, unknown>, CortexOpError> {
  return Effect.gen(function* () {
    const messageId = yield* requireTrimmed(input.messageId, "messageId");
    const from = yield* requireTrimmed(input.fromBotId, "fromBotId");
    const body = yield* requireTrimmed(input.message, "message");
    const msg = getPeerMessage(deps.db, messageId);
    if (msg === null) {
      return yield* Effect.fail(
        new CortexOpError({ message: `Unknown peer message "${messageId}".`, code: "unknown-message" }),
      );
    }
    if (msg.recipientBotId !== from) {
      return yield* Effect.fail(
        new CortexOpError({
          message: `Bot "${from}" is not the recipient of peer message "${messageId}".`,
          code: "not-recipient",
        }),
      );
    }
    if (!msg.awaitsReply) {
      return yield* Effect.fail(
        new CortexOpError({
          message: `Peer message "${messageId}" did not ask for a reply.`,
          code: "reply-not-expected",
        }),
      );
    }
    // The row decides double replies; the wait only wakes. A late reply after the wait expired is still recorded.
    const claimed = yield* Effect.try({
      try: () => claimPeerReply(deps.db, messageId, { body, repliedBy: from, repliedAt: Date.now() }),
      catch: (cause) => new CortexOpError({ message: String(cause), code: "peer-reply-persist-failed" }),
    });
    if (!claimed) {
      return yield* Effect.fail(
        new CortexOpError({
          message: `Peer message "${messageId}" was already answered.`,
          code: "already-replied",
        }),
      );
    }

    const wakeupId = `${messageId}_reply`;
    const waitService = getPeerWaitService();
    const waitResolved =
      waitService === null
        ? false
        : yield* Effect.promise(() =>
            deliverPeerReplyEvent({ waitService, messageId, wakeupId, repliedBy: from, body }),
          );
    const delivery = yield* Effect.promise(() =>
      wakeBotHomeChat(
        deps.db,
        msg.senderBotId,
        peerAgentMessage({
          messageId: wakeupId,
          correlationId: messageId,
          senderBotId: from,
          recipientBotId: msg.senderBotId,
          kind: "handoff",
          header: `[Peer reply from ${botName(deps, from)} (${from}) · re ${msg.kind} ${messageId}]`,
          body,
        }),
      ),
    );
    notifyMutated(deps, "autonomics", "peer-reply", messageId);
    return { messageId, repliedBy: from, senderBotId: msg.senderBotId, waitResolved, delivery };
  });
}
