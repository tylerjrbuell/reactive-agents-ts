/**
 * Pure Effect.Schema contracts, curated Event Catalog, matcher evaluator,
 * and prompt template renderer for Cortex Triggers & Event Rules Engine.
 *
 * Re-exported by `services/triggers.ts` as the single shared trigger contract.
 */
import { Schema } from "effect";
import { parseCron, shouldFireAt } from "@reactive-agents/gateway";
import {
  DeltaPollConfigSchema,
  LocalWatchConfigSchema,
  McpPollConfigSchema,
  SocketIngressConfigSchema,
  WebhookIngressConfigSchema,
  sanitizeHeadersForStorage,
} from "./stimulus/types.js";
import {
  TriggerCorrelationConfigSchema,
  TriggerEmitConfigSchema,
  matchGlobPattern,
  type TriggerCorrelationConfig,
  type TriggerEmitConfig,
} from "./stimulus/combinators.js";
export {
  CorrelationModeSchema,
  CorrelationWindowStore,
  TriggerCorrelationConfigSchema,
  TriggerEmitConfigSchema,
  buildDerivedEvent,
  matchGlobPattern,
  type CorrelationEvaluationResult,
  type CorrelationMode,
  type TriggerCorrelationConfig,
  type TriggerEmitConfig,
} from "./stimulus/combinators.js";

export const TriggerKindSchema = Schema.Literal(
  "mcp_poll",
  "schedule",
  "event",
  "webhook",
  "delta_poll",
  "socket",
  "local_watch",
  "condition",
  "manual",
);
export type TriggerKind = typeof TriggerKindSchema.Type;

export const MatcherOperatorSchema = Schema.Literal(
  "eq",
  "neq",
  "contains",
  "matches",
  "glob",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "exists",
);
export type MatcherOperator = typeof MatcherOperatorSchema.Type;

export const MatcherLogicSchema = Schema.Literal("and", "or", "all", "any", "not");
export type MatcherLogic = typeof MatcherLogicSchema.Type;

export const TriggerMatcherConditionSchema = Schema.Struct({
  field: Schema.String,
  op: MatcherOperatorSchema,
  value: Schema.optional(Schema.Unknown),
});
export type TriggerMatcherCondition = typeof TriggerMatcherConditionSchema.Type;

export interface TriggerMatcherGroup {
  readonly logic: MatcherLogic;
  readonly conditions: readonly TriggerMatcherCondition[];
  readonly groups?: readonly TriggerMatcherGroup[] | undefined;
}

export const TriggerMatcherGroupSchema: Schema.Schema<TriggerMatcherGroup> = Schema.Struct({
  logic: MatcherLogicSchema,
  conditions: Schema.Array(TriggerMatcherConditionSchema),
  groups: Schema.optional(Schema.Array(Schema.suspend(() => TriggerMatcherGroupSchema))),
});

export const TriggerFlowControlSchema = Schema.Struct({
  cooldownSeconds: Schema.optional(Schema.Number),
  dedupeKeyTemplate: Schema.optional(Schema.String),
  debounceSeconds: Schema.optional(Schema.Number),
  rateLimitPerHour: Schema.optional(Schema.Number),
  precheckEnabled: Schema.optional(Schema.Boolean),
  precheckCommand: Schema.optional(Schema.String),
  precheckTimeoutMs: Schema.optional(Schema.Number),
  precheckCwd: Schema.optional(Schema.String),
  precheckWakeOnTimeout: Schema.optional(Schema.Boolean),
  coalesceWindowMs: Schema.optional(Schema.Number),
  maxConsecutiveFailures: Schema.optional(Schema.Number),
});
export type TriggerFlowControl = typeof TriggerFlowControlSchema.Type;

export const TriggerCatchUpModeSchema = Schema.Literal("skip", "fire-once", "fire-all");
export type TriggerCatchUpMode = typeof TriggerCatchUpModeSchema.Type;

