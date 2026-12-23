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
  TriggerMatcherGroupSchema,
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
import { TRIGGER_PRESET_IDS, expandReflexRecipe } from "../services/stimulus/presets.js";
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
  name: optStr("Trigger name (required unless recipeId supplies a default name)."),
  kind: optStr(
    "Trigger kind: schedule, event, webhook, delta_poll (or http_poll), mcp_poll, local_watch (or file_watch), socket, condition (or metric), or manual (use schedule, not cron). Optional when recipeId is provided.",
  ),
  recipeId: optStr(
    `Optional data-driven recipe ID (${TRIGGER_PRESET_IDS.join(", ")}) that expands into editable generic Source + Filter + Gate primitives.`,
  ),
  enabled: optBool("Whether enabled (default true)."),
  config: optObj(
    "Kind-specific and composable trigger configuration: schedule needs cron (5-field) or intervalSeconds; event needs eventName or correlate; webhook optional webhookPath/webhook; delta_poll needs deltaPoll.url; mcp_poll needs mcpPoll.serverId and mcpPoll.toolName; local_watch needs localWatch.paths; socket needs socket.connectUrl or socket.handshakeUrl; condition needs conditionMetric and conditionThreshold; optional correlate (mode, events, windowSeconds, joinKeyPath) and emit (eventName, payloadMap, stopAfterEmit).",
  ),
  eventName: optStr("Shorthand for config.eventName on event triggers (folded into config)."),
  cron: optStr("Shorthand for config.cron on schedule triggers (folded into config)."),
  intervalSeconds: optNum("Shorthand for config.intervalSeconds on schedule triggers (folded into config)."),
  correlate: optObj("Shorthand for config.correlate windowed join rule (folded into config)."),
  emit: optObj("Shorthand for config.emit derived event fan-out rule (folded into config)."),
  catchUp: optObj("Shorthand for config.catchUp missed-run policy (mode, graceMs, maxFires)."),
  runContext: optStr("Shorthand for config.runContext (new-thread, home-chat, or reuse-thread)."),
  modelOverride: optObj("Shorthand for config.modelOverride (provider, model)."),
  effortOverride: optStr("Shorthand for config.effortOverride (low, medium, high, max)."),
  workspaceOverride: optStr("Shorthand for config.workspaceOverride path."),
  delivery: optObj("Shorthand for config.delivery (target, letAutonomicReact, targetBotId)."),
  precheckCommand: optStr("Shorthand for flowControl.precheckCommand (zero-token shell gate)."),
  precheckTimeoutMs: optNum("Shorthand for flowControl.precheckTimeoutMs in milliseconds."),
  matchers: optObj("Optional composable matcher group (logic: all|any|not|and|or, conditions, optional nested groups)."),
  flowControl: optObj("Optional zero-token flow control settings (cooldownSeconds, dedupeKeyTemplate, debounceSeconds, rateLimitPerHour, precheckCommand)."),
  promptTemplate: optStr("Optional prompt template."),
});

type CreateTriggerOpInput = Schema.Schema.Type<typeof CreateTriggerInput>;

const KIND_ALIASES: Readonly<Record<string, TriggerKind>> = {
  http_poll: "delta_poll",
  file_watch: "local_watch",
  metric: "condition",
};

function normalizeKindAlias(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  return KIND_ALIASES[trimmed] ?? trimmed;
}

