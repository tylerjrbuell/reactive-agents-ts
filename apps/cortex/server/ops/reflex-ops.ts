/**
 * `reflex.*` Cortex operations (Reflex = zero-token stimulus-driven trigger bound to an Autonomic).
 * Delegates directly to `services/triggers.ts`.
 */
import { Effect, Schema } from "effect";
import {
  EVENT_CATALOG,
  createTrigger,
  deleteTrigger,
  getTrigger,
  listTriggerFirings,
  listTriggers,
  simulateTrigger,
  toggleTrigger,
  updateTrigger,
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
    description: "Trigger kind: manual, cron, event, webhook, delta_poll, or mcp_poll.",
  }),
  enabled: optBool("Whether enabled (default true)."),
  config: optObj("Kind-specific trigger configuration."),
  matchers: optObj("Optional matcher group."),
  flowControl: optObj("Optional flow control settings."),
  promptTemplate: optStr("Optional prompt template."),
});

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
    run: (deps, input) =>
      Effect.gen(function* () {
        const res = yield* createTrigger(deps.db, input);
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
