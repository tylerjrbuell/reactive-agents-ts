/**
 * Flat `Effect.Schema` Cortex Chat tools for multi-trigger management.
 * Delegates 100% to `services/triggers.ts` (single shared backend resource).
 *
 * Tools:
 * - `list_triggers` (read-only)
 * - `upsert_trigger` (create or update)
 * - `toggle_trigger` (enable/pause)
 * - `simulate_trigger` (0-token dry-run)
 * - `delete_trigger` (approval-gated, riskLevel: "high")
 */
import { Effect, Schema } from "effect";
import { defineTool, type DefinedTool } from "@reactive-agents/tools";
import type { AutonomicsDb } from "./autonomics.js";
import type { BotInboxOptions } from "./bot-inbox.js";
import { emitResourceChanged } from "./resource-events.js";
import {
  createTrigger,
  deleteTrigger,
  getTrigger,
  listTriggers,
  simulateTrigger,
  toggleTrigger,
  updateTrigger,
  type TriggerConfig,
  type TriggerFlowControl,
  type TriggerMatcherGroup,
} from "./triggers.js";

/** Chat tool names for multi-trigger management. */
export const TRIGGER_CHAT_TOOL_NAMES = [
  "list_triggers",
  "upsert_trigger",
  "toggle_trigger",
  "simulate_trigger",
  "delete_trigger",
] as const;

const optStr = (description: string) => Schema.optional(Schema.String.annotations({ description }));
const optNum = (description: string) => Schema.optional(Schema.Number.annotations({ description }));
const optBool = (description: string) => Schema.optional(Schema.Boolean.annotations({ description }));

const ListTriggersInput = Schema.Struct({
  autonomicId: optStr("Optional autonomic id to filter triggers."),
});

const UpsertTriggerInput = Schema.Struct({
  id: optStr("Existing trigger id to update, or omit to create a new trigger."),
  autonomicId: Schema.String.annotations({ description: "Target autonomic id that owns this trigger." }),
  name: Schema.String.annotations({ description: "Human-readable trigger name." }),
  kind: Schema.Literal("schedule", "event", "webhook", "condition", "manual").annotations({
    description: 'Trigger kind: "schedule", "event", "webhook", "condition", or "manual".',
  }),
  enabled: optBool("Whether the trigger is active (default true)."),
  cron: optStr('5-field cron expression when kind is "schedule" (e.g. "0 9 * * 1-5").'),
  timezone: optStr("Optional IANA timezone for schedule triggers."),
  quietHoursStart: optStr('Optional quiet hours start "HH:MM" (UTC).'),
  quietHoursEnd: optStr('Optional quiet hours end "HH:MM" (UTC).'),
  eventName: optStr('Event name or wildcard when kind is "event" (e.g. "github.pr.opened", "github.pr.*").'),
  conditionMetric: Schema.optional(
    Schema.Literal("failure_rate", "spend_usd", "stale_wait_minutes", "consecutive_failures").annotations({
      description: 'Metric for condition triggers: "failure_rate", "spend_usd", "stale_wait_minutes", or "consecutive_failures".',
    }),
  ),
  conditionThreshold: optNum("Numeric threshold for condition triggers."),
  matchersJson: optStr('Optional JSON matcher group: {"logic":"and"|"or","conditions":[{"field","op","value"}]}.'),
  cooldownSeconds: optNum("Optional cooldown window in seconds between firings."),
  dedupeKeyTemplate: optStr('Optional dedupe key template (e.g. "pr-{{event.payload.number}}").'),
  debounceSeconds: optNum("Optional debounce window in seconds."),
  rateLimitPerHour: optNum("Optional maximum runs per hour."),
  promptTemplate: optStr("Optional prompt template with {{event.name}}, {{event.payload.*}}, {{trigger.name}}, {{now}}."),
});

const ToggleTriggerInput = Schema.Struct({
  triggerId: Schema.String.annotations({ description: "Trigger id to enable or pause." }),
  enabled: Schema.Boolean.annotations({ description: "Set true to enable or false to pause." }),
});