export const TriggerCatchUpConfigSchema = Schema.Struct({
  mode: Schema.optional(TriggerCatchUpModeSchema),
  graceMs: Schema.optional(Schema.Number),
  maxFires: Schema.optional(Schema.Number),
});
export type TriggerCatchUpConfig = typeof TriggerCatchUpConfigSchema.Type;

export const ReflexRunContextSchema = Schema.Literal("new-thread", "home-chat", "reuse-thread");
export type ReflexRunContext = typeof ReflexRunContextSchema.Type;

export const ReflexModelOverrideSchema = Schema.Struct({
  provider: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
});
export type ReflexModelOverride = typeof ReflexModelOverrideSchema.Type;

export const ReflexDeliveryTargetSchema = Schema.Literal("home-chat", "inbox", "silent-unless-alert");
export type ReflexDeliveryTarget = typeof ReflexDeliveryTargetSchema.Type;

export const ReflexDeliveryConfigSchema = Schema.Struct({
  target: ReflexDeliveryTargetSchema,
  letAutonomicReact: Schema.Boolean,
  targetBotId: Schema.optional(Schema.String),
  channelId: Schema.optional(Schema.String),
});
export type ReflexDeliveryConfig = typeof ReflexDeliveryConfigSchema.Type;

export const ReflexEffortOverrideSchema = Schema.Literal("low", "medium", "high", "max");
export type ReflexEffortOverride = typeof ReflexEffortOverrideSchema.Type;

export const ConditionMetricSchema = Schema.Literal(
  "failure_rate",
  "spend_usd",
  "stale_wait_minutes",
  "consecutive_failures",
);
export type ConditionMetric = typeof ConditionMetricSchema.Type;

export const TriggerConfigSchema = Schema.Struct({
  presetId: Schema.optional(Schema.String),
  cron: Schema.optional(Schema.String),
  intervalSeconds: Schema.optional(Schema.Number),
  timezone: Schema.optional(Schema.String),
  catchUp: Schema.optional(TriggerCatchUpConfigSchema),
  quietHoursStart: Schema.optional(Schema.String),
  quietHoursEnd: Schema.optional(Schema.String),
  eventName: Schema.optional(Schema.String),
  ruleId: Schema.optional(Schema.String),
  webhookPath: Schema.optional(Schema.String),
  webhookSecretHint: Schema.optional(Schema.String),
  webhookSigningHeader: Schema.optional(Schema.String),
  webhook: Schema.optional(WebhookIngressConfigSchema),
  deltaPoll: Schema.optional(DeltaPollConfigSchema),
  mcpPoll: Schema.optional(McpPollConfigSchema),
  socket: Schema.optional(SocketIngressConfigSchema),
  localWatch: Schema.optional(LocalWatchConfigSchema),
  conditionMetric: Schema.optional(ConditionMetricSchema),
  conditionThreshold: Schema.optional(Schema.Number),
  conditionWindowMinutes: Schema.optional(Schema.Number),
  correlate: Schema.optional(TriggerCorrelationConfigSchema),
  emit: Schema.optional(TriggerEmitConfigSchema),
  runContext: Schema.optional(ReflexRunContextSchema),
  modelOverride: Schema.optional(Schema.NullOr(ReflexModelOverrideSchema)),
  effortOverride: Schema.optional(ReflexEffortOverrideSchema),
  workspaceOverride: Schema.optional(Schema.String),
  delivery: Schema.optional(ReflexDeliveryConfigSchema),
});
export type TriggerConfig = typeof TriggerConfigSchema.Type;

export const TriggerOutcomeSchema = Schema.Literal(
  "matched",
  "suppressed",
  "cooldown",
  "deduped",
  "rate_limited",
  "quiet_hours",
  "disabled",
);
export type TriggerOutcome = typeof TriggerOutcomeSchema.Type;

export const CreateTriggerInputSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  autonomicId: Schema.String,
  name: Schema.String,
  kind: TriggerKindSchema,
  enabled: Schema.optional(Schema.Boolean),
  config: Schema.optional(TriggerConfigSchema),
  matchers: Schema.optional(TriggerMatcherGroupSchema),
  flowControl: Schema.optional(TriggerFlowControlSchema),
  promptTemplate: Schema.optional(Schema.String),
});
export type CreateTriggerInput = typeof CreateTriggerInputSchema.Type;

