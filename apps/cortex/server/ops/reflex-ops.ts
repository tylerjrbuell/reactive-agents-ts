/**
 * `reflex.*` Cortex operations (Reflex = zero-token stimulus-driven trigger bound to an Autonomic).
 * Delegates directly to `services/triggers.ts`.
 */
import { Effect, Either, ParseResult, Schema } from "effect";
import {
  EVENT_CATALOG,
  TriggerConfigSchema,
  TriggerFlowControlSchema,
  TriggerKindSchema,
  createTrigger,
  deleteTrigger,
  getTrigger,
  listTriggerFirings,
  listTriggers,
  simulateTrigger,
  toggleTrigger,
  updateTrigger,
  validateTriggerRuleFields,
  type TriggerConfig,
  type TriggerFlowControl,
  type TriggerKind,
} from "../services/triggers.js";
import {
  CortexOpError,
  UnknownRecordSchema,
  clampPositiveInt,
  defineCortexOp,
  notifyMutated,
  optBool,
  optNum,
  optObj,
  optStr,
  requireTrimmed,
  type AnyCortexOp,
} from "./types.js";

const ListTriggersInput = Schema.Struct({
  autonomicId: optStr("Optional bot ID to filter triggers."),
});

const GetTriggerInput = Schema.Struct({
  triggerId: Schema.String.annotations({ description: "Trigger ID." }),
});

const ListTriggerFiringsInput = Schema.Struct({
  autonomicId: optStr("Optional bot ID filter."),
  triggerId: optStr("Optional trigger ID filter."),
  limit: optNum("Max firings to return (max 200)."),
});

const CreateTriggerInput = Schema.Struct({
  autonomicId: Schema.String.annotations({ description: "Target bot ID." }),
  name: Schema.String.annotations({ description: "Trigger name." }),
  kind: Schema.String.annotations({
    description:
      "Trigger kind: schedule, event, webhook, delta_poll, mcp_poll, local_watch, socket, condition, or manual (use schedule, not cron).",
  }),
  enabled: optBool("Whether enabled (default true)."),
  config: optObj(
    "Kind-specific trigger configuration: schedule needs cron (5-field) or intervalSeconds; event needs eventName; webhook optional webhookPath; delta_poll needs deltaPoll.url; mcp_poll needs mcpPoll.serverId and mcpPoll.toolName; local_watch needs localWatch.paths; socket needs socket.connectUrl or socket.handshakeUrl; condition needs conditionMetric and conditionThreshold.",
  ),
  eventName: optStr("Shorthand for config.eventName on event triggers (folded into config)."),
  cron: optStr("Shorthand for config.cron on schedule triggers (folded into config)."),
  intervalSeconds: optNum("Shorthand for config.intervalSeconds on schedule triggers (folded into config)."),
  matchers: optObj("Optional matcher group."),
  flowControl: optObj("Optional flow control settings."),
  promptTemplate: optStr("Optional prompt template."),
});

type CreateTriggerOpInput = Schema.Schema.Type<typeof CreateTriggerInput>;

/** Fold top-level `eventName`, `cron`, and `intervalSeconds` shorthands into `config`. */
function normalizeReflexCreateInput(input: CreateTriggerOpInput): Record<string, unknown> {
  const baseConfig: Record<string, unknown> =
    input.config && typeof input.config === "object" && !Array.isArray(input.config)
      ? { ...input.config }
      : {};
  if (typeof input.eventName === "string" && input.eventName.trim() !== "" && baseConfig.eventName === undefined) {
    baseConfig.eventName = input.eventName.trim();
  }
  if (typeof input.cron === "string" && input.cron.trim() !== "" && baseConfig.cron === undefined) {
    baseConfig.cron = input.cron.trim();
  }
  if (typeof input.intervalSeconds === "number" && baseConfig.intervalSeconds === undefined) {
    baseConfig.intervalSeconds = input.intervalSeconds;
  }
  const { eventName: _e, cron: _c, intervalSeconds: _i, ...rest } = input;
  return {
    ...rest,
    config: baseConfig,
  };
}