const SimulateTriggerToolInput = Schema.Struct({
  triggerId: optStr("Saved trigger id to test-fire with zero tokens."),
  autonomicId: optStr("Autonomic id when simulating an unsaved draft rule."),
  name: optStr("Draft trigger name when triggerId is omitted."),
  kind: Schema.optional(
    Schema.Literal("schedule", "event", "webhook", "condition", "manual").annotations({
      description: 'Draft trigger kind when triggerId is omitted.',
    }),
  ),
  eventName: optStr("Draft event pattern when kind is event."),
  matchersJson: optStr("Optional JSON matcher group for draft simulation."),
  promptTemplate: optStr("Optional prompt template for draft simulation."),
  sampleEventName: optStr("Sample event name to test against."),
  samplePayloadJson: optStr("Optional JSON object sample payload to test matchers and prompt interpolation."),
  includeRecorded: optBool("Also replay recorded StimulusPipeline evaluations (default false)."),
});

const DeleteTriggerInput = Schema.Struct({
  triggerId: Schema.String.annotations({ description: "Trigger id to delete permanently (requires user approval)." }),
});

function parseJsonObj(
  raw: string | undefined,
  field: string,
): { readonly ok: true; readonly value: Record<string, unknown> | undefined } | { readonly ok: false; readonly error: string } {
  if (raw === undefined || raw.trim() === "") return { ok: true, value: undefined };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: `error: ${field} must be a JSON object.` };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `error: invalid JSON in ${field}: ${String(err)}` };
  }
}

const ENUM_HINTS: Readonly<Record<string, string[]>> = {
  kind: ["schedule", "event", "webhook", "condition", "manual"],
  conditionMetric: ["failure_rate", "spend_usd", "stale_wait_minutes", "consecutive_failures"],
};

function withEnumHints(tool: DefinedTool): DefinedTool {
  return {
    ...tool,
    definition: {
      ...tool.definition,
      parameters: tool.definition.parameters.map((p) => {
        const hint = ENUM_HINTS[p.name];
        return hint && !p.enum ? { ...p, enum: [...hint] } : p;
      }),
    },
  };
}