export const UpdateTriggerInputSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  kind: Schema.optional(TriggerKindSchema),
  enabled: Schema.optional(Schema.Boolean),
  config: Schema.optional(TriggerConfigSchema),
  matchers: Schema.optional(TriggerMatcherGroupSchema),
  flowControl: Schema.optional(TriggerFlowControlSchema),
  promptTemplate: Schema.optional(Schema.String),
});
export type UpdateTriggerInput = typeof UpdateTriggerInputSchema.Type;

export const TriggerRecordSchema = Schema.Struct({
  id: Schema.String,
  autonomicId: Schema.String,
  name: Schema.String,
  kind: TriggerKindSchema,
  enabled: Schema.Boolean,
  config: TriggerConfigSchema,
  matchers: TriggerMatcherGroupSchema,
  flowControl: TriggerFlowControlSchema,
  promptTemplate: Schema.String,
  firedCount: Schema.Number,
  suppressedCount: Schema.Number,
  lastFiredAt: Schema.NullOr(Schema.Number),
  lastOutcome: Schema.NullOr(TriggerOutcomeSchema),
  nextRunAt: Schema.optional(Schema.NullOr(Schema.Number)),
  lastVerdict: Schema.optional(Schema.NullOr(TriggerOutcomeSchema)),
  lastCostUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  totalTokensUsed: Schema.optional(Schema.Number),
  totalCostUsd: Schema.optional(Schema.Number),
  spend24hUsd: Schema.optional(Schema.Number),
  dedicatedSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type TriggerRecord = typeof TriggerRecordSchema.Type;

export const TriggerFiringRecordSchema = Schema.Struct({
  id: Schema.String,
  triggerId: Schema.String,
  autonomicId: Schema.String,
  triggerName: Schema.optional(Schema.String),
  outcome: TriggerOutcomeSchema,
  reason: Schema.String,
  eventName: Schema.NullOr(Schema.String),
  dedupeKey: Schema.NullOr(Schema.String),
  renderedPrompt: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(Schema.String),
  runStatus: Schema.optional(Schema.NullOr(Schema.String)),
  durationMs: Schema.optional(Schema.NullOr(Schema.Number)),
  tokensUsed: Schema.optional(Schema.NullOr(Schema.Number)),
  costUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  errorMessage: Schema.optional(Schema.NullOr(Schema.String)),
  simulated: Schema.Boolean,
  createdAt: Schema.Number,
});
export type TriggerFiringRecord = typeof TriggerFiringRecordSchema.Type;

export const SampleEventSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
  timestamp: Schema.optional(Schema.Number),
});
export type SampleEvent = typeof SampleEventSchema.Type;

export const SimulateTriggerDraftSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  autonomicId: Schema.String,
  name: Schema.String,
  kind: TriggerKindSchema,
  enabled: Schema.optional(Schema.Boolean),
  config: Schema.optional(TriggerConfigSchema),
  matchers: Schema.optional(TriggerMatcherGroupSchema),
  flowControl: Schema.optional(TriggerFlowControlSchema),
  promptTemplate: Schema.optional(Schema.String),
});
export type SimulateTriggerDraft = typeof SimulateTriggerDraftSchema.Type;

export const SimulateTriggerInputSchema = Schema.Struct({
  triggerId: Schema.optional(Schema.String),
  draft: Schema.optional(SimulateTriggerDraftSchema),
  sampleEvent: Schema.optional(SampleEventSchema),
  includeRecorded: Schema.optional(Schema.Boolean),
  maxSamples: Schema.optional(Schema.Number),
});
export type SimulateTriggerInput = typeof SimulateTriggerInputSchema.Type;