/** Semantic validator for `reflex.create` invoked at both `offer: true` and execute time. */
function validateReflexCreateInput(input: CreateTriggerOpInput): string | undefined {
  if (typeof input.autonomicId !== "string" || input.autonomicId.trim() === "") {
    return 'Missing or invalid "autonomicId" (expected non-empty bot ID).';
  }
  if (typeof input.name !== "string" || input.name.trim() === "") {
    return 'Missing or invalid "name" (expected non-empty trigger name).';
  }
  const rawKind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (rawKind === "cron") {
    return 'Invalid trigger kind "cron". Use kind "schedule" with config.cron (5-field expression) or config.intervalSeconds.';
  }
  const kindDecoded = Schema.decodeUnknownEither(TriggerKindSchema)(rawKind);
  if (Either.isLeft(kindDecoded)) {
    return `Invalid trigger kind "${rawKind}". Valid kinds: schedule, event, webhook, delta_poll, mcp_poll, local_watch, socket, condition, manual.`;
  }
  const kind: TriggerKind = kindDecoded.right;
  const normalized = normalizeReflexCreateInput(input);
  const configDecoded = Schema.decodeUnknownEither(TriggerConfigSchema)(normalized.config ?? {});
  if (Either.isLeft(configDecoded)) {
    const issue = ParseResult.ArrayFormatter.formatErrorSync(configDecoded.left)[0];
    const path = issue ? issue.path.map(String).join(".") : "";
    return path ? `Invalid config.${path}: ${issue?.message ?? "invalid value"}` : `Invalid config: ${issue?.message ?? "invalid value"}`;
  }
  const config: TriggerConfig = configDecoded.right;
  const flowDecoded: Either.Either<TriggerFlowControl, ParseResult.ParseError> =
    input.flowControl !== undefined
      ? Schema.decodeUnknownEither(TriggerFlowControlSchema)(input.flowControl)
      : Either.right({});
  if (Either.isLeft(flowDecoded)) {
    const issue = ParseResult.ArrayFormatter.formatErrorSync(flowDecoded.left)[0];
    const path = issue ? issue.path.map(String).join(".") : "";
    return path ? `Invalid flowControl.${path}: ${issue?.message ?? "invalid value"}` : "Invalid flowControl object.";
  }
  if (kind === "webhook" && config.webhookPath !== undefined && config.webhookPath.trim() === "") {
    return 'Webhook trigger "config.webhookPath" must be non-empty when provided.';
  }
  const check = validateTriggerRuleFields(kind, config, flowDecoded.right, "preview");
  if (!check.ok) {
    return check.error;
  }
  return undefined;
}

const UpdateTriggerInput = Schema.Struct({
  triggerId: Schema.String.annotations({ description: "Trigger ID." }),
  patch: UnknownRecordSchema.annotations({ description: "Partial trigger fields to update." }),
});

const ToggleTriggerInput = Schema.Struct({
  triggerId: Schema.String.annotations({ description: "Trigger ID." }),
  enabled: Schema.Boolean.annotations({ description: "Desired enabled state." }),
});

const DeleteTriggerInput = Schema.Struct({
  triggerId: Schema.String.annotations({ description: "Trigger ID to delete." }),
});

const SimulateTriggerInput = Schema.Struct({
  triggerId: optStr("Saved trigger ID to simulate."),
  draft: optObj("Optional unsaved draft trigger rule to simulate instead of triggerId."),
  sampleEvent: optObj("Optional sample event payload to evaluate against matchers."),
  includeRecentStimuli: optBool("Whether to also evaluate recent recorded stimuli."),
});

