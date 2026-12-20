/**
 * Gateway -> StimulusPipeline -> WakeupBoundary -> WorkItem convergence bridge
 * (Train 4.2A).
 *
 * Connects an approved {@link GatewayEvent} through:
 *  1. Runtime-vouched {@link StimulusEnvelope} creation (untrusted payload isolated)
 *  2. Zero-token {@link StimulusPipeline.evaluate} (dedupe, debounce, edgeTrigger,
 *     precheck, quietHours, cancelOn; persists immutable `StimulusEvaluated` facts)
 *  3. Fail-closed {@link WakeupBoundary} validation and translation into a safe
 *     `role: "user"` fenced {@link WakeupLLMMessage}
 *  4. Durable {@link WorkItem} lifecycle (`planned` -> `in_progress` -> `done`,
 *     or `needs_you` on downstream dispatch failure)
 */
import { Data, Effect } from "effect";
import { errorMessage } from "@reactive-agents/core";
import type { GatewayEvent } from "@reactive-agents/gateway";
import {
  createStimulusEnvelope,
  type CreateStimulusEnvelopeOptions,
  type StimulusEnvelope,
} from "../stimulus-envelope.js";
import type {
  RunLedgerFactsStore,
  RunLedgerValidationError,
  StimulusEvaluated,
  StimulusOutcome,
  WorkItem,
  WorkItemAlreadyExistsError,
  WorkItemInvalidTransitionError,
  WorkItemNotFoundError,
  WorkItemVersionConflictError,
} from "../services/run-ledger-facts.js";
import type {
  StimulusPipeline,
  StimulusRuleConfig,
} from "../services/stimulus-pipeline.js";
import {
  translateAgentMessageToLLMMessage,
  type AgentMessageTrust,
  type WakeupBoundaryOptions,
  type WakeupLLMMessage,
} from "../services/wakeup-boundary.js";

/** Structured failure reasons emitted by {@link GatewayStimulusError}. */
export type GatewayStimulusErrorReason =
  | "stimulus-envelope-invalid"
  | "wakeup-boundary-rejected"
  | "work-item-ledger-error"
  | "dispatch-failed";

/** Typed failure raised by {@link makeGatewayStimulusBridge}. */
export class GatewayStimulusError extends Data.TaggedError(
  "GatewayStimulusError",
)<{
  readonly reason: GatewayStimulusErrorReason;
  readonly message: string;
  readonly eventId: string;
  readonly workItemId?: string;
  readonly cause?: unknown;
}> {}

/** Validated payload handed to the downstream dispatch callback after all gates pass. */
export interface GatewayStimulusDispatchInput {
  readonly event: GatewayEvent;
  readonly stimulus: StimulusEnvelope;
  readonly wakeupMessage: WakeupLLMMessage;
  readonly workItem: WorkItem;
}

/** Narrowed ledger errors surfaced while creating or advancing a {@link WorkItem}. */
type WorkItemLedgerError =
  | RunLedgerValidationError
  | WorkItemAlreadyExistsError
  | WorkItemNotFoundError
  | WorkItemVersionConflictError
  | WorkItemInvalidTransitionError;

/** Result returned by {@link GatewayStimulusBridge.processGatewayEvent}. */
export type GatewayStimulusResult<A = void> =
  | {
      readonly status: "dispatched";
      readonly outcome: "fired";
      readonly fired: true;
      readonly evaluation: StimulusEvaluated;
      readonly workItem: WorkItem;
      readonly wakeupMessage: WakeupLLMMessage;
      readonly result: A;
    }
  | {
      readonly status: "suppressed" | "deferred";
      readonly outcome: StimulusOutcome;
      readonly fired: false;
      readonly evaluation: StimulusEvaluated;
      readonly deferred?: boolean;
    };

/** Per-event overrides accepted by {@link GatewayStimulusBridge.processGatewayEvent}. */
export interface ProcessGatewayEventOptions {
  readonly rule?: StimulusRuleConfig;
  readonly ruleId?: string;
  readonly entityKey?: string;
  readonly workItemId?: string;
  readonly title?: string;
  readonly trust?: AgentMessageTrust;
  readonly trusted?: boolean;
  readonly stateHash?: string;
}