export const SimulateTriggerResultSchema = Schema.Struct({
  matched: Schema.Boolean,
  outcome: TriggerOutcomeSchema,
  reason: Schema.String,
  failedConditions: Schema.Array(Schema.String),
  renderedPrompt: Schema.String,
  unresolvedVariables: Schema.Array(Schema.String),
  dedupeKey: Schema.NullOr(Schema.String),
  tokensUsed: Schema.Literal(0),
  readOnly: Schema.Literal(true),
  recordedSummary: Schema.optional(
    Schema.Struct({
      eventCount: Schema.Number,
      wouldFire: Schema.Number,
      suppressed: Schema.Number,
    }),
  ),
});
export type SimulateTriggerResult = typeof SimulateTriggerResultSchema.Type;

export interface EventCatalogItem {
  readonly name: string;
  readonly category: "github" | "linear" | "runs" | "gates" | "cortex";
  readonly description: string;
  readonly samplePayload: Readonly<Record<string, unknown>>;
}

/** Curated searchable Event Catalog shared across backend, UI, and Chat tools. */
export const EVENT_CATALOG: readonly EventCatalogItem[] = [
  {
    name: "github.pr.opened",
    category: "github",
    description: "Pull request opened or marked ready for review",
    samplePayload: { action: "opened", pull_request: { number: 464, title: "Add Triggers Engine", draft: false, base: { ref: "dev" } } },
  },
  {
    name: "github.ci.failed",
    category: "github",
    description: "CI workflow or check suite finished with failure",
    samplePayload: { workflow: "ci", conclusion: "failure", sha: "e2307c62b", branch: "dev" },
  },
  {
    name: "linear.issue.created",
    category: "linear",
    description: "New Linear issue created in a tracked team",
    samplePayload: { id: "LIN-159", title: "Triggers engine", priority: 1, labels: ["cortex", "p1"] },
  },
  {
    name: "run.failed",
    category: "runs",
    description: "An agent run terminated with an error or abstention",
    samplePayload: { runId: "run-901", agentId: "pr-bot", error: "tool timeout", consecutive_failures: 3 },
  },
  {
    name: "run.completed",
    category: "runs",
    description: "An agent run completed successfully",
    samplePayload: { runId: "run-902", agentId: "crypto-bot", cost_usd: 0.04, tokens: 1840 },
  },
  {
    name: "gate.waiting",
    category: "gates",
    description: "A DecisionGate or approval pause is waiting for a human",
    samplePayload: { gateId: "gate-12", workItemId: "wi-7", kind: "approval", stale_wait_minutes: 45 },
  },
  {
    name: "cortex.resource.changed",
    category: "cortex",
    description: "A Cortex desk resource (autonomics, settings, mcp, evals) mutated",
    samplePayload: { resource: "autonomics", action: "update", id: "crypto-bot" },
  },
];

export type TriggerServiceError = {
  readonly ok: false;
  readonly status: 400 | 404 | 409 | 503;
  readonly code: string;
  readonly error: string;
};

export type TriggerMutationResult =
  | { readonly ok: true; readonly trigger: TriggerRecord; readonly signingSecret?: string }
  | TriggerServiceError;