/** Expand optional `recipeId` and fold top-level shorthands into `config` / `kind` / `name`. */
function normalizeReflexCreateInput(input: CreateTriggerOpInput): Record<string, unknown> {
  const recipe =
    typeof input.recipeId === "string" && input.recipeId.trim() !== ""
      ? expandReflexRecipe(input.recipeId.trim())
      : null;

  const recipeConfig: Record<string, unknown> = recipe ? { ...recipe.config } : {};
  const callerConfig: Record<string, unknown> =
    input.config && typeof input.config === "object" && !Array.isArray(input.config)
      ? { ...input.config }
      : {};

  // Deep-merge transport sub-objects when overriding a recipe
  const mergedConfig: Record<string, unknown> = { ...recipeConfig, ...callerConfig };
  for (const transportKey of ["deltaPoll", "webhook", "socket", "localWatch"] as const) {
    const rVal = recipeConfig[transportKey];
    const cVal = callerConfig[transportKey];
    if (
      rVal &&
      cVal &&
      typeof rVal === "object" &&
      typeof cVal === "object" &&
      !Array.isArray(rVal) &&
      !Array.isArray(cVal)
    ) {
      mergedConfig[transportKey] = {
        ...(rVal as Record<string, unknown>),
        ...(cVal as Record<string, unknown>),
      };
    }
  }

  if (typeof input.eventName === "string" && input.eventName.trim() !== "" && mergedConfig.eventName === undefined) {
    mergedConfig.eventName = input.eventName.trim();
  }
  if (typeof input.cron === "string" && input.cron.trim() !== "" && mergedConfig.cron === undefined) {
    mergedConfig.cron = input.cron.trim();
  }
  if (typeof input.intervalSeconds === "number" && mergedConfig.intervalSeconds === undefined) {
    mergedConfig.intervalSeconds = input.intervalSeconds;
  }
  if (input.correlate && typeof input.correlate === "object" && !Array.isArray(input.correlate) && mergedConfig.correlate === undefined) {
    mergedConfig.correlate = input.correlate;
  }
  if (input.emit && typeof input.emit === "object" && !Array.isArray(input.emit) && mergedConfig.emit === undefined) {
    mergedConfig.emit = input.emit;
  }
  if (input.catchUp && typeof input.catchUp === "object" && !Array.isArray(input.catchUp) && mergedConfig.catchUp === undefined) {
    mergedConfig.catchUp = input.catchUp;
  }
  if (typeof input.runContext === "string" && input.runContext.trim() !== "" && mergedConfig.runContext === undefined) {
    mergedConfig.runContext = input.runContext.trim();
  }
  if (input.modelOverride && typeof input.modelOverride === "object" && !Array.isArray(input.modelOverride) && mergedConfig.modelOverride === undefined) {
    mergedConfig.modelOverride = input.modelOverride;
  }
  if (typeof input.effortOverride === "string" && input.effortOverride.trim() !== "" && mergedConfig.effortOverride === undefined) {
    mergedConfig.effortOverride = input.effortOverride.trim();
  }
  if (typeof input.workspaceOverride === "string" && input.workspaceOverride.trim() !== "" && mergedConfig.workspaceOverride === undefined) {
    mergedConfig.workspaceOverride = input.workspaceOverride.trim();
  }
  if (input.delivery && typeof input.delivery === "object" && !Array.isArray(input.delivery) && mergedConfig.delivery === undefined) {
    mergedConfig.delivery = input.delivery;
  }

  const normalizedKind = normalizeKindAlias(input.kind) || recipe?.kind || "";
  const normalizedName =
    typeof input.name === "string" && input.name.trim() !== ""
      ? input.name.trim()
      : (recipe?.name ?? "");

  const mergedMatchers = input.matchers ?? recipe?.matchers;
  const hasPrecheckShorthand =
    (typeof input.precheckCommand === "string" && input.precheckCommand.trim() !== "") ||
    typeof input.precheckTimeoutMs === "number";
  const mergedFlowControl =
    recipe?.flowControl || input.flowControl || hasPrecheckShorthand
      ? {
          ...(recipe?.flowControl ?? {}),
          ...(input.flowControl && typeof input.flowControl === "object" && !Array.isArray(input.flowControl)
            ? input.flowControl
            : {}),
          ...(typeof input.precheckCommand === "string" && input.precheckCommand.trim() !== ""
            ? { precheckEnabled: true, precheckCommand: input.precheckCommand.trim() }
            : {}),
          ...(typeof input.precheckTimeoutMs === "number" ? { precheckTimeoutMs: input.precheckTimeoutMs } : {}),
        }
      : undefined;
  const normalizedPrompt =
    typeof input.promptTemplate === "string" ? input.promptTemplate : (recipe?.promptTemplate ?? undefined);

  const {
    eventName: _e,
    cron: _c,
    intervalSeconds: _i,
    correlate: _corr,
    emit: _em,
    catchUp: _cu,
    runContext: _rc,
    modelOverride: _mo,
    effortOverride: _eo,
    workspaceOverride: _wo,
    delivery: _dl,
    precheckCommand: _pc,
    precheckTimeoutMs: _pt,
    recipeId: _r,
    ...rest
  } = input;

  return {
    ...rest,
    name: normalizedName,
    kind: normalizedKind,
    config: mergedConfig,
    ...(mergedMatchers !== undefined ? { matchers: mergedMatchers } : {}),
    ...(mergedFlowControl !== undefined ? { flowControl: mergedFlowControl } : {}),
    ...(normalizedPrompt !== undefined ? { promptTemplate: normalizedPrompt } : {}),
  };
}

