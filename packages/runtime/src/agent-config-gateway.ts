/**
 * Gateway schemas for the declarative agent config. Split out of
 * `agent-config.ts` to keep that file under the file-size giant bar;
 * `agent-config.ts` re-exports every name here, so imports are unchanged.
 */
import { Schema } from "effect";

export const GatewayCronSchema = Schema.Struct({
  schedule: Schema.String,
  instruction: Schema.String,
  agentId: Schema.optional(Schema.String),
  priority: Schema.optional(
    Schema.Literal("low", "normal", "high", "critical"),
  ),
  timezone: Schema.optional(Schema.String),
  enabled: Schema.optional(Schema.Boolean),
});

export const GatewayWebhookSchema = Schema.Struct({
  path: Schema.String,
  adapter: Schema.String,
  secret: Schema.optional(Schema.String),
  /** @deprecated No effect: webhooks are not filtered by event. Remove it; there is no replacement. */
  events: Schema.optional(Schema.Array(Schema.String)),
});

export const GatewayConfigSchema = Schema.Struct({
  timezone: Schema.optional(Schema.String),
  heartbeat: Schema.optional(
    Schema.Struct({
      intervalMs: Schema.optional(Schema.Number),
      /** @deprecated No effect: the heartbeat policy is read from `policies.heartbeatPolicy`. Use that instead. */
      policy: Schema.optional(
        Schema.Literal("always", "adaptive", "conservative"),
      ),
      instruction: Schema.optional(Schema.String),
      /** @deprecated No effect: the gateway always forces a heartbeat after 6 skipped ones. Remove it; there is no replacement yet. */
      maxConsecutiveSkips: Schema.optional(Schema.Number),
    }),
  ),
  crons: Schema.optional(Schema.Array(GatewayCronSchema)),
  webhooks: Schema.optional(Schema.Array(GatewayWebhookSchema)),
  policies: Schema.optional(
    Schema.Struct({
      dailyTokenBudget: Schema.optional(Schema.Number),
      maxActionsPerHour: Schema.optional(Schema.Number),
      heartbeatPolicy: Schema.optional(
        Schema.Literal("always", "adaptive", "conservative"),
      ),
      mergeWindowMs: Schema.optional(Schema.Number),
      requireApprovalFor: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  persistMemoryAcrossRuns: Schema.optional(Schema.Boolean),
  /** Inbound event queue bounds (see GatewayOptions.queue). */
  queue: Schema.optional(
    Schema.Struct({
      capacity: Schema.optional(Schema.Number),
      overflow: Schema.optional(Schema.Literal("drop-oldest", "drop-newest")),
    }),
  ),
  port: Schema.optional(Schema.Number),
  /** Framework ingress for channel adapters (see GatewayOptions.ingress). */
  ingress: Schema.optional(
    Schema.Struct({
      channels: Schema.optional(
        Schema.Union(Schema.Literal(false), Schema.Array(Schema.String)),
      ),
    }),
  ),
  /**
   * Channel access control (messaging platforms). Mirrors
   * `GatewayOptions.accessControl` (builder/types.ts) so gateway config gets
   * field-level validation instead of `as any` passthrough (P4/G12).
   */
  accessControl: Schema.optional(
    Schema.Struct({
      accessPolicy: Schema.optional(
        Schema.Literal("allowlist", "blocklist", "open"),
      ),
      allowedSenders: Schema.optional(Schema.Array(Schema.String)),
      blockedSenders: Schema.optional(Schema.Array(Schema.String)),
      unknownSenderAction: Schema.optional(Schema.Literal("skip", "escalate")),
      replyToUnknown: Schema.optional(Schema.String),
      mode: Schema.optional(Schema.Literal("chat", "task")),
      sessionTtlDays: Schema.optional(Schema.Number),
    }),
  ),
});