export const DEFAULT_MATCHERS: TriggerMatcherGroup = { logic: "and", conditions: [] };
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function validateTriggerRuleFields(
  kind: TriggerKind,
  config: TriggerConfig,
  flowControl: TriggerFlowControl,
  triggerId: string,
): { ok: true; config: TriggerConfig; flowControl: TriggerFlowControl } | TriggerServiceError {
  if (kind === "schedule") {
    const cron = config.cron?.trim();
    const interval = config.intervalSeconds;
    if (!cron && (interval === undefined || interval <= 0)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-schedule",
        error: "Schedule trigger requires a valid 5-field cron expression or positive intervalSeconds.",
      };
    }
    if (cron && !parseCron(cron)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-cron",
        error: `Invalid cron expression "${cron}". Expected 5-field cron (e.g. "0 9 * * 1-5").`,
      };
    }
    if (config.quietHoursStart && !HHMM_RE.test(config.quietHoursStart.trim())) {
      return { ok: false, status: 400, code: "invalid-quiet-hours", error: 'quietHoursStart must be "HH:MM" (24h).' };
    }
    if (config.quietHoursEnd && !HHMM_RE.test(config.quietHoursEnd.trim())) {
      return { ok: false, status: 400, code: "invalid-quiet-hours", error: 'quietHoursEnd must be "HH:MM" (24h).' };
    }
  } else if (kind === "event") {
    const hasCorrelateEvents = (config.correlate?.events ?? []).map((e) => e.trim()).filter(Boolean).length >= 2;
    if (!config.eventName?.trim() && !hasCorrelateEvents) {
      return {
        ok: false,
        status: 400,
        code: "invalid-event",
        error: 'Event trigger requires a non-empty "config.eventName" (e.g. "github.pr.opened") or a "config.correlate" rule with 2+ events.',
      };
    }
  } else if (kind === "mcp_poll") {
    if (!config.mcpPoll?.serverId?.trim()) {
      return {
        ok: false,
        status: 400,
        code: "invalid-mcp-poll",
        error: 'Connector trigger requires a non-empty "config.mcpPoll.serverId".',
      };
    }
    if (!config.mcpPoll?.toolName?.trim()) {
      return {
        ok: false,
        status: 400,
        code: "invalid-mcp-poll",
        error: 'Connector trigger requires a non-empty "config.mcpPoll.toolName".',
      };
    }
    if (
      config.mcpPoll.intervalSec !== undefined &&
      (!Number.isFinite(config.mcpPoll.intervalSec) || config.mcpPoll.intervalSec <= 0)
    ) {
      return {
        ok: false,
        status: 400,
        code: "invalid-mcp-poll",
        error: '"config.mcpPoll.intervalSec" must be a positive number.',
      };
    }
  } else if (kind === "delta_poll") {
    if (!config.deltaPoll?.url?.trim()) {
      return {
        ok: false,
        status: 400,
        code: "invalid-delta-poll",
        error: 'Delta Poll trigger requires a non-empty "config.deltaPoll.url".',
      };
    }
    if (
      config.deltaPoll.intervalSec !== undefined &&
      (!Number.isFinite(config.deltaPoll.intervalSec) || config.deltaPoll.intervalSec <= 0)
    ) {
      return {
        ok: false,
        status: 400,
        code: "invalid-delta-poll",
        error: '"config.deltaPoll.intervalSec" must be a positive number.',
      };
    }
  } else if (kind === "socket") {
    if (!config.socket?.connectUrl?.trim() && !config.socket?.handshakeUrl?.trim()) {
      return {
        ok: false,
        status: 400,
        code: "invalid-socket",
        error: 'Socket trigger requires "config.socket.connectUrl" or "config.socket.handshakeUrl".',
      };
    }
  } else if (kind === "local_watch") {
    const validPaths = (config.localWatch?.paths ?? []).map((p) => p.trim()).filter(Boolean);
    if (validPaths.length === 0) {
      return {
        ok: false,
        status: 400,
        code: "invalid-local-watch",
        error: 'Local Watch trigger requires at least one path in "config.localWatch.paths".',
      };
    }
  } else if (kind === "condition") {
    if (!config.conditionMetric) {
      return { ok: false, status: 400, code: "invalid-condition", error: 'Condition trigger requires "config.conditionMetric".' };
    }
    if (config.conditionThreshold === undefined || !Number.isFinite(config.conditionThreshold)) {
      return { ok: false, status: 400, code: "invalid-condition", error: 'Condition trigger requires a finite numeric "config.conditionThreshold".' };
    }
  }

  for (const [k, v] of [
    ["cooldownSeconds", flowControl.cooldownSeconds],
    ["debounceSeconds", flowControl.debounceSeconds],
    ["rateLimitPerHour", flowControl.rateLimitPerHour],
    ["precheckTimeoutMs", flowControl.precheckTimeoutMs],
  ] as const) {
    if (v !== undefined && (!Number.isFinite(v) || v < 0)) {
      return { ok: false, status: 400, code: "invalid-flow-control", error: `"${k}" must be a non-negative number.` };
    }
  }
  if (config.catchUp?.graceMs !== undefined && (!Number.isFinite(config.catchUp.graceMs) || config.catchUp.graceMs < 0)) {
    return { ok: false, status: 400, code: "invalid-catchup", error: '"config.catchUp.graceMs" must be a non-negative number.' };
  }
  if (config.correlate) {
    const events = config.correlate.events.map((e) => e.trim()).filter(Boolean);
    if (events.length < 2) {
      return {
        ok: false,
        status: 400,
        code: "invalid-correlate",
        error: '"config.correlate.events" must contain at least 2 event names or patterns.',
      };
    }
    if (!Number.isFinite(config.correlate.windowSeconds) || config.correlate.windowSeconds <= 0) {
      return {
        ok: false,
        status: 400,
        code: "invalid-correlate",
        error: '"config.correlate.windowSeconds" must be a positive number.',
      };
    }
  }
  if (config.emit && !config.emit.eventName.trim()) {
    return {
      ok: false,
      status: 400,
      code: "invalid-emit",
      error: '"config.emit.eventName" must be non-empty when emit is configured.',
    };
  }

  const sanitizedDeltaPoll = config.deltaPoll
    ? {
        ...config.deltaPoll,
        url: config.deltaPoll.url.trim(),
        ...(sanitizeHeadersForStorage(config.deltaPoll.headers)
          ? { headers: sanitizeHeadersForStorage(config.deltaPoll.headers) }
          : { headers: undefined }),
      }
    : undefined;
  const cleanDeltaPoll = sanitizedDeltaPoll
    ? (() => {
        const { headers, ...rest } = sanitizedDeltaPoll;
        return headers ? { ...rest, headers } : rest;
      })()
    : undefined;

  const normalizedConfig: TriggerConfig = {
    ...config,
    ...(config.cron ? { cron: config.cron.trim().replace(/\s+/g, " ") } : {}),
    ...(config.eventName ? { eventName: config.eventName.trim() } : {}),
    ...(cleanDeltaPoll ? { deltaPoll: cleanDeltaPoll } : {}),
    ...(kind === "webhook"
      ? {
          webhookPath: config.webhookPath?.trim() || `/api/triggers/webhook/${triggerId}`,
          webhookSigningHeader:
            config.webhook?.signatureHeader?.trim() ||
            config.webhookSigningHeader?.trim() ||
            "x-cortex-signature-256",
        }
      : {}),
  };

  return { ok: true, config: normalizedConfig, flowControl };
}