/** All `reflex.*` operations in canonical order. */
export const REFLEX_OPS: readonly AnyCortexOp[] = [
  defineCortexOp({
    id: "reflex.list",
    mcpName: "cortex_list_triggers",
    mcpTitle: "List Cortex Triggers",
    summary: "List configured triggers and the event catalog, optionally filtered by bot ID.",
    effect: "read",
    input: ListTriggersInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const autonomicId = input.autonomicId?.trim() || undefined;
        const triggers = yield* listTriggers(deps.db, autonomicId ? { autonomicId } : {});
        return { triggers, catalog: EVENT_CATALOG };
      }),
  }),

  defineCortexOp({
    id: "reflex.get",
    mcpName: "cortex_get_trigger",
    mcpTitle: "Get Cortex Trigger",
    summary: "Get one trigger by ID.",
    effect: "read",
    input: GetTriggerInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const triggerId = yield* requireTrimmed(input.triggerId, "triggerId");
        const trigger = yield* getTrigger(deps.db, triggerId);
        if (!trigger) {
          return yield* Effect.fail(
            new CortexOpError({ message: `Trigger "${triggerId}" not found.`, code: "not-found" }),
          );
        }
        return { trigger };
      }),
  }),

  defineCortexOp({
    id: "reflex.firings",
    mcpName: "cortex_list_trigger_firings",
    mcpTitle: "List Trigger Firings",
    summary: "List recent trigger firing history, optionally filtered by bot ID or trigger ID.",
    effect: "read",
    input: ListTriggerFiringsInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const autonomicId = input.autonomicId?.trim() || undefined;
        const triggerId = input.triggerId?.trim() || undefined;
        const limit = yield* clampPositiveInt(input.limit, "limit", 200);
        const firings = yield* listTriggerFirings(deps.db, {
          ...(autonomicId ? { autonomicId } : {}),
          ...(triggerId ? { triggerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return { firings };
      }),
  }),

  defineCortexOp({
    id: "reflex.create",
    mcpName: "cortex_create_trigger",
    mcpTitle: "Create Cortex Trigger",
    summary: "Create a new trigger rule for a Cortex bot.",
    effect: "write",
    offerable: true,
    input: CreateTriggerInput,
    output: UnknownRecordSchema,
    validate: validateReflexCreateInput,
    run: (deps, input) =>
      Effect.gen(function* () {
        const res = yield* createTrigger(deps.db, normalizeReflexCreateInput(input));
        if (!res.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: res.error, code: res.code }),
          );
        }
        notifyMutated(deps, "autonomics", "trigger-create", res.trigger.id);
        return { trigger: res.trigger };
      }),
  }),

  defineCortexOp({
    id: "reflex.update",
    mcpName: "cortex_update_trigger",
    mcpTitle: "Update Cortex Trigger",
    summary: "Update an existing trigger rule by ID.",
    effect: "write",
    offerable: true,
    input: UpdateTriggerInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const triggerId = yield* requireTrimmed(input.triggerId, "triggerId");
        if (input.patch === null || typeof input.patch !== "object" || Array.isArray(input.patch)) {
          return yield* Effect.fail(
            new CortexOpError({
              message: 'Missing or invalid "patch" (expected JSON object).',
              code: "invalid-params",
              protocolInvalidParams: true,
            }),
          );
        }
        const res = yield* updateTrigger(deps.db, triggerId, input.patch);
        if (!res.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: res.error, code: res.code }),
          );
        }
        notifyMutated(deps, "autonomics", "trigger-update", res.trigger.id);
        return { trigger: res.trigger };
      }),
  }),

  defineCortexOp({
    id: "reflex.toggle",
    mcpName: "cortex_toggle_trigger",
    mcpTitle: "Toggle Cortex Trigger",
    summary: "Enable or disable a trigger by ID.",
    effect: "write",
    offerable: true,
    input: ToggleTriggerInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const triggerId = yield* requireTrimmed(input.triggerId, "triggerId");
        if (typeof input.enabled !== "boolean") {
          return yield* Effect.fail(
            new CortexOpError({
              message: 'Field "enabled" must be a boolean.',
              code: "invalid-params",
              protocolInvalidParams: true,
            }),
          );
        }
        const res = yield* toggleTrigger(deps.db, triggerId, input.enabled);
        if (!res.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: res.error, code: res.code }),
          );
        }
        notifyMutated(deps, "autonomics", "trigger-toggle", res.trigger.id);
        return { trigger: res.trigger };
      }),
  }),

  defineCortexOp({
    id: "reflex.delete",
    summary: "Delete a trigger rule by ID.",
    effect: "destructive",
    input: DeleteTriggerInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const triggerId = yield* requireTrimmed(input.triggerId, "triggerId");
        const res = yield* deleteTrigger(deps.db, triggerId);
        if (!res.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: res.error, code: res.code }),
          );
        }
        notifyMutated(deps, "autonomics", "trigger-delete", triggerId);
        return { deleted: true, triggerId };
      }),
  }),

  defineCortexOp({
    id: "reflex.simulate",
    summary: "Dry-run simulate a trigger rule against a sample event or recent stimuli without launching a run.",
    effect: "read",
    input: SimulateTriggerInput,
    output: UnknownRecordSchema,
    run: (deps, input) =>
      Effect.gen(function* () {
        const res = yield* simulateTrigger(deps.db, input, deps.inboxOpts);
        if (!res.ok) {
          return yield* Effect.fail(
            new CortexOpError({ message: res.error, code: res.code }),
          );
        }
        return { result: res.result };
      }),
  }),
];
