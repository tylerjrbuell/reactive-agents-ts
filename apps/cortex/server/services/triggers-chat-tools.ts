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
  type TriggerKind,
  type TriggerMatcherGroup,
} from "./triggers.js";
import { TRIGGER_PRESET_IDS, resolveTriggerPreset, type TriggerPresetId } from "./stimulus/presets.js";
import { scrubStimulusOutput } from "./stimulus/types.js";
import {
  discoverConnectorResources,
  resolveMcpServerRow,
  type ConnectorResourceDiscoveryOptions,
} from "./connector-resource-discovery.js";

/** Chat tool names for multi-trigger management. */
export const TRIGGER_CHAT_TOOL_NAMES = [
  "list_triggers",
  "upsert_trigger",
  "toggle_trigger",
  "simulate_trigger",
  "delete_trigger",
  "list_connector_resources",
  "create_connector_trigger",
] as const;

const optStr = (description: string) => Schema.optional(Schema.String.annotations({ description }));
const optNum = (description: string) => Schema.optional(Schema.Number.annotations({ description }));
const optBool = (description: string) => Schema.optional(Schema.Boolean.annotations({ description }));
const optStrArr = (description: string) => Schema.optional(Schema.Array(Schema.String).annotations({ description }));

const TriggerKindLiteral = Schema.Literal(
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

const TriggerPresetLiteral = Schema.Literal(
  "notion-delta-poll",
  "notion-webhook",
  "github-etag-poll",
  "linear-delta-poll",
  "slack-socket",
  "local-fs-watch",
);

const ListTriggersInput = Schema.Struct({
  autonomicId: optStr("Optional autonomic id to filter triggers."),
});

const UpsertTriggerInput = Schema.Struct({
  id: optStr("Existing trigger id to update, or omit to create a new trigger."),
  autonomicId: Schema.String.annotations({ description: "Target autonomic id that owns this trigger." }),
  name: Schema.String.annotations({ description: "Human-readable trigger name." }),
  kind: TriggerKindLiteral.annotations({
    description: 'Transport kind: schedule, event, webhook, delta_poll, socket, local_watch, condition, manual.',
  }),
  presetId: Schema.optional(
    TriggerPresetLiteral.annotations({
      description: "Preset: notion-delta-poll, notion-webhook, github-etag-poll, linear-delta-poll, slack-socket, local-fs-watch.",
    }),
  ),
  enabled: optBool("Whether the trigger is active (default true)."),
  cron: optStr('5-field cron expression when kind is "schedule" (e.g. "0 9 * * 1-5").'),
  timezone: optStr("Optional IANA timezone for schedule triggers."),
  quietHoursStart: optStr('Optional quiet hours start "HH:MM" (UTC).'),
  quietHoursEnd: optStr('Optional quiet hours end "HH:MM" (UTC).'),
  eventName: optStr('Event name or wildcard when kind is "event" (e.g. "github.pr.opened", "github.pr.*").'),
  pollUrl: optStr('Target HTTP/GraphQL URL when kind is "delta_poll" (or overriding a poll preset).'),
  pollMethod: Schema.optional(Schema.Literal("GET", "POST").annotations({ description: 'HTTP method for delta_poll: "GET" or "POST".' })),
  authSecretRef: optStr("Secret key ref name (never raw secret) for delta_poll or socket auth."),
  intervalSec: optNum("Polling interval in seconds for delta_poll (default 60)."),
  itemsPath: optStr('Dot-path to items array in delta_poll response (e.g. "results" or "").'),
  itemIdPath: optStr('Dot-path to item id in delta_poll (default "id").'),
  updatedAtPath: optStr('Dot-path to updated timestamp in delta_poll (e.g. "last_edited_time").'),
  etagHeader: optStr('Optional conditional header name (e.g. "If-None-Match").'),
  webhookSecretRef: optStr("Secret key ref name (never raw secret) for webhook HMAC verification."),
  webhookSignatureHeader: optStr('HMAC signature header name (e.g. "x-hub-signature-256", "x-notion-signature").'),
  webhookChallengeField: optStr('Optional handshake challenge field (e.g. "verification_token").'),
  socketUrl: optStr("Direct wss:// or SSE URL when kind is socket."),
  socketHandshakeUrl: optStr("Optional HTTP handshake URL returning a dynamic wss:// URL."),
  socketAckTemplate: optStr('Optional JSON ack template (e.g. \'{"envelope_id":"{{envelope_id}}"}\').'),
  socketEventPath: optStr('Optional dot-path to extract event payload (e.g. "payload.event").'),
  watchPaths: optStrArr("Local filesystem paths to watch when kind is local_watch."),
  watchGlob: optStr('Optional glob filter for local_watch (e.g. "**/*.md").'),
  watchDebounceMs: optNum("Debounce window in ms for local_watch (default 300)."),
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
    TriggerKindLiteral.annotations({
      description: "Draft trigger kind when triggerId is omitted.",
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

const ListConnectorResourcesInput = Schema.Struct({
  server: Schema.String.annotations({ description: 'Enabled MCP server id or name (e.g. "notion", "slack", "github", or custom server name).' }),
  kind: optStr('Optional resource kind filter (e.g. "database", "page", "channel", "repository", "team").'),
  query: optStr("Optional case-insensitive substring filter on resource label or id."),
  refresh: optBool("Bypass the 60s discovery cache and query the MCP server live."),
});

const CreateConnectorTriggerInput = Schema.Struct({
  autonomicId: Schema.String.annotations({ description: "Target autonomic id that owns this trigger." }),
  server: Schema.String.annotations({ description: 'Enabled MCP server id or name (e.g. "notion", "slack", "github", or custom server name).' }),
  name: Schema.String.annotations({ description: "Human-readable trigger name." }),
  toolName: Schema.String.annotations({ description: "Read-only MCP tool name to poll on schedule (from list_connector_resources watchableTools)." }),
  resourceId: optStr("Optional discovered resource id (e.g. Notion database id, Slack channel id, GitHub repo)."),
  resourceLabel: optStr("Optional human-readable label for the selected resource."),
  resourceKind: optStr("Optional resource kind (e.g. database, channel, repository)."),
  resourceArgKey: optStr("Optional MCP tool argument key to bind resourceId into (e.g. database_id, channel_id)."),
  toolArgsJson: optStr("Optional JSON object of additional read-only MCP tool arguments."),
  watchMode: optStr('Optional watch mode label (e.g. "updates", "new_items", "mentions").'),
  intervalSec: optNum("Polling interval in seconds (default 60)."),
  itemsPath: optStr('Optional dot-path to items array in MCP tool response (e.g. "results", "messages").'),
  itemIdPath: optStr('Optional dot-path to item id (default "id").'),
  updatedAtPath: optStr('Optional dot-path to updated timestamp (e.g. "last_edited_time", "ts", "updated_at").'),
  eventName: optStr('Optional stimulus event name (e.g. "notion.database.updated").'),
  coalesceWindowMs: optNum("Optional burst coalesce window in milliseconds."),
  maxConsecutiveFailures: optNum("Optional consecutive failure threshold for circuit breaker (default 3)."),
  promptTemplate: optStr("Optional prompt template with {{event.name}}, {{event.payload.*}}, {{trigger.name}}, {{now}}."),
  enabled: optBool("Whether the trigger starts enabled (default true)."),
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
  kind: ["mcp_poll", "schedule", "event", "webhook", "delta_poll", "socket", "local_watch", "condition", "manual"],
  presetId: [...TRIGGER_PRESET_IDS],
  pollMethod: ["GET", "POST"],
  conditionMetric: ["failure_rate", "spend_usd", "stale_wait_minutes", "consecutive_failures"],
};

function withEnumHints(tool: DefinedTool): DefinedTool {
  return {
    ...tool,
    definition: {
      ...tool.definition,
      parameters: tool.definition.parameters.map((p) => {
        const hint = ENUM_HINTS[p.name];
        const next = p.type === "array" && !p.items ? { ...p, items: { type: "string" } } : p;
        return hint && !next.enum ? { ...next, enum: [...hint] } : next;
      }),
    },
  };
}

/** Build the `Effect.Schema`-validated Cortex Chat tools for multi-trigger & connector trigger management. */
export function makeTriggersChatTools(deps: {
  readonly db: AutonomicsDb;
  readonly inboxOpts?: BotInboxOptions | undefined;
  readonly discoveryOpts?: ConnectorResourceDiscoveryOptions | undefined;
  readonly onMutated?: ((event: { readonly action: "create" | "update" | "delete" | "run"; readonly id: string }) => void) | undefined;
}): readonly DefinedTool[] {
  const { db, inboxOpts, discoveryOpts, onMutated } = deps;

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

      const preset = args.presetId
        ? resolveTriggerPreset(args.presetId as TriggerPresetId, {
            ...(args.pollUrl ? { url: args.pollUrl } : args.socketUrl ? { url: args.socketUrl } : {}),
            ...(args.authSecretRef ? { authSecretRef: args.authSecretRef } : {}),
            ...(args.webhookSecretRef ? { secretRef: args.webhookSecretRef } : {}),
            ...(args.intervalSec !== undefined ? { intervalSec: args.intervalSec } : {}),
            ...(args.watchPaths ? { paths: args.watchPaths } : {}),
            ...(args.watchGlob ? { glob: args.watchGlob } : {}),
          })
        : undefined;

      const resolvedKind: TriggerKind = preset?.kind ?? args.kind;
      const baseConfig: TriggerConfig = preset?.config ?? {};
      const config: TriggerConfig = {
        ...baseConfig,
        ...(args.cron !== undefined ? { cron: args.cron } : {}),
        ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
        ...(args.quietHoursStart !== undefined ? { quietHoursStart: args.quietHoursStart } : {}),
        ...(args.quietHoursEnd !== undefined ? { quietHoursEnd: args.quietHoursEnd } : {}),
        ...(args.eventName !== undefined ? { eventName: args.eventName } : {}),
        ...(args.conditionMetric !== undefined ? { conditionMetric: args.conditionMetric } : {}),
        ...(args.conditionThreshold !== undefined ? { conditionThreshold: args.conditionThreshold } : {}),
        ...(resolvedKind === "delta_poll"
          ? {
              deltaPoll: {
                ...(baseConfig.deltaPoll ?? { url: "" }),
                ...(args.pollUrl !== undefined ? { url: args.pollUrl } : {}),
                ...(args.pollMethod !== undefined ? { method: args.pollMethod } : {}),
                ...(args.authSecretRef !== undefined ? { authSecretRef: args.authSecretRef } : {}),
                ...(args.intervalSec !== undefined ? { intervalSec: args.intervalSec } : {}),
                ...(args.itemsPath !== undefined ? { itemsPath: args.itemsPath } : {}),
                ...(args.itemIdPath !== undefined ? { itemIdPath: args.itemIdPath } : {}),
                ...(args.updatedAtPath !== undefined ? { updatedAtPath: args.updatedAtPath } : {}),
                ...(args.etagHeader !== undefined ? { etagHeader: args.etagHeader } : {}),
              },
            }
          : {}),
        ...(resolvedKind === "webhook" && (baseConfig.webhook || args.webhookSecretRef || args.webhookSignatureHeader || args.webhookChallengeField)
          ? {
              webhook: {
                ...(baseConfig.webhook ?? {}),
                ...(args.webhookSecretRef !== undefined ? { secretRef: args.webhookSecretRef } : {}),
                ...(args.webhookSignatureHeader !== undefined ? { signatureHeader: args.webhookSignatureHeader } : {}),
                ...(args.webhookChallengeField !== undefined ? { challengeField: args.webhookChallengeField } : {}),
              },
            }
          : {}),
        ...(resolvedKind === "socket"
          ? {
              socket: {
                ...(baseConfig.socket ?? {}),
                ...(args.socketUrl !== undefined ? { connectUrl: args.socketUrl } : {}),
                ...(args.socketHandshakeUrl !== undefined ? { handshakeUrl: args.socketHandshakeUrl } : {}),
                ...(args.authSecretRef !== undefined ? { authSecretRef: args.authSecretRef } : {}),
                ...(args.socketAckTemplate !== undefined ? { ackTemplate: args.socketAckTemplate } : {}),
                ...(args.socketEventPath !== undefined ? { eventPath: args.socketEventPath } : {}),
              },
            }
          : {}),
        ...(resolvedKind === "local_watch"
          ? {
              localWatch: {
                ...(baseConfig.localWatch ?? { paths: ["."] }),
                ...(args.watchPaths !== undefined ? { paths: [...args.watchPaths] } : {}),
                ...(args.watchGlob !== undefined ? { glob: args.watchGlob } : {}),
                ...(args.watchDebounceMs !== undefined ? { debounceMs: args.watchDebounceMs } : {}),
              },
            }
          : {}),
      };
      const flowControl: TriggerFlowControl = {
        ...(args.cooldownSeconds !== undefined ? { cooldownSeconds: args.cooldownSeconds } : {}),
        ...(args.dedupeKeyTemplate !== undefined ? { dedupeKeyTemplate: args.dedupeKeyTemplate } : {}),
        ...(args.debounceSeconds !== undefined ? { debounceSeconds: args.debounceSeconds } : {}),
        ...(args.rateLimitPerHour !== undefined ? { rateLimitPerHour: args.rateLimitPerHour } : {}),
      };
      const matchers = parsedMatchers.value as TriggerMatcherGroup | undefined;
      const promptTemplate = args.promptTemplate ?? preset?.defaultPromptTemplate;

      const existing = args.id ? await Effect.runPromise(getTrigger(db, args.id)) : null;
      const res = existing
        ? await Effect.runPromise(
            updateTrigger(db, existing.id, {
              name: args.name,
              kind: resolvedKind,
              ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
              config,
              ...(matchers !== undefined ? { matchers } : {}),
              flowControl,
              ...(promptTemplate !== undefined ? { promptTemplate } : {}),
            }),
          )
        : await Effect.runPromise(
            createTrigger(db, {
              ...(args.id ? { id: args.id } : {}),
              autonomicId: args.autonomicId,
              name: args.name,
              kind: resolvedKind,
              ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
              config,
              ...(matchers !== undefined ? { matchers } : {}),
              flowControl,
              ...(promptTemplate !== undefined ? { promptTemplate } : {}),
            }),
          );

      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      const action = existing ? "update" : "create";
      emitResourceChanged("autonomics", existing ? "trigger-update" : "trigger-create", res.trigger.id);
      onMutated?.({ action, id: res.trigger.autonomicId });
      return JSON.stringify(scrubStimulusOutput({ ok: true, trigger: res.trigger }));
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
    destructive: true,
    handler: async (args) => {
      const res = await Effect.runPromise(deleteTrigger(db, args.triggerId));
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      emitResourceChanged("autonomics", "trigger-delete", res.id);
      onMutated?.({ action: "delete", id: res.autonomicId });
      return JSON.stringify({ deleted: true, id: res.id, autonomicId: res.autonomicId });
    },
  });

  const listConnectorResourcesTool = defineTool({
    name: "list_connector_resources",
    description:
      "Discover live resources (Notion databases/pages, Slack channels/users, GitHub repos, Linear teams, or auto-discovered custom MCP resources) and watchable read-only tools for an enabled MCP connector.",
    input: ListConnectorResourcesInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const res = await Effect.runPromise(
        discoverConnectorResources(
          db,
          {
            serverIdOrName: args.server,
            ...(args.kind ? { kind: args.kind } : {}),
            ...(args.query ? { query: args.query } : {}),
            ...(args.refresh !== undefined ? { refresh: args.refresh } : {}),
          },
          discoveryOpts,
        ),
      );
      return JSON.stringify(scrubStimulusOutput(res));
    },
  });

  const createConnectorTriggerTool = defineTool({
    name: "create_connector_trigger",
    description:
      "Create a zero-webhook, zero-token MCP connector trigger (mcp_poll) for an autonomic using an already-authenticated MCP server and discovered resource.",
    input: CreateConnectorTriggerInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const parsedArgs = parseJsonObj(args.toolArgsJson, "toolArgsJson");
      if (!parsedArgs.ok) return parsedArgs.error;

      const serverRow = resolveMcpServerRow(db, args.server);
      if (!serverRow) return `error: [not-found] MCP connector "${args.server}" not found.`;
      if (serverRow.enabled === 0) {
        return `error: [disabled] MCP connector "${serverRow.name}" is disabled.`;
      }

      const toolArgs: Record<string, unknown> = { ...(parsedArgs.value ?? {}) };
      if (args.resourceId && args.resourceArgKey && toolArgs[args.resourceArgKey] === undefined) {
        toolArgs[args.resourceArgKey] = args.resourceId;
      }

      const res = await Effect.runPromise(
        createTrigger(db, {
          autonomicId: args.autonomicId,
          name: args.name,
          kind: "mcp_poll",
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
          config: {
            mcpPoll: {
              serverId: serverRow.server_id,
              serverName: serverRow.name,
              toolName: args.toolName,
              ...(Object.keys(toolArgs).length > 0 ? { toolArgs } : {}),
              ...(args.resourceId ? { resourceId: args.resourceId } : {}),
              ...(args.resourceLabel ? { resourceLabel: args.resourceLabel } : {}),
              ...(args.resourceKind ? { resourceKind: args.resourceKind } : {}),
              ...(args.watchMode ? { watchMode: args.watchMode } : {}),
              ...(args.itemsPath !== undefined ? { itemsPath: args.itemsPath } : {}),
              ...(args.itemIdPath ? { itemIdPath: args.itemIdPath } : {}),
              ...(args.updatedAtPath ? { updatedAtPath: args.updatedAtPath } : {}),
              intervalSec: args.intervalSec ?? 60,
              ...(args.eventName ? { eventName: args.eventName } : {}),
              ...(args.coalesceWindowMs !== undefined ? { coalesceWindowMs: args.coalesceWindowMs } : {}),
              ...(args.maxConsecutiveFailures !== undefined ? { maxConsecutiveFailures: args.maxConsecutiveFailures } : {}),
            },
          },
          ...(args.promptTemplate !== undefined
            ? { promptTemplate: args.promptTemplate }
            : {
                promptTemplate: `Review update from ${serverRow.name}${args.resourceLabel ? ` (${args.resourceLabel})` : ""}: {{event.name}} — {{event.payload.id}}`,
              }),
        }),
      );
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      emitResourceChanged("autonomics", "trigger-create", res.trigger.id);
      onMutated?.({ action: "create", id: res.trigger.autonomicId });
      return JSON.stringify(scrubStimulusOutput({ ok: true, trigger: res.trigger }));
    },
  });

  return [
    listTool,
    withEnumHints(upsertTool),
    toggleTool,
    withEnumHints(simulateTool),
    deleteTool,
    listConnectorResourcesTool,
    createConnectorTriggerTool,
  ];
}