/** Build the 5 `Effect.Schema`-validated Cortex Chat tools for multi-trigger management. */
export function makeTriggersChatTools(deps: {
  readonly db: AutonomicsDb;
  readonly inboxOpts?: BotInboxOptions | undefined;
  readonly onMutated?: ((event: { readonly action: "create" | "update" | "delete" | "run"; readonly id: string }) => void) | undefined;
}): readonly DefinedTool[] {
  const { db, inboxOpts, onMutated } = deps;

  const listTool = defineTool({
    name: "list_triggers",
    description: "List triggers for all autonomics or one autonomicId, including firing counts and flow control.",
    input: ListTriggersInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const triggers = await Effect.runPromise(
        listTriggers(db, args.autonomicId ? { autonomicId: args.autonomicId } : {}),
      );
      return JSON.stringify({ triggers });
    },
  });

  const upsertTool = defineTool({
    name: "upsert_trigger",
    description: "Create or update a trigger rule (schedule, event, webhook, condition, or manual) for an autonomic.",
    input: UpsertTriggerInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const parsedMatchers = parseJsonObj(args.matchersJson, "matchersJson");
      if (!parsedMatchers.ok) return parsedMatchers.error;

      const config: TriggerConfig = {
        ...(args.cron !== undefined ? { cron: args.cron } : {}),
        ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
        ...(args.quietHoursStart !== undefined ? { quietHoursStart: args.quietHoursStart } : {}),
        ...(args.quietHoursEnd !== undefined ? { quietHoursEnd: args.quietHoursEnd } : {}),
        ...(args.eventName !== undefined ? { eventName: args.eventName } : {}),
        ...(args.conditionMetric !== undefined ? { conditionMetric: args.conditionMetric } : {}),
        ...(args.conditionThreshold !== undefined ? { conditionThreshold: args.conditionThreshold } : {}),
      };
      const flowControl: TriggerFlowControl = {
        ...(args.cooldownSeconds !== undefined ? { cooldownSeconds: args.cooldownSeconds } : {}),
        ...(args.dedupeKeyTemplate !== undefined ? { dedupeKeyTemplate: args.dedupeKeyTemplate } : {}),
        ...(args.debounceSeconds !== undefined ? { debounceSeconds: args.debounceSeconds } : {}),
        ...(args.rateLimitPerHour !== undefined ? { rateLimitPerHour: args.rateLimitPerHour } : {}),
      };
      const matchers = parsedMatchers.value as TriggerMatcherGroup | undefined;

      const existing = args.id ? await Effect.runPromise(getTrigger(db, args.id)) : null;
      const res = existing
        ? await Effect.runPromise(
            updateTrigger(db, existing.id, {
              name: args.name,
              kind: args.kind,
              ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
              config,
              ...(matchers !== undefined ? { matchers } : {}),
              flowControl,
              ...(args.promptTemplate !== undefined ? { promptTemplate: args.promptTemplate } : {}),
            }),
          )
        : await Effect.runPromise(
            createTrigger(db, {
              ...(args.id ? { id: args.id } : {}),
              autonomicId: args.autonomicId,
              name: args.name,
              kind: args.kind,
              ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
              config,
              ...(matchers !== undefined ? { matchers } : {}),
              flowControl,
              ...(args.promptTemplate !== undefined ? { promptTemplate: args.promptTemplate } : {}),
            }),
          );

      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      const action = existing ? "update" : "create";
      emitResourceChanged("autonomics", existing ? "trigger-update" : "trigger-create", res.trigger.id);
      onMutated?.({ action, id: res.trigger.autonomicId });
      return JSON.stringify({ ok: true, trigger: res.trigger });
    },
  });

  const toggleTool = defineTool({
    name: "toggle_trigger",
    description: "Enable or pause an existing trigger by triggerId.",
    input: ToggleTriggerInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const res = await Effect.runPromise(toggleTrigger(db, args.triggerId, args.enabled));
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      emitResourceChanged("autonomics", "trigger-toggle", res.trigger.id);
      onMutated?.({ action: "update", id: res.trigger.autonomicId });
      return JSON.stringify({ ok: true, trigger: res.trigger });
    },
  });

  const simulateTool = defineTool({
    name: "simulate_trigger",
    description: "Zero-token Test-Fire dry-run of a saved or draft trigger rule against a sample JSON event payload.",
    input: SimulateTriggerToolInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const samplePayload = parseJsonObj(args.samplePayloadJson, "samplePayloadJson");
      if (!samplePayload.ok) return samplePayload.error;
      const matchersParsed = parseJsonObj(args.matchersJson, "matchersJson");
      if (!matchersParsed.ok) return matchersParsed.error;

      const res = await Effect.runPromise(
        simulateTrigger(
          db,
          {
            ...(args.triggerId ? { triggerId: args.triggerId } : {}),
            ...(!args.triggerId && args.kind
              ? {
                  draft: {
                    autonomicId: args.autonomicId ?? "autonomic",
                    name: args.name ?? "Draft trigger",
                    kind: args.kind,
                    config: args.eventName ? { eventName: args.eventName } : {},
                    ...(matchersParsed.value ? { matchers: matchersParsed.value as TriggerMatcherGroup } : {}),
                    ...(args.promptTemplate ? { promptTemplate: args.promptTemplate } : {}),
                  },
                }
              : {}),
            sampleEvent: {
              ...(args.sampleEventName ? { name: args.sampleEventName } : {}),
              ...(samplePayload.value ? { payload: samplePayload.value } : {}),
            },
            ...(args.includeRecorded !== undefined ? { includeRecorded: args.includeRecorded } : {}),
          },
          inboxOpts ?? { db },
        ),
      );
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      return JSON.stringify(res.result);
    },
  });

  const deleteTool = defineTool({
    name: "delete_trigger",
    description: "Permanently delete a trigger rule by triggerId. Always requires explicit user approval.",
    input: DeleteTriggerInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    handler: async (args) => {
      const res = await Effect.runPromise(deleteTrigger(db, args.triggerId));
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      emitResourceChanged("autonomics", "trigger-delete", res.id);
      onMutated?.({ action: "delete", id: res.autonomicId });
      return JSON.stringify({ deleted: true, id: res.id, autonomicId: res.autonomicId });
    },
  });

  return [
    listTool,
    withEnumHints(upsertTool),
    toggleTool,
    withEnumHints(simulateTool),
    deleteTool,
  ];
}