/** Semantic validator for `reflex.create` invoked at both `offer: true` and execute time. */
function validateReflexCreateInput(input: CreateTriggerOpInput): string | undefined {
  if (typeof input.autonomicId !== "string" || input.autonomicId.trim() === "") {
    return 'Missing or invalid "autonomicId" (expected non-empty bot ID).';
  }
  if (typeof input.recipeId === "string" && input.recipeId.trim() !== "") {
    if (!expandReflexRecipe(input.recipeId.trim())) {
      return `Unknown recipeId "${input.recipeId.trim()}". Valid recipes: ${TRIGGER_PRESET_IDS.join(", ")}.`;
    }
  }
  const normalized = normalizeReflexCreateInput(input);
  const name = typeof normalized.name === "string" ? normalized.name.trim() : "";
  if (!name) {
    return 'Missing or invalid "name" (expected non-empty trigger name).';
  }
  const rawKind = typeof input.kind === "string" ? input.kind.trim() : "";
  if (rawKind === "cron") {
    return 'Invalid trigger kind "cron". Use kind "schedule" with config.cron (5-field expression) or config.intervalSeconds.';
  }
  const effectiveKind = typeof normalized.kind === "string" ? normalized.kind : "";
  const kindDecoded = Schema.decodeUnknownEither(TriggerKindSchema)(effectiveKind);
  if (Either.isLeft(kindDecoded)) {
    return `Invalid trigger kind "${rawKind || effectiveKind}". Valid kinds: schedule, event, webhook, delta_poll (http_poll), mcp_poll, local_watch (file_watch), socket, condition (metric), manual.`;
  }
  const kind: TriggerKind = kindDecoded.right;
  const configDecoded = Schema.decodeUnknownEither(TriggerConfigSchema)(normalized.config ?? {});
  if (Either.isLeft(configDecoded)) {
    const issue = ParseResult.ArrayFormatter.formatErrorSync(configDecoded.left)[0];
    const path = issue ? issue.path.map(String).join(".") : "";
    return path ? `Invalid config.${path}: ${issue?.message ?? "invalid value"}` : `Invalid config: ${issue?.message ?? "invalid value"}`;
  }
  const config: TriggerConfig = configDecoded.right;
  if (normalized.matchers !== undefined) {
    const matcherDecoded = Schema.decodeUnknownEither(TriggerMatcherGroupSchema)(normalized.matchers);
    if (Either.isLeft(matcherDecoded)) {
      const issue = ParseResult.ArrayFormatter.formatErrorSync(matcherDecoded.left)[0];
      const path = issue ? issue.path.map(String).join(".") : "";
      return path ? `Invalid matchers.${path}: ${issue?.message ?? "invalid value"}` : "Invalid matchers object.";
    }
  }
  const flowDecoded: Either.Either<TriggerFlowControl, ParseResult.ParseError> =
    normalized.flowControl !== undefined
      ? Schema.decodeUnknownEither(TriggerFlowControlSchema)(normalized.flowControl)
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