/** Resolve a dot-separated field path inside a JSON payload object. */
export function resolveDotPath(obj: unknown, pathStr: string): unknown {
  const parts = pathStr.trim().split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}

/** Match an event name against a pattern supporting `*` glob wildcards. */
export function matchEventName(pattern: string, eventName: string): boolean {
  const pat = pattern.trim();
  const ev = eventName.trim();
  if (pat === "*" || pat === ev) return true;
  if (!pat.includes("*")) return false;
  const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(ev);
}

function evaluateSingleCondition(
  cond: TriggerMatcherCondition,
  payload: Record<string, unknown>,
): { readonly ok: boolean; readonly detail: string } {
  const actual = resolveDotPath(payload, cond.field);
  const expected = cond.value;

  switch (cond.op) {
    case "exists": {
      const ok = actual !== undefined && actual !== null && actual !== "";
      return { ok, detail: `${cond.field} exists (got ${JSON.stringify(actual)})` };
    }
    case "eq": {
      const ok = actual === expected || String(actual) === String(expected);
      return { ok, detail: `${cond.field} == ${JSON.stringify(expected)} (got ${JSON.stringify(actual)})` };
    }
    case "neq": {
      const ok = actual !== expected && String(actual) !== String(expected);
      return { ok, detail: `${cond.field} != ${JSON.stringify(expected)} (got ${JSON.stringify(actual)})` };
    }
    case "contains": {
      if (Array.isArray(actual)) {
        const ok = actual.some((item) => item === expected || String(item) === String(expected));
        return { ok, detail: `${cond.field} contains ${JSON.stringify(expected)}` };
      }
      const ok = typeof actual === "string" && typeof expected === "string" && actual.includes(expected);
      return { ok, detail: `${cond.field} contains ${JSON.stringify(expected)} (got ${JSON.stringify(actual)})` };
    }
    case "matches": {
      if (typeof actual !== "string" || typeof expected !== "string") {
        return { ok: false, detail: `${cond.field} matches /${String(expected)}/ (non-string value)` };
      }
      try {
        const ok = new RegExp(expected).test(actual);
        return { ok, detail: `${cond.field} matches /${expected}/ (got ${JSON.stringify(actual)})` };
      } catch {
        return { ok: false, detail: `${cond.field} has invalid regex /${expected}/` };
      }
    }
    case "glob": {
      if (typeof actual !== "string" || typeof expected !== "string") {
        return { ok: false, detail: `${cond.field} glob "${String(expected)}" (non-string value)` };
      }
      const ok = matchGlobPattern(expected, actual);
      return { ok, detail: `${cond.field} glob "${expected}" (got ${JSON.stringify(actual)})` };
    }
    case "gt": {
      const a = Number(actual);
      const b = Number(expected);
      const ok = Number.isFinite(a) && Number.isFinite(b) && a > b;
      return { ok, detail: `${cond.field} > ${String(expected)} (got ${JSON.stringify(actual)})` };
    }
    case "gte": {
      const a = Number(actual);
      const b = Number(expected);
      const ok = Number.isFinite(a) && Number.isFinite(b) && a >= b;
      return { ok, detail: `${cond.field} >= ${String(expected)} (got ${JSON.stringify(actual)})` };
    }
    case "lt": {
      const a = Number(actual);
      const b = Number(expected);
      const ok = Number.isFinite(a) && Number.isFinite(b) && a < b;
      return { ok, detail: `${cond.field} < ${String(expected)} (got ${JSON.stringify(actual)})` };
    }
    case "lte": {
      const a = Number(actual);
      const b = Number(expected);
      const ok = Number.isFinite(a) && Number.isFinite(b) && a <= b;
      return { ok, detail: `${cond.field} <= ${String(expected)} (got ${JSON.stringify(actual)})` };
    }
    case "in": {
      const list = Array.isArray(expected)
        ? expected
        : typeof expected === "string"
          ? expected.split(",").map((s) => s.trim()).filter(Boolean)
          : [expected];
      const ok = list.some((item) => item === actual || String(item) === String(actual));
      return { ok, detail: `${cond.field} in [${list.join(", ")}] (got ${JSON.stringify(actual)})` };
    }
  }
}