/** Dependencies for {@link makeGatewayStimulusBridge}. */
export interface GatewayStimulusBridgeDeps<A = string | undefined, E = never> {
  readonly agentId: string;
  readonly stimulusPipeline: Pick<StimulusPipeline, "evaluate">;
  readonly workItems: Pick<
    RunLedgerFactsStore,
    "createWorkItem" | "transitionWorkItem"
  >;
  readonly dispatch: (
    input: GatewayStimulusDispatchInput,
  ) => Effect.Effect<A, E>;
  readonly resolveRule?: (event: GatewayEvent) => StimulusRuleConfig | undefined;
  readonly envelopeOptions?: CreateStimulusEnvelopeOptions;
  readonly boundaryOptions?: WakeupBoundaryOptions;
  readonly defaultTrust?: AgentMessageTrust;
}

/** Runtime bridge routing {@link GatewayEvent}s through StimulusPipeline, WakeupBoundary, and WorkItem. */
export interface GatewayStimulusBridge<A = string | undefined> {
  readonly processGatewayEvent: (
    event: GatewayEvent,
    instruction: string,
    options?: ProcessGatewayEventOptions,
  ) => Effect.Effect<GatewayStimulusResult<A>, GatewayStimulusError>;
}

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const isInternalSource = (source: GatewayEvent["source"]): boolean =>
  source === "heartbeat" || source === "cron" || source === "state-change";

const defaultEntityKeyOf = (event: GatewayEvent): string => {
  const fromMeta =
    nonEmptyString(event.metadata["entityKey"]) ??
    nonEmptyString(event.metadata["sender"]) ??
    nonEmptyString(event.metadata["scheduleId"]) ??
    nonEmptyString(event.metadata["webhookPath"]);
  return fromMeta ?? event.id;
};

const defaultRuleIdOf = (event: GatewayEvent): string => {
  const fromMeta =
    nonEmptyString(event.metadata["ruleId"]) ??
    nonEmptyString(event.metadata["scheduleId"]);
  return fromMeta ?? `gateway:${event.source}`;
};

const defaultTitleOf = (
  event: GatewayEvent,
  instruction: string,
): string => {
  const snippet = instruction.trim().replace(/\s+/g, " ").slice(0, 72);
  return snippet.length > 0
    ? `[${event.source}] ${snippet}`
    : `[${event.source}] ${event.id}`;
};

/**
 * Wrap a {@link GatewayEvent} into a runtime-vouched {@link StimulusEnvelope}.
 *
 * Untrusted payload fields never merge into `vouched`.
 */
