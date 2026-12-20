

import type { SteeringRejection } from "../../streaming.js";

/** Gateway, reactive-intelligence, compression, channel and custom events. */
export type PlatformAgentEvent =
  // ─── Gateway events (from @reactive-agents/gateway) ───
  | {
      /**
       * Gateway started and is listening for events.
       * Fired when GatewayService.start() completes initialization.
       */
      readonly _tag: "GatewayStarted";
      /** Agent identifier */
      readonly agentId: string;
      /** Event source names that are active (e.g., ["heartbeat", "cron", "webhook"]) */
      readonly sources: readonly string[];
      /** Policy names applied to this gateway (e.g., ["daily-token-budget", "rate-limit"]) */
      readonly policies: readonly string[];
      /** Unix timestamp in milliseconds when gateway started */
      readonly timestamp: number;
    }
  | {
      /**
       * An external event was received by the gateway.
       * Fired when any event source delivers an event to the input router.
       */
      readonly _tag: "GatewayEventReceived";
      /** Agent identifier */
      readonly agentId: string;
      /** Event source that produced this event (e.g., "heartbeat", "webhook", "cron") */
      readonly source: string;
      /** Unique event identifier for correlation */
      readonly eventId: string;
      /** Unix timestamp in milliseconds when event was received */
      readonly timestamp: number;
    }
  | {
      /**
       * A proactive action was initiated by the gateway.
       * Fired when the gateway dispatches a task to the agent based on a received event.
       */
      readonly _tag: "ProactiveActionInitiated";
      /** Agent identifier */
      readonly agentId: string;
      /** Event source that triggered this action */
      readonly source: string;
      /** Description of the task the agent will execute */
      readonly taskDescription: string;
      /** Unix timestamp in milliseconds when action was initiated */
      readonly timestamp: number;
    }
  | {
      /**
       * A proactive action completed.
       * Fired after the agent finishes executing a gateway-initiated task.
       */
      readonly _tag: "ProactiveActionCompleted";
      /** Agent identifier */
      readonly agentId: string;
      /** Event source that triggered the original action */
      readonly source: string;
      /** True if the action executed successfully */
      readonly success: boolean;
      /** Total tokens consumed by this action */
      readonly tokensUsed: number;
      /** Total duration in milliseconds */
      readonly durationMs: number;
      /** Unix timestamp in milliseconds when action completed */
      readonly timestamp: number;
    }
  | {
      /**
       * A proactive action was suppressed by policy.
       * Fired when the policy engine blocks an event from triggering an action.
       */
      readonly _tag: "ProactiveActionSuppressed";
      /** Agent identifier */
      readonly agentId: string;
      /** Event source that produced the suppressed event */
      readonly source: string;
      /** Human-readable reason for suppression */
      readonly reason: string;
      /** Policy name that triggered the suppression */
      readonly policy: string;
      /** Event identifier that was suppressed */
      readonly eventId: string;
      /** Unix timestamp in milliseconds when suppression occurred */
      readonly timestamp: number;
    }
  | {
      /**
       * A heartbeat tick was skipped.
       * Fired when the heartbeat scheduler decides to skip based on policy (adaptive/conservative).
       */
      readonly _tag: "HeartbeatSkipped";
      /** Agent identifier */
      readonly agentId: string;
      /** Reason for skipping (e.g., "no_changes", "rate_limited", "conservative_policy") */
      readonly reason: string;
      /** Number of consecutive skips including this one */
      readonly consecutiveSkips: number;
      /** Unix timestamp in milliseconds when skip occurred */
      readonly timestamp: number;
    }
  | {
      /**
       * A budget (token or action) was exhausted.
       * Fired when policy enforcement detects that a budget limit has been reached.
       */
      readonly _tag: "BudgetExhausted";
      /** Agent identifier */
      readonly agentId: string;
      /** Type of budget exhausted (e.g., "daily-tokens", "hourly-actions") */
      readonly budgetType: string;
      /** Budget limit that was reached */
      readonly limit: number;
      /** Amount used when limit was reached */
      readonly used: number;
      /** Unix timestamp in milliseconds when budget was exhausted */
      readonly timestamp: number;
    }
  // ─── Reactive Intelligence ───
  | {
      readonly _tag: "EntropyScored";
      readonly taskId: string;
      readonly iteration: number;
      readonly composite: number;
      readonly sources: {
        readonly token: number | null;
        readonly structural: number;
        readonly semantic: number | null;
        readonly behavioral: number;
        readonly contextPressure: number;
      };
      readonly trajectory: {
        readonly derivative: number;
        readonly shape: "converging" | "flat" | "diverging" | "v-recovery" | "oscillating";
        readonly momentum: number;
      };
      readonly confidence: "high" | "medium" | "low";
      readonly modelTier: "frontier" | "local" | "unknown";
      readonly iterationWeight: number;
      /** Model identifier that produced this entropy score, when known */
      readonly modelId?: string;
    }
  | {
      readonly _tag: "ContextWindowWarning";
      readonly taskId: string;
      readonly modelId: string;
      readonly utilizationPct: number;
      readonly compressionHeadroom: number;
      readonly atRiskSections: readonly string[];
    }
  | {
      readonly _tag: "CalibrationDrift";
      readonly taskId: string;
      readonly modelId: string;
      readonly expectedMean: number;
      readonly observedMean: number;
      readonly deviationSigma: number;
    }
  | {
      readonly _tag: "ReactiveDecision";
      readonly taskId: string;
      readonly iteration: number;
      readonly decision: "early-stop" | "branch" | "compress" | "switch-strategy" | "attribute";
      readonly reason: string;
      readonly entropyBefore: number;
      readonly entropyAfter?: number;
      /** Controller-supplied confidence (0-1), e.g. switch-strategy's loop-score
       *  headroom. Preferred by trace/normalize.ts over the entropyBefore/After
       *  delta formula, which switch-strategy decisions never carry. */
      readonly confidence?: number;
    }
  // ─── Channel / messaging events ───
  | {
      /**
       * An incoming message was received from a messaging channel.
       * Fired by ToolService when an MCP server sends a notifications/message notification.
       * For Bot API / webhook transports, prefer emitting the normalized shape used by `@reactive-agents/channels`
       * (`InboundMessage` + `telegram-bot`-style platform ids) once wired.
       */
      readonly _tag: "ChannelMessageReceived";
      /** Sender identifier (phone number, user ID, etc.) */
      readonly sender: string;
      /** Messaging platform name (e.g., "signal", "telegram") */
      readonly platform: string;
      /** Message text content */
      readonly message: string;
      /** Unix timestamp in milliseconds */
      readonly timestamp: number;
      /** MCP server name that received the message */
      readonly mcpServer: string;
      /** Optional group identifier */
      readonly groupId?: string;
      /**
       * Id of the `ChannelAdapter` that received the message. Absent for MCP-notification
       * sourced messages, which have no adapter.
       */
      readonly adapterId?: string;
      /**
       * Where the message arrived, in adapter-neutral terms. Absent for MCP-notification
       * sourced messages.
       */
      readonly conversation?: {
        /** Platform channel / chat id the message arrived in. */
        readonly channelId: string;
        /** Thread id within the channel. Absent when the platform has no thread or the message is not in one. */
        readonly threadId?: string;
        /** True when the conversation has more than two participants (group chat, public channel). */
        readonly isGroup: boolean;
      };
    }
  | {
      /**
       * An outbound delivery through a channel adapter failed. Typed counterpart of the
       * delivery receipt: carries a classification only. It never carries credentials,
       * request bodies, or the underlying cause object; look at adapter logs for those.
       */
      readonly _tag: "ChannelDeliveryFailed";
      /** Task the delivery belonged to. Absent when the send was not made inside a task (e.g. a workflow Deliver node outside a run). */
      readonly taskId?: string;
      /** Id of the adapter whose send failed. */
      readonly adapterId: string;
      /** Failure class: auth, rate_limited, not_found, forbidden, too_large, unsupported, network, or unknown. */
      readonly kind:
        | "auth"
        | "rate_limited"
        | "not_found"
        | "forbidden"
        | "too_large"
        | "unsupported"
        | "network"
        | "conflict"
        | "unknown";
      /** True when retrying the same send may succeed (e.g. rate_limited, network). */
      readonly retryable: boolean;
      /** Milliseconds to wait before retrying, when the platform said so. Absent otherwise. */
      readonly retryAfterMs?: number;
      /** Conversation the send targeted. Absent when it was not known. */
      readonly conversationId?: string;
    }
  // ─── Channel router events (never carry message text or secrets) ───
  | {
      /** The channel router matched an inbound message to an enabled route and its access check allowed it. */
      readonly _tag: "ChannelRouteMatched";
      /** Id of the matched route. */
      readonly routeId: string;
      /** Id of the channel (adapter) the message arrived on. */
      readonly channelId: string;
      /** Role the sender resolved to on this route (e.g. "owner", "member"). */
      readonly role: string;
      /** True when produced by a router simulation (dry run); nothing was sent to the platform. */
      readonly simulated?: boolean;
    }
  | {
      /** A route matched but its access policy denied the sender. */
      readonly _tag: "ChannelRouteDenied";
      /** Id of the route that denied the sender. */
      readonly routeId: string;
      /** Id of the channel (adapter) the message arrived on. */
      readonly channelId: string;
      /** True when produced by a router simulation (dry run). */
      readonly simulated?: boolean;
    }
  | {
      /** No enabled route matched an inbound message. */
      readonly _tag: "ChannelUnrouted";
      /** Id of the channel (adapter) the message arrived on. */
      readonly channelId: string;
      /** True when produced by a router simulation (dry run). */
      readonly simulated?: boolean;
    }
  | {
      /**
       * A channel message was offered to a live run as a steering message.
       * Carries sender identifiers only, never the steering text.
       */
      readonly _tag: "ChannelSteerQueued";
      /** Id of the route the message arrived on. */
      readonly routeId: string;
      /** Role the sender resolved to on this route (e.g. "owner", "member"). */
      readonly role: string;
      /** The run the message targeted. Absent when no live run was found. */
      readonly runId?: string;
      /** Platform the sender is on (e.g. "telegram"). */
      readonly senderPlatform: string;
      /** Sender's platform-native id. An identifier, not message text. */
      readonly senderId: string;
      /** True when the run's steering queue accepted the message. */
      readonly accepted: boolean;
      /** Why the message was not accepted (the steering receipt's rejection). Absent when `accepted` is true. */
      readonly reason?: SteeringRejection;
      /** Unix timestamp in milliseconds. */
      readonly timestamp: number;
    }
  | {
      /** An agent turn started for a routed message. */
      readonly _tag: "ChannelTurnStarted";
      /** Id of the route the turn runs under. */
      readonly routeId: string;
      /** Role the sender resolved to on this route. */
      readonly role: string;
      /** True when produced by a router simulation (dry run). */
      readonly simulated?: boolean;
    }
  | {
      /** A routed agent turn finished, successfully or not. */
      readonly _tag: "ChannelTurnCompleted";
      /** Id of the route the turn ran under. */
      readonly routeId: string;
      /** Role the sender resolved to on this route. */
      readonly role: string;
      /** True when the turn produced a reply; false when it failed or timed out. */
      readonly ok: boolean;
      /** Failure reason (e.g. "turn_timeout"). Absent when `ok` is true. */
      readonly reason?: string;
      /** Id of the agent that ran the turn. Absent when the router did not know it. */
      readonly agentId?: string;
      /** Id of the run the turn produced. Absent when the turn failed or the agent reported none. */
      readonly runId?: string;
      /** Total tokens the turn used. Absent when the agent reported none. */
      readonly tokens?: number;
      /** Cost of the turn in USD. Absent when the agent reported none. */
      readonly costUsd?: number;
      /** True when produced by a router simulation (dry run). */
      readonly simulated?: boolean;
    }
  | {
      /** The router sent a route's acknowledgement message while a slow turn was still running. */
      readonly _tag: "ChannelTurnAcknowledged";
      /** Id of the route whose turn was acknowledged. */
      readonly routeId: string;
      /** Role the sender resolved to on this route. */
      readonly role: string;
      /**
       * Where the ack text came from: fixed config (`"canned"`) or the agent's pre-tool
       * narration (`"narration"`). Absent on older emitters (canned).
       *
       * `"model"` is deprecated: no producer emits it since the model-written ack was
       * retired (75a165cc9). It stays in the union only so v0.19.1 consumers compile, and
       * will be removed in the next breaking release.
       */
      readonly source?: "canned" | "narration" | "model";
      /**
       * Why canned text was sent although the route asked for a model-written ack.
       * @deprecated No producer since the model-written ack was retired (75a165cc9); always
       * absent. Removal planned for the next breaking release.
       */
      readonly ackFallbackReason?: "timeout" | "empty" | "thinking_only" | "error";
      /**
       * Milliseconds from the model-ack call start to the port result or timeout.
       * @deprecated No producer since the model-written ack was retired (75a165cc9); always
       * absent. Removal planned for the next breaking release.
       */
      readonly ackLatencyMs?: number;
      /**
       * The acknowledgement text actually sent to the channel (agent- or config-authored
       * outbound text, never the sender's inbound message). After a fallback this is the
       * canned text, not the failed model output. Absent on older emitters and when the
       * emitter withholds it.
       */
      readonly text?: string;
      /** True when produced by a router simulation (dry run). */
      readonly simulated?: boolean;
    }
  | {
      /** A route owner sent a reset command (for example `/new`) and the conversation's session was restarted. Carries no text. */
      readonly _tag: "ChannelConversationReset";
      /** Id of the route whose conversation was reset. */
      readonly routeId: string;
      /** Role of the sender (always the owner role today). */
      readonly role: string;
      /** False when the resolver's reset failed; the session was kept. */
      readonly ok: boolean;
      /** Failure classification when `ok` is false. */
      readonly reason?: string;
      /** True when produced by a router simulation (dry run); nothing was reset. */
      readonly simulated?: boolean;
    }
  | {
      /** An orphaned `running` inbox row went back to `received` for another attempt. Carries no message text. */
      readonly _tag: "ChannelInboxRetried";
      /** Id of the adapter the row arrived on. */
      readonly adapterId: string;
      /** Attempts the row has used so far. */
      readonly attempts: number;
    }
  | {
      /** An inbox row ran out of attempts and is now `failed`. Carries no message text. */
      readonly _tag: "ChannelInboxFailed";
      /** Id of the adapter the row arrived on. */
      readonly adapterId: string;
      /** Attempts the row used before failing. */
      readonly attempts: number;
      /** Why the row failed (classification, not message text). */
      readonly reason: string;
    }
  | {
      /** Several inbound envelopes became one turn input (`batchWindowMs`). Carries no message text. */
      readonly _tag: "ChannelInboxBatched";
      /** Id of the route the batch ran under. */
      readonly routeId: string;
      /** Number of envelopes in the batch. */
      readonly size: number;
      /** Source ids of the batched envelopes, in arrival order. */
      readonly sourceIds: ReadonlyArray<string>;
    }
  | {
      /** An inbound envelope was folded into a running turn (`midRun: "fold"`). Carries no message text. */
      readonly _tag: "ChannelInboxFolded";
      /** Id of the route whose running turn absorbed the envelope. */
      readonly routeId: string;
      /** Source id of the folded envelope. */
      readonly sourceId: string;
    }
  | {
      /** A running turn was cancelled for a newer envelope (`midRun: "interrupt"`). Carries no message text. */
      readonly _tag: "ChannelInboxInterrupted";
      /** Id of the route whose running turn was cancelled. */
      readonly routeId: string;
      /** Source id of the envelope that interrupted the turn. */
      readonly sourceId: string;
    }
  | {
      /** An outbound channel send failed for good (non-retryable error or attempts exhausted). Carries no message text. */
      readonly _tag: "ChannelSendFailed";
      /** Id of the adapter the send went through. */
      readonly adapterId: string;
      /** Conversation (channel id) the message was addressed to. */
      readonly conversationId: string;
      /** Delivery attempts made before giving up. */
      readonly attempts: number;
      /** Channel error classification of the final failure (e.g. a rate-limit or auth kind). */
      readonly kind: string;
      /** Whether the final error was classed retryable. */
      readonly retryable: boolean;
      /** True when the failure came from running out of retries rather than a non-retryable error. */
      readonly exhausted: boolean;
    }
  | {
      /** A follow-up timer was scheduled for a route. */
      readonly _tag: "ChannelFollowUpScheduled";
      /** Id of the route the timer re-enters when it fires. */
      readonly routeId: string;
      /** Id of the timer. */
      readonly timerId: string;
      /** Epoch milliseconds the timer is due. Absent when the producer does not know it. */
      readonly dueAt?: number;
    }
  | {
      /** A follow-up timer fired and re-entered its route. */
      readonly _tag: "ChannelFollowUpFired";
      /** Id of the route the timer belongs to. */
      readonly routeId: string;
      /** Id of the timer. */
      readonly timerId: string;
      /** Epoch milliseconds the timer was due. Absent when not recorded (the channels producer omits it today). */
      readonly dueAt?: number;
    }
  | {
      /** A pending follow-up timer was cancelled before firing. */
      readonly _tag: "ChannelFollowUpCancelled";
      /** Id of the route the timer belongs to. */
      readonly routeId: string;
      /** Id of the timer. */
      readonly timerId: string;
      /** Epoch milliseconds the timer was due. Absent when not recorded (the channels producer omits it today). */
      readonly dueAt?: number;
    }
  | {
      /** A routed message was dropped before an agent turn ran. */
      readonly _tag: "ChannelTurnDropped";
      /** Id of the route that dropped the message. */
      readonly routeId: string;
      /**
       * Why: backpressure (conversation queue full), rate (turn rate limit), budget (route budget spent),
       * group (group messages not allowed), echo (the bot's own message), disabled-channel (channel is off).
       */
      readonly reason: "backpressure" | "rate" | "budget" | "group" | "echo" | "disabled-channel";
      /** True when produced by a router simulation (dry run). */
      readonly simulated?: boolean;
    }
  | {
      /** Ownership of a channel's platform account changed, e.g. another consumer took it over. */
      readonly _tag: "ChannelOwnershipChanged";
      /** Id of the channel (adapter) whose ownership changed. */
      readonly channelId: string;
      /** New state: "conflict" means another consumer owns the account and the channel was stopped. */
      readonly state: "conflict";
    }
  | {
      /** Outbound message was sent on a channel (bots, webhooks, MCP-backed transports). */
      readonly _tag: "ChannelMessageSent";
      readonly taskId: string;
      readonly platform: string;
      readonly messageId: string;
      readonly channelId: string;
      readonly timestamp: number;
    }
  | {
      readonly _tag: "TriggerFired";
      readonly taskId: string;
      readonly triggerId: string;
      readonly triggerName: string;
      readonly platform: string;
      readonly sessionId: string;
      readonly timestamp: number;
    }
  // ─── Persistent bot fact events ───
  | {
      /** A persistent bot home manifest or state operation occurred. */
      readonly _tag: "BotHomeFact";
      /** Run identifier associated with this fact, when emitted inside a run. */
      readonly runId?: string;
      /** Agent identifier that owns the bot home. */
      readonly agentId: string;
      /** Bot home operation that occurred. */
      readonly action: "compiled" | "resolved" | "loaded" | "written" | "rejected";
      /** Schema version of the bot home artifact, when applicable. */
      readonly schemaVersion?: number;
      /** Reason for rejection or additional context, when present. */
      readonly reason?: string;
      /** Unix timestamp in milliseconds when the fact was recorded. */
      readonly timestamp: number;
      /** Additional structured metadata for diagnostics and tracing. */
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      /** A persistent work item lifecycle event occurred. */
      readonly _tag: "WorkItemFact";
      /** Run identifier associated with this fact, when emitted inside a run. */
      readonly runId?: string;
      /** Agent identifier that owns the work item. */
      readonly agentId: string;
      /** Unique identifier of the work item. */
      readonly workItemId: string;
      /** Work item lifecycle action that occurred. */
      readonly action: "created" | "transitioned" | "completed" | "cancelled";
      /** Previous status before the transition, or null/absent on creation. */
      readonly fromStatus?: string | null;
      /** Resulting status after the action. */
      readonly toStatus: string;
      /** Monotonic version or revision of the work item, when tracked. */
      readonly version?: number;
      /** Reason for the transition, completion, or cancellation, when present. */
      readonly reason?: string;
      /** Identifier of the actor that performed the action, when known. */
      readonly actor?: string;
      /** Unix timestamp in milliseconds when the fact was recorded. */
      readonly timestamp: number;
      /** Additional structured metadata for diagnostics and tracing. */
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      /** A wakeup boundary admission or completion event occurred. */
      readonly _tag: "WakeupBoundaryFact";
      /** Run identifier associated with this wakeup, when emitted inside a run. */
      readonly runId?: string;
      /** Agent identifier targeted by the wakeup, when known. */
      readonly agentId?: string;
      /** Identifier of the wakeup message, when present. */
      readonly messageId?: string;
      /** Identifier of the sender that triggered the wakeup, when known. */
      readonly senderId?: string;
      /** Classification or kind of wakeup message, when present. */
      readonly kind?: string;
      /** Outcome of processing the wakeup at the boundary. */
      readonly outcome: "started" | "completed" | "deduped" | "budgeted" | "rejected";
      /** Hop count of the wakeup chain, when tracked. */
      readonly hopCount?: number;
      /** Trust level assigned to the wakeup source, when evaluated. */
      readonly trust?: string;
      /** Origin system or transport of the wakeup, when known. */
      readonly origin?: string;
      /** Reason for deduplication, budgeting, or rejection, when present. */
      readonly reason?: string;
      /** Field name associated with a validation rejection, when applicable. */
      readonly field?: string;
      /** Unix timestamp in milliseconds when the fact was recorded. */
      readonly timestamp: number;
      /** Additional structured metadata for diagnostics and tracing. */
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      /** A persistent decision gate lifecycle event occurred. */
      readonly _tag: "DecisionGateFact";
      /** Run identifier associated with this gate event, when emitted inside a run. */
      readonly runId?: string;
      /** Agent identifier associated with this gate event, when known. */
      readonly agentId?: string;
      /** Unique identifier of the decision gate. */
      readonly gateId: string;
      /** Identifier of the work item blocked or governed by this gate. */
      readonly workItemId: string;
      /** Kind of decision gate. */
      readonly kind: "approval" | "interaction" | "decision";
      /** Lifecycle action performed on the decision gate. */
      readonly action: "opened" | "answered" | "cancelled" | "expired";
      /** Decision recorded when the gate is answered, when applicable. */
      readonly decision?: "approved" | "denied";
      /** Identifier of the actor that decided or closed the gate, when known. */
      readonly decidedBy?: string;
      /** Reason accompanying the decision, cancellation, or expiration, when present. */
      readonly reason?: string;
      /** Unix timestamp in milliseconds when the fact was recorded. */
      readonly timestamp: number;
      /** Additional structured metadata for diagnostics and tracing. */
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      /** A persistent wait service registration or wakeup event occurred. */
      readonly _tag: "WaitServiceFact";
      /** Run identifier associated with this wait event, when emitted inside a run. */
      readonly runId?: string;
      /** Agent identifier associated with this wait event, when known. */
      readonly agentId?: string;
      /** Unique identifier of the wait record. */
      readonly waitId: string;
      /** Deduplication key for coalescing duplicate waits, when set. */
      readonly dedupKey?: string;
      /** Event name being awaited, when waiting on an event. */
      readonly eventName?: string;
      /** Identifier of the work item associated with this wait, when linked. */
      readonly workItemId?: string;
      /** Lifecycle action performed on the wait record. */
      readonly action: "registered" | "woken" | "deduped" | "expired" | "cancelled";
      /** Unix timestamp in milliseconds when the wait expires, when bounded. */
      readonly deadlineAt?: number;
      /** Identifier of the wakeup triggered by this wait, when woken. */
      readonly wakeupId?: string;
      /** Reason for deduplication, expiration, or cancellation, when present. */
      readonly reason?: string;
      /** Unix timestamp in milliseconds when the fact was recorded. */
      readonly timestamp: number;
      /** Additional structured metadata for diagnostics and tracing. */
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  // ─── Custom/extension events ───
  | {
      /**
       * A custom application-defined event.
       * Fired by user code extending the framework with custom observability.
       */
      readonly _tag: "Custom";
      /** Custom event type identifier */
      readonly type: string;
      /** Arbitrary custom payload */
      readonly payload: unknown;
    };