/** Evaluate a composable AND/ALL, OR/ANY, or NOT matcher tree against a sample/event payload. */
export function evaluateMatchers(
  group: TriggerMatcherGroup | undefined,
  payload: Record<string, unknown>,
): { readonly matched: boolean; readonly failedConditions: readonly string[] } {
  if (!group) {
    return { matched: true, failedConditions: [] };
  }
  const hasConds = group.conditions.length > 0;
  const subGroups = group.groups ?? [];
  if (!hasConds && subGroups.length === 0) {
    return { matched: true, failedConditions: [] };
  }
  const condResults = group.conditions.map((c) => evaluateSingleCondition(c, payload));
  const groupResults = subGroups.map((sub) => {
    const r = evaluateMatchers(sub, payload);
    return {
      ok: r.matched,
      detail: r.matched ? `${sub.logic.toUpperCase()} group passed` : `(${sub.logic.toUpperCase()}: ${r.failedConditions.join("; ")})`,
    };
  });
  const allResults = [...condResults, ...groupResults];
  const failed = allResults.filter((r) => !r.ok).map((r) => r.detail);

  if (group.logic === "or" || group.logic === "any") {
    const anyPassed = allResults.some((r) => r.ok);
    return { matched: anyPassed, failedConditions: anyPassed ? [] : failed };
  }
  if (group.logic === "not") {
    const innerMatched = failed.length === 0;
    return {
      matched: !innerMatched,
      failedConditions: innerMatched
        ? [`NOT(${allResults.map((r) => r.detail).join(" AND ")})`]
        : [],
    };
  }
  return { matched: failed.length === 0, failedConditions: failed };
}