export function gatewayEventToStimulusEnvelope(
  event: GatewayEvent,
  options?: Pick<
    ProcessGatewayEventOptions,
    "ruleId" | "entityKey" | "workItemId" | "trusted" | "stateHash"
  >,
  envelopeOptions?: CreateStimulusEnvelopeOptions,
): Effect.Effect<StimulusEnvelope, GatewayStimulusError> {
  const ruleId = options?.ruleId ?? defaultRuleIdOf(event);
  const entityKey = options?.entityKey ?? defaultEntityKeyOf(event);
  const trusted = options?.trusted ?? isInternalSource(event.source);
  const stateHash =
    options?.stateHash ?? nonEmptyString(event.metadata["stateHash"]);
  const workItemId =
    options?.workItemId ?? nonEmptyString(event.metadata["workItemId"]);
  const runId = nonEmptyString(event.metadata["runId"]);
  const timestamp =
    event.timestamp instanceof Date && Number.isFinite(event.timestamp.getTime())
      ? event.timestamp.getTime()
      : Date.now();

  const vouched: Record<string, unknown> = {
    ruleId,
    source: `gateway:${event.source}`,
    entityKey,
    wakeupId: event.id,
    timestamp,
    trusted,
    ...(workItemId !== undefined ? { workItemId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(stateHash !== undefined ? { stateHash } : {}),
  };

  return createStimulusEnvelope(
    { vouched, payload: event.payload ?? "" },
    envelopeOptions,
  ).pipe(
    Effect.mapError(
      (err) =>
        new GatewayStimulusError({
          reason: "stimulus-envelope-invalid",
          message: `Failed to build StimulusEnvelope for gateway event "${event.id}": ${err.message}`,
          eventId: event.id,
          cause: err,
        }),
    ),
  );
}

/**
 * Build a candidate {@link AgentMessage} envelope from a {@link GatewayEvent}
 * and instruction string for strict validation by the wakeup boundary.
 *
 * If the incoming payload explicitly attempts role spoofing (`role !== undefined`),
 * that property is preserved so `validateAgentMessage` rejects it fail-closed.
 */
export function gatewayEventToAgentMessage(
  event: GatewayEvent,
  instruction: string,
  options?: Pick<ProcessGatewayEventOptions, "trust">,
  defaultTrust?: AgentMessageTrust,
): Record<string, unknown> {
  const explicitCandidate = event.metadata["agentMessage"];
  if (
    typeof explicitCandidate === "object" &&
    explicitCandidate !== null &&
    !Array.isArray(explicitCandidate)
  ) {
    return explicitCandidate as Record<string, unknown>;
  }

  const trust: AgentMessageTrust =
    options?.trust ??
    defaultTrust ??
    (isInternalSource(event.source) ? "peer" : "untrusted");

  const senderId =
    nonEmptyString(event.metadata["sender"]) ??
    nonEmptyString(event.metadata["senderId"]) ??
    event.source;
  const recipientId = nonEmptyString(event.agentId);
  const correlationId =
    nonEmptyString(event.traceId) ??
    nonEmptyString(event.metadata["correlationId"]);
  const rawHop = event.metadata["hopCount"];
  const hopCount = typeof rawHop === "number" ? rawHop : 0;
  const timestamp =
    event.timestamp instanceof Date && Number.isFinite(event.timestamp.getTime())
      ? event.timestamp.getTime()
      : Date.now();

  const candidate: Record<string, unknown> = {
    messageId: event.id,
    senderId,
    ...(recipientId !== undefined ? { recipientId } : {}),
    kind: "external",
    hopCount,
    trust,
    origin: `gateway:${event.source}`,
    payload: instruction,
    ...(correlationId !== undefined ? { correlationId } : {}),
    timestamp,
  };

  if (
    typeof event.payload === "object" &&
    event.payload !== null &&
    !Array.isArray(event.payload) &&
    Object.prototype.hasOwnProperty.call(event.payload, "role") &&
    (event.payload as Record<string, unknown>)["role"] !== undefined
  ) {
    candidate["role"] = (event.payload as Record<string, unknown>)["role"];
  }

  return candidate;
}

const mapLedgerError = (
  eventId: string,
  workItemId: string,
  err: WorkItemLedgerError,
): GatewayStimulusError =>
  new GatewayStimulusError({
    reason: "work-item-ledger-error",
    message: `WorkItem ledger operation failed for "${workItemId}": ${err.message}`,
    eventId,
    workItemId,
    cause: err,
  });

/**
 * Construct a {@link GatewayStimulusBridge} connecting `GatewayEvent` ingress
 * through {@link StimulusPipeline}, {@link translateAgentMessageToLLMMessage},
 * and durable {@link WorkItem} state transitions before dispatching execution.
 */
export function makeGatewayStimulusBridge<A = string | undefined, E = never>(
  deps: GatewayStimulusBridgeDeps<A, E>,
): GatewayStimulusBridge<A> {
  return {
    processGatewayEvent: (
      event: GatewayEvent,
      instruction: string,
      options?: ProcessGatewayEventOptions,
    ): Effect.Effect<GatewayStimulusResult<A>, GatewayStimulusError> =>
      Effect.gen(function* () {
        const envelope = yield* gatewayEventToStimulusEnvelope(
          event,
          options,
          deps.envelopeOptions,
        );
        const rule = options?.rule ?? deps.resolveRule?.(event) ?? {};

        type HandlerOutput = {
          readonly workItem: WorkItem;
          readonly wakeupMessage: WakeupLLMMessage;
          readonly result: A;
        };

        const evalResult = yield* deps.stimulusPipeline
          .evaluate<HandlerOutput, GatewayStimulusError>(
            envelope,
            rule,
            (firedStimulus) =>
              Effect.gen(function* () {
                const candidate = gatewayEventToAgentMessage(
                  event,
                  instruction,
                  options,
                  deps.defaultTrust,
                );
                const wakeupMessage = yield* translateAgentMessageToLLMMessage(
                  candidate,
                  deps.boundaryOptions,
                ).pipe(
                  Effect.mapError(
                    (err) =>
                      new GatewayStimulusError({
                        reason: "wakeup-boundary-rejected",
                        message: `WakeupBoundary rejected gateway event "${event.id}": ${err.message}`,
                        eventId: event.id,
                        cause: err,
                      }),
                  ),
                );

                const workItemId =
                  options?.workItemId ??
                  firedStimulus.vouched.workItemId ??
                  `wi:${event.id}`;
                const title =
                  options?.title ?? defaultTitleOf(event, instruction);

                const planned = yield* deps.workItems
                  .createWorkItem({
                    workItemId,
                    agentId: deps.agentId,
                    title,
                    description: instruction,
                    status: "planned",
                    ...(firedStimulus.vouched.runId !== undefined
                      ? { runId: firedStimulus.vouched.runId }
                      : {}),
                    metadata: {
                      eventId: event.id,
                      source: event.source,
                      wakeupId: firedStimulus.vouched.wakeupId,
                      ruleId: firedStimulus.vouched.ruleId,
                      entityKey: firedStimulus.vouched.entityKey,
                      stateHash: firedStimulus.stateHash,
                    },
                    actor: `gateway:${event.source}`,
                    reason: "stimulus fired and passed wakeup boundary",
                  })
                  .pipe(
                    Effect.mapError((err) =>
                      mapLedgerError(event.id, workItemId, err),
                    ),
                  );

                const inProgress = yield* deps.workItems
                  .transitionWorkItem({
                    workItemId: planned.workItemId,
                    expectedVersion: planned.version,
                    toStatus: "in_progress",
                    actor: `gateway:${event.source}`,
                    reason: "dispatching gateway execution",
                  })
                  .pipe(
                    Effect.mapError((err) =>
                      mapLedgerError(event.id, planned.workItemId, err),
                    ),
                  );

                const dispatchResult = yield* deps
                  .dispatch({
                    event,
                    stimulus: firedStimulus,
                    wakeupMessage,
                    workItem: inProgress,
                  })
                  .pipe(
                    Effect.catchAll((err) =>
                      Effect.gen(function* () {
                        const failureMessage = errorMessage(err);
                        yield* deps.workItems
                          .transitionWorkItem({
                            workItemId: inProgress.workItemId,
                            expectedVersion: inProgress.version,
                            toStatus: "needs_you",
                            actor: `gateway:${event.source}`,
                            reason: `dispatch failed: ${failureMessage}`,
                            metadata: {
                              ...(inProgress.metadata ?? {}),
                              failure: failureMessage,
                            },
                          })
                          .pipe(Effect.ignore);
                        return yield* Effect.fail(
                          new GatewayStimulusError({
                            reason: "dispatch-failed",
                            message: `Gateway dispatch failed for WorkItem "${inProgress.workItemId}": ${failureMessage}`,
                            eventId: event.id,
                            workItemId: inProgress.workItemId,
                            cause: err,
                          }),
                        );
                      }),
                    ),
                  );

                const done = yield* deps.workItems
                  .transitionWorkItem({
                    workItemId: inProgress.workItemId,
                    expectedVersion: inProgress.version,
                    toStatus: "done",
                    actor: `gateway:${event.source}`,
                    reason: "gateway execution completed",
                  })
                  .pipe(
                    Effect.mapError((err) =>
                      mapLedgerError(event.id, inProgress.workItemId, err),
                    ),
                  );

                return {
                  workItem: done,
                  wakeupMessage,
                  result: dispatchResult,
                };
              }),
          )
          .pipe(
            Effect.mapError((err) =>
              err._tag === "GatewayStimulusError"
                ? err
                : new GatewayStimulusError({
                    reason: "work-item-ledger-error",
                    message: `StimulusPipeline ledger write failed for gateway event "${event.id}": ${err.message}`,
                    eventId: event.id,
                    cause: err,
                  }),
            ),
          );

        if (!evalResult.fired || evalResult.handlerResult === undefined) {
          return {
            status:
              evalResult.outcome === "quiet_hours_deferred"
                ? "deferred"
                : "suppressed",
            outcome: evalResult.outcome,
            fired: false,
            evaluation: evalResult.evaluation,
            ...(evalResult.deferred !== undefined
              ? { deferred: evalResult.deferred }
              : {}),
          };
        }

        return {
          status: "dispatched",
          outcome: "fired",
          fired: true,
          evaluation: evalResult.evaluation,
          workItem: evalResult.handlerResult.workItem,
          wakeupMessage: evalResult.handlerResult.wakeupMessage,
          result: evalResult.handlerResult.result,
        };
      }),
  };
}