/** Interpolate `{{event.name}}`, `{{event.payload.*}}`, `{{trigger.*}}`, `{{now}}` in a prompt template. */
export function renderTriggerPromptTemplate(
  template: string,
  ctx: {
    readonly eventName: string;
    readonly payload: Record<string, unknown>;
    readonly trigger: { readonly id: string; readonly name: string; readonly kind: TriggerKind; readonly autonomicId: string };
    readonly nowIso?: string;
  },
): { readonly rendered: string; readonly unresolved: readonly string[] } {
  if (!template) return { rendered: "", unresolved: [] };
  const nowIso = ctx.nowIso ?? new Date().toISOString();
  const unresolved: string[] = [];

  const rendered = template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, token: string) => {
    if (token === "now") return nowIso;
    if (token === "event.name") return ctx.eventName;
    // The whole payload is an object: serialize it, never let it stringify to "[object Object]".
    if (token === "event.payload") return JSON.stringify(ctx.payload);
    if (token === "trigger.name") return ctx.trigger.name;
    if (token === "trigger.id") return ctx.trigger.id;
    if (token === "trigger.kind") return ctx.trigger.kind;
    if (token === "autonomic.id") return ctx.trigger.autonomicId;
    if (token.startsWith("event.payload.") || (token.startsWith("event.") && token !== "event.name")) {
      const subPath = token.startsWith("event.payload.")
        ? token.slice("event.payload.".length)
        : token.slice("event.".length);
      const val = resolveDotPath(ctx.payload, subPath);
      if (val === undefined) {
        if (!unresolved.includes(token)) unresolved.push(token);
        return match;
      }
      return typeof val === "string" || typeof val === "number" || typeof val === "boolean"
        ? String(val)
        : JSON.stringify(val);
    }
    if (!unresolved.includes(token)) unresolved.push(token);
    return match;
  });

  return { rendered, unresolved };
}

export function isInQuietHours(start: string, end: string, ts: number): boolean {
  const s = HHMM_RE.exec(start.trim());
  const e = HHMM_RE.exec(end.trim());
  if (!s || !e) return false;
  const startMins = Number(s[1]) * 60 + Number(s[2]);
  const endMins = Number(e[1]) * 60 + Number(e[2]);
  const d = new Date(ts);
  const curMins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (startMins <= endMins) return curMins >= startMins && curMins < endMins;
  return curMins >= startMins || curMins < endMins;
}

/**
 * Deterministically compute the next scheduled run timestamp (ms) for an
 * enabled schedule Reflex using `@reactive-agents/gateway`'s `parseCron` +
 * `shouldFireAt`. Returns `null` when paused or non-scheduled.
 */
export function computeNextRunAt(
  kind: TriggerKind,
  enabled: boolean,
  config: TriggerConfig,
  lastFiredAt: number | null,
  nowMs = Date.now(),
): number | null {
  if (!enabled || kind !== "schedule") return null;
  const intervalSec = config.intervalSeconds;
  if (typeof intervalSec === "number" && Number.isFinite(intervalSec) && intervalSec > 0) {
    const base = lastFiredAt && Number.isFinite(lastFiredAt) ? lastFiredAt : nowMs;
    const candidate = base + intervalSec * 1000;
    return candidate > nowMs ? candidate : nowMs + intervalSec * 1000;
  }
  const cron = config.cron?.trim();
  if (!cron) return null;
  const parsed = parseCron(cron);
  if (!parsed) return null;
  const startMin = Math.floor(nowMs / 60_000) * 60_000 + 60_000;
  const maxMinutes = 8 * 24 * 60;
  for (let i = 0; i < maxMinutes; i++) {
    const ts = startMin + i * 60_000;
    if (shouldFireAt(parsed, new Date(ts))) return ts;
  }
  return null;
}
