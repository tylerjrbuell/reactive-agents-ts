/**
 * Pure draft state helpers for `TriggerBuilder.svelte`:
 * initialization from an existing `TriggerRecord` or fresh defaults,
 * declarative preset application, validation, and `TriggerUpsertPayload`
 * assembly. Keeps `TriggerBuilder.svelte` compact and testable.
 */
import { cronForPreset, schedulePresetForCron, type SchedulePresetId } from "./autonomics.js";
import { cronProblem } from "./gateway-schedules.js";
import type {
  ConditionMetric,
  EventCatalogItem,
  MatcherLogic,
  MatcherOperator,
  ReflexDeliveryTarget,
  ReflexRunContext,
  TriggerConfig,
  TriggerFlowControl,
  TriggerKind,
  TriggerMatcherCondition,
  TriggerPresetDefinition,
  TriggerRecord,
  TriggerUpsertPayload,
} from "./triggers.js";

export interface DraftCondition {
  field: string;
  op: MatcherOperator;
  valueText: string;
}

export interface TriggerBuilderDraft {
  autonomicId: string;
  name: string;
  kind: TriggerKind;
  selectedPresetId: string;
  enabled: boolean;
  schedulePreset: SchedulePresetId;
  customCron: string;
  timezone: string;
  quietHoursStart: string;
  quietHoursEnd: string;
  eventName: string;
  pollUrl: string;
  pollMethod: "GET" | "POST";
  pollAuthSecretRef: string;
  pollEtagHeader: string;
  pollItemsPath: string;
  pollItemIdPath: string;
  pollUpdatedAtPath: string;
  pollIntervalSec: string;
  pollBodyJson: string;
  pollHeaders: Readonly<Record<string, string>> | undefined;
  mcpServerId: string;
  mcpServerName: string;
  mcpToolName: string;
  mcpToolArgsJson: string;
  mcpResourceId: string;
  mcpResourceLabel: string;
  mcpResourceKind: string;
  mcpWatchMode: string;
  mcpItemsPath: string;
  mcpItemIdPath: string;
  mcpUpdatedAtPath: string;
  mcpIntervalSec: string;
  mcpEventName: string;
  mcpCoalesceWindowMs: string;
  mcpMaxConsecutiveFailures: string;
  socketConnectUrl: string;
  socketHandshakeUrl: string;
  socketAuthSecretRef: string;
  socketAckTemplate: string;
  socketEventPath: string;
  socketEventTypePath: string;
  webhookSecretRef: string;
  webhookSignatureHeader: string;
  webhookHmacAlgorithm: "sha256" | "sha1" | "sha512";
  webhookChallengeField: string;
  webhookEventTypePath: string;
  watchPathsText: string;
  watchGlob: string;
  watchDebounceMs: string;
  conditionMetric: ConditionMetric;
  conditionThreshold: string;
  conditionWindowMinutes: string;
  matcherLogic: MatcherLogic;
  conditions: DraftCondition[];
  cooldownSeconds: string;
  rateLimitPerHour: string;
  dedupeKeyTemplate: string;
  precheckEnabled: boolean;
  precheckCommand: string;
  precheckTimeoutMs: string;
  coalesceWindowMs: string;
  maxConsecutiveFailures: string;
  runContext: ReflexRunContext;
  modelOverrideMode: "inherit" | "override";
  overrideProvider: string;
  overrideModel: string;
  deliveryTarget: ReflexDeliveryTarget;
  letAutonomicReact: boolean;
  promptTemplate: string;
  sampleEventName: string;
  samplePayloadText: string;
}

/** Create a fresh or hydrated `TriggerBuilderDraft`. */
export function createTriggerDraft(params: {
  readonly editing: TriggerRecord | null;
  readonly defaultAutonomicId: string;
  readonly firstAutonomicId: string;
  readonly catalog: readonly EventCatalogItem[];
}): TriggerBuilderDraft {
  const { editing: t, defaultAutonomicId, firstAutonomicId, catalog } = params;
  if (t) {
    const cron = t.config.cron ?? "0 9 * * 1-5";
    const evName = t.config.eventName ?? "github.pr.opened";
    const catMatch = catalog.find((c) => c.name === evName);
    return {
      autonomicId: t.autonomicId,
      name: t.name,
      kind: t.kind,
      selectedPresetId: t.config.presetId ?? "",
      enabled: t.enabled,
      schedulePreset: schedulePresetForCron(cron),
      customCron: cron,
      timezone: t.config.timezone ?? "",
      quietHoursStart: t.config.quietHoursStart ?? "",
      quietHoursEnd: t.config.quietHoursEnd ?? "",
      eventName: evName,
      pollUrl: t.config.deltaPoll?.url ?? "",
      pollMethod: t.config.deltaPoll?.method ?? "GET",
      pollAuthSecretRef: t.config.deltaPoll?.authSecretRef ?? "",
      pollEtagHeader: t.config.deltaPoll?.etagHeader ?? "",
      pollItemsPath: t.config.deltaPoll?.itemsPath ?? "",
      pollItemIdPath: t.config.deltaPoll?.itemIdPath ?? "id",
      pollUpdatedAtPath: t.config.deltaPoll?.updatedAtPath ?? "",
      pollIntervalSec: t.config.deltaPoll?.intervalSec !== undefined ? String(t.config.deltaPoll.intervalSec) : "60",
      pollBodyJson: t.config.deltaPoll?.bodyJson ?? "",
      pollHeaders: t.config.deltaPoll?.headers,
      mcpServerId: t.config.mcpPoll?.serverId ?? "",
      mcpServerName: t.config.mcpPoll?.serverName ?? "",
      mcpToolName: t.config.mcpPoll?.toolName ?? "",
      mcpToolArgsJson: t.config.mcpPoll?.toolArgs ? JSON.stringify(t.config.mcpPoll.toolArgs, null, 2) : "",
      mcpResourceId: t.config.mcpPoll?.resourceId ?? "",
      mcpResourceLabel: t.config.mcpPoll?.resourceLabel ?? "",
      mcpResourceKind: t.config.mcpPoll?.resourceKind ?? "",
      mcpWatchMode: t.config.mcpPoll?.watchMode ?? "updates",
      mcpItemsPath: t.config.mcpPoll?.itemsPath ?? "",
      mcpItemIdPath: t.config.mcpPoll?.itemIdPath ?? "id",
      mcpUpdatedAtPath: t.config.mcpPoll?.updatedAtPath ?? "",
      mcpIntervalSec: t.config.mcpPoll?.intervalSec !== undefined ? String(t.config.mcpPoll.intervalSec) : "60",
      mcpEventName: t.config.mcpPoll?.eventName ?? "",
      mcpCoalesceWindowMs: t.config.mcpPoll?.coalesceWindowMs !== undefined ? String(t.config.mcpPoll.coalesceWindowMs) : "",
      mcpMaxConsecutiveFailures: t.config.mcpPoll?.maxConsecutiveFailures !== undefined ? String(t.config.mcpPoll.maxConsecutiveFailures) : "3",
      socketConnectUrl: t.config.socket?.connectUrl ?? "",
      socketHandshakeUrl: t.config.socket?.handshakeUrl ?? "",
      socketAuthSecretRef: t.config.socket?.authSecretRef ?? "",
      socketAckTemplate: t.config.socket?.ackTemplate ?? "",
      socketEventPath: t.config.socket?.eventPath ?? "",
      socketEventTypePath: t.config.socket?.eventTypePath ?? "",
      webhookSecretRef: t.config.webhook?.secretRef ?? t.config.webhookSecretHint ?? "",
      webhookSignatureHeader: t.config.webhook?.signatureHeader ?? t.config.webhookSigningHeader ?? "x-cortex-signature-256",
      webhookHmacAlgorithm: t.config.webhook?.hmacAlgorithm ?? "sha256",
      webhookChallengeField: t.config.webhook?.challengeField ?? "",
      webhookEventTypePath: t.config.webhook?.eventTypePath ?? "",
      watchPathsText: (t.config.localWatch?.paths ?? ["."]).join(", "),
      watchGlob: t.config.localWatch?.glob ?? "**/*.md",
      watchDebounceMs: t.config.localWatch?.debounceMs !== undefined ? String(t.config.localWatch.debounceMs) : "500",
      conditionMetric: t.config.conditionMetric ?? "consecutive_failures",
      conditionThreshold: t.config.conditionThreshold !== undefined ? String(t.config.conditionThreshold) : "3",
      conditionWindowMinutes: t.config.conditionWindowMinutes !== undefined ? String(t.config.conditionWindowMinutes) : "60",
      matcherLogic: t.matchers.logic,
      conditions: t.matchers.conditions.map((c) => ({
        field: c.field,
        op: c.op,
        valueText: c.value === undefined ? "" : Array.isArray(c.value) ? c.value.join(", ") : String(c.value),
      })),
      cooldownSeconds: t.flowControl.cooldownSeconds !== undefined ? String(t.flowControl.cooldownSeconds) : "",
      rateLimitPerHour: t.flowControl.rateLimitPerHour !== undefined ? String(t.flowControl.rateLimitPerHour) : "",
      dedupeKeyTemplate: t.flowControl.dedupeKeyTemplate ?? "",
      precheckEnabled: t.flowControl.precheckEnabled !== false,
      precheckCommand: t.flowControl.precheckCommand ?? "",
      precheckTimeoutMs:
        t.flowControl.precheckTimeoutMs !== undefined ? String(t.flowControl.precheckTimeoutMs) : "",
      coalesceWindowMs:
        t.flowControl.coalesceWindowMs !== undefined
          ? String(t.flowControl.coalesceWindowMs)
          : t.config.mcpPoll?.coalesceWindowMs !== undefined
            ? String(t.config.mcpPoll.coalesceWindowMs)
            : "",
      maxConsecutiveFailures:
        t.flowControl.maxConsecutiveFailures !== undefined
          ? String(t.flowControl.maxConsecutiveFailures)
          : t.config.mcpPoll?.maxConsecutiveFailures !== undefined
            ? String(t.config.mcpPoll.maxConsecutiveFailures)
            : "3",
      runContext: t.config.runContext ?? "new-thread",
      modelOverrideMode: t.config.modelOverride?.model || t.config.modelOverride?.provider ? "override" : "inherit",
      overrideProvider: t.config.modelOverride?.provider ?? "",
      overrideModel: t.config.modelOverride?.model ?? "",
      deliveryTarget: t.config.delivery?.target ?? "home-chat",
      letAutonomicReact: t.config.delivery?.letAutonomicReact ?? true,
      promptTemplate: t.promptTemplate,
      sampleEventName: t.kind === "event" ? evName : "",
      samplePayloadText: catMatch ? JSON.stringify(catMatch.samplePayload, null, 2) : "{}",
    };
  }

  const firstCat = catalog.find((c) => c.name === "github.pr.opened") ?? catalog[0];
  return {
    autonomicId: defaultAutonomicId || firstAutonomicId || "",
    name: "",
    kind: "mcp_poll",
    selectedPresetId: "",
    enabled: true,
    schedulePreset: "weekdays-9am",
    customCron: "0 9 * * 1-5",
    timezone: "",
    quietHoursStart: "",
    quietHoursEnd: "",
    eventName: "github.pr.opened",
    pollUrl: "",
    pollMethod: "GET",
    pollAuthSecretRef: "",
    pollEtagHeader: "If-None-Match",
    pollItemsPath: "",
    pollItemIdPath: "id",
    pollUpdatedAtPath: "updated_at",
    pollIntervalSec: "60",
    pollBodyJson: "",
    pollHeaders: undefined,
    mcpServerId: "",
    mcpServerName: "",
    mcpToolName: "",
    mcpToolArgsJson: "",
    mcpResourceId: "",
    mcpResourceLabel: "",
    mcpResourceKind: "",
    mcpWatchMode: "updates",
    mcpItemsPath: "",
    mcpItemIdPath: "id",
    mcpUpdatedAtPath: "",
    mcpIntervalSec: "60",
    mcpEventName: "",
    mcpCoalesceWindowMs: "",
    mcpMaxConsecutiveFailures: "3",
    socketConnectUrl: "",
    socketHandshakeUrl: "",
    socketAuthSecretRef: "",
    socketAckTemplate: "",
    socketEventPath: "",
    socketEventTypePath: "",
    webhookSecretRef: "",
    webhookSignatureHeader: "x-cortex-signature-256",
    webhookHmacAlgorithm: "sha256",
    webhookChallengeField: "",
    webhookEventTypePath: "",
    watchPathsText: ".",
    watchGlob: "**/*.md",
    watchDebounceMs: "500",
    conditionMetric: "consecutive_failures",
    conditionThreshold: "3",
    conditionWindowMinutes: "60",
    matcherLogic: "and",
    conditions: [],
    cooldownSeconds: "",
    rateLimitPerHour: "",
    dedupeKeyTemplate: "",
    precheckEnabled: true,
    precheckCommand: "",
    precheckTimeoutMs: "",
    coalesceWindowMs: "",
    maxConsecutiveFailures: "3",
    runContext: "new-thread",
    modelOverrideMode: "inherit",
    overrideProvider: "",
    overrideModel: "",
    deliveryTarget: "home-chat",
    letAutonomicReact: true,
    promptTemplate: "Inspect {{event.name}} triggered by {{trigger.name}} at {{now}}.",
    sampleEventName: "github.pr.opened",
    samplePayloadText: firstCat ? JSON.stringify(firstCat.samplePayload, null, 2) : "{}",
  };
}

/** Apply a declarative preset onto a mutable draft in place. */
export function applyPresetToDraft(
  draft: TriggerBuilderDraft,
  preset: TriggerPresetDefinition,
  allPresets: readonly TriggerPresetDefinition[],
): void {
  draft.selectedPresetId = preset.id;
  draft.kind = preset.kind;
  if (!draft.name.trim() || allPresets.some((p) => p.defaultName === draft.name.trim())) {
    draft.name = preset.defaultName;
  }
  draft.promptTemplate = preset.defaultPromptTemplate;

  if (preset.kind === "delta_poll" && preset.config.deltaPoll) {
    const dp = preset.config.deltaPoll;
    draft.pollUrl = dp.url;
    draft.pollMethod = dp.method ?? "GET";
    draft.pollAuthSecretRef = dp.authSecretRef ?? "";
    draft.pollEtagHeader = dp.etagHeader ?? "";
    draft.pollItemsPath = dp.itemsPath ?? "";
    draft.pollItemIdPath = dp.itemIdPath ?? "id";
    draft.pollUpdatedAtPath = dp.updatedAtPath ?? "";
    draft.pollIntervalSec = String(dp.intervalSec ?? 60);
    draft.pollBodyJson = dp.bodyJson ?? "";
    draft.pollHeaders = dp.headers;
    draft.sampleEventName = dp.eventName ?? "delta_poll.item";
  } else if (preset.kind === "webhook" && preset.config.webhook) {
    const wh = preset.config.webhook;
    draft.webhookSecretRef = wh.secretRef ?? "";
    draft.webhookSignatureHeader = wh.signatureHeader ?? "x-cortex-signature-256";
    draft.webhookHmacAlgorithm = wh.hmacAlgorithm ?? "sha256";
    draft.webhookChallengeField = wh.challengeField ?? "";
    draft.webhookEventTypePath = wh.eventTypePath ?? "";
    draft.sampleEventName = wh.eventName ?? "webhook.received";
  } else if (preset.kind === "socket" && preset.config.socket) {
    const s = preset.config.socket;
    draft.socketConnectUrl = s.connectUrl ?? "";
    draft.socketHandshakeUrl = s.handshakeUrl ?? "";
    draft.socketAuthSecretRef = s.authSecretRef ?? "";
    draft.socketAckTemplate = s.ackTemplate ?? "";
    draft.socketEventPath = s.eventPath ?? "";
    draft.socketEventTypePath = s.eventTypePath ?? "";
    draft.sampleEventName = s.eventName ?? "socket.event";
  } else if (preset.kind === "local_watch" && preset.config.localWatch) {
    const w = preset.config.localWatch;
    draft.watchPathsText = w.paths.join(", ");
    draft.watchGlob = w.glob ?? "";
    draft.watchDebounceMs = String(w.debounceMs ?? 500);
    draft.sampleEventName = w.eventName ?? "local_watch.changed";
  }
}

function parseConditionValue(op: MatcherOperator, raw: string): unknown {
  if (op === "exists") return undefined;
  const trimmed = raw.trim();
  if (op === "in") return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  if (op === "gt" || op === "lt") {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : trimmed;
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  const num = Number(trimmed);
  if (trimmed !== "" && Number.isFinite(num) && String(num) === trimmed) return num;
  return trimmed;
}

/** Validate a draft before submit; returns an error message or null. */
export function validateTriggerDraft(draft: TriggerBuilderDraft): string | null {
  if (!draft.autonomicId.trim()) return "Select a target autonomic.";
  if (!draft.name.trim()) return "Trigger name is required.";
  if (draft.kind === "schedule" && draft.schedulePreset === "custom") {
    const err = cronProblem(draft.customCron);
    if (err) return err;
  }
  if (draft.kind === "event" && !draft.eventName.trim()) {
    return "Event trigger requires an event name or wildcard.";
  }
  if (draft.kind === "mcp_poll") {
    if (!draft.mcpServerId.trim()) return "Select an enabled MCP connector.";
    if (!draft.mcpToolName.trim()) return "Select a read-only MCP tool to watch.";
  }
  if (draft.kind === "delta_poll" && !draft.pollUrl.trim()) {
    return "Delta Poll trigger requires an endpoint URL.";
  }
  if (draft.kind === "socket" && !draft.socketConnectUrl.trim() && !draft.socketHandshakeUrl.trim()) {
    return "Socket trigger requires a WSS URL or handshake URL.";
  }
  if (draft.kind === "local_watch" && draft.watchPathsText.split(",").map((p) => p.trim()).filter(Boolean).length === 0) {
    return "Local Watch trigger requires at least one path.";
  }
  return null;
}

/** Build the `TriggerUpsertPayload` from a `TriggerBuilderDraft`. */
export function buildTriggerPayload(draft: TriggerBuilderDraft): TriggerUpsertPayload {
  const presetTag = draft.selectedPresetId ? { presetId: draft.selectedPresetId } : {};
  const effectiveCron = cronForPreset(draft.schedulePreset, draft.customCron);

  let parsedMcpArgs: Record<string, unknown> | undefined;
  if (draft.mcpToolArgsJson.trim()) {
    try {
      const p: unknown = JSON.parse(draft.mcpToolArgsJson);
      if (typeof p === "object" && p !== null && !Array.isArray(p)) {
        parsedMcpArgs = p as Record<string, unknown>;
      }
    } catch {
      /* ignore invalid JSON */
    }
  }

  const config: TriggerConfig =
    draft.kind === "mcp_poll"
      ? {
          ...presetTag,
          mcpPoll: {
            serverId: draft.mcpServerId.trim(),
            ...(draft.mcpServerName.trim() ? { serverName: draft.mcpServerName.trim() } : {}),
            toolName: draft.mcpToolName.trim(),
            ...(parsedMcpArgs ? { toolArgs: parsedMcpArgs } : {}),
            ...(draft.mcpResourceId.trim() ? { resourceId: draft.mcpResourceId.trim() } : {}),
            ...(draft.mcpResourceLabel.trim() ? { resourceLabel: draft.mcpResourceLabel.trim() } : {}),
            ...(draft.mcpResourceKind.trim() ? { resourceKind: draft.mcpResourceKind.trim() } : {}),
            ...(draft.mcpWatchMode.trim() ? { watchMode: draft.mcpWatchMode.trim() } : {}),
            ...(draft.mcpItemsPath.trim() ? { itemsPath: draft.mcpItemsPath.trim() } : {}),
            itemIdPath: draft.mcpItemIdPath.trim() || "id",
            ...(draft.mcpUpdatedAtPath.trim() ? { updatedAtPath: draft.mcpUpdatedAtPath.trim() } : {}),
            intervalSec: Number(draft.mcpIntervalSec) > 0 ? Number(draft.mcpIntervalSec) : 60,
            ...(draft.mcpEventName.trim() ? { eventName: draft.mcpEventName.trim() } : {}),
            ...(Number(draft.mcpCoalesceWindowMs) > 0 ? { coalesceWindowMs: Number(draft.mcpCoalesceWindowMs) } : {}),
            ...(Number(draft.mcpMaxConsecutiveFailures) > 0 ? { maxConsecutiveFailures: Number(draft.mcpMaxConsecutiveFailures) } : {}),
          },
        }
      : draft.kind === "delta_poll"
      ? {
          ...presetTag,
          deltaPoll: {
            url: draft.pollUrl.trim(),
            method: draft.pollMethod,
            ...(draft.pollHeaders ? { headers: draft.pollHeaders } : {}),
            ...(draft.pollAuthSecretRef.trim() ? { authSecretRef: draft.pollAuthSecretRef.trim() } : {}),
            ...(draft.pollEtagHeader.trim() ? { etagHeader: draft.pollEtagHeader.trim() } : {}),
            ...(draft.pollBodyJson.trim() ? { bodyJson: draft.pollBodyJson.trim() } : {}),
            itemsPath: draft.pollItemsPath.trim(),
            itemIdPath: draft.pollItemIdPath.trim() || "id",
            ...(draft.pollUpdatedAtPath.trim()
              ? { updatedAtPath: draft.pollUpdatedAtPath.trim(), cursorPath: draft.pollUpdatedAtPath.trim() }
              : {}),
            intervalSec: Number(draft.pollIntervalSec) > 0 ? Number(draft.pollIntervalSec) : 60,
          },
        }
      : draft.kind === "socket"
        ? {
            ...presetTag,
            socket: {
              mode: "ws",
              ...(draft.socketConnectUrl.trim() ? { connectUrl: draft.socketConnectUrl.trim() } : {}),
              ...(draft.socketHandshakeUrl.trim()
                ? { handshakeUrl: draft.socketHandshakeUrl.trim(), handshakeMethod: "POST", handshakeUrlPath: "url" }
                : {}),
              ...(draft.socketAuthSecretRef.trim() ? { authSecretRef: draft.socketAuthSecretRef.trim() } : {}),
              ...(draft.socketAckTemplate.trim() ? { ackTemplate: draft.socketAckTemplate.trim() } : {}),
              ...(draft.socketEventPath.trim() ? { eventPath: draft.socketEventPath.trim() } : {}),
              ...(draft.socketEventTypePath.trim() ? { eventTypePath: draft.socketEventTypePath.trim() } : {}),
            },
          }
        : draft.kind === "local_watch"
          ? {
              ...presetTag,
              localWatch: {
                paths: draft.watchPathsText.split(",").map((p) => p.trim()).filter(Boolean),
                ...(draft.watchGlob.trim() ? { glob: draft.watchGlob.trim() } : {}),
                debounceMs: Number(draft.watchDebounceMs) > 0 ? Number(draft.watchDebounceMs) : 500,
              },
            }
          : draft.kind === "schedule"
            ? {
                cron: effectiveCron,
                ...(draft.timezone.trim() ? { timezone: draft.timezone.trim() } : {}),
                ...(draft.quietHoursStart.trim() ? { quietHoursStart: draft.quietHoursStart.trim() } : {}),
                ...(draft.quietHoursEnd.trim() ? { quietHoursEnd: draft.quietHoursEnd.trim() } : {}),
              }
            : draft.kind === "event"
              ? { eventName: draft.eventName.trim() }
              : draft.kind === "webhook"
                ? {
                    ...presetTag,
                    ...(draft.webhookSecretRef.trim() ? { webhookSecretHint: draft.webhookSecretRef.trim() } : {}),
                    webhook: {
                      signatureHeader: draft.webhookSignatureHeader.trim() || "x-cortex-signature-256",
                      hmacAlgorithm: draft.webhookHmacAlgorithm,
                      ...(draft.webhookSecretRef.trim() ? { secretRef: draft.webhookSecretRef.trim() } : {}),
                      ...(draft.webhookChallengeField.trim() ? { challengeField: draft.webhookChallengeField.trim() } : {}),
                      ...(draft.webhookEventTypePath.trim() ? { eventTypePath: draft.webhookEventTypePath.trim() } : {}),
                    },
                  }
                : draft.kind === "condition"
                  ? {
                      conditionMetric: draft.conditionMetric,
                      conditionThreshold: Number(draft.conditionThreshold) || 0,
                      ...(Number(draft.conditionWindowMinutes) > 0 ? { conditionWindowMinutes: Number(draft.conditionWindowMinutes) } : {}),
                    }
                  : {};

  const reflexExecConfig: Partial<TriggerConfig> = {
    runContext: draft.runContext,
    modelOverride:
      draft.modelOverrideMode === "override" && (draft.overrideProvider.trim() || draft.overrideModel.trim())
        ? {
            ...(draft.overrideProvider.trim() ? { provider: draft.overrideProvider.trim() } : {}),
            ...(draft.overrideModel.trim() ? { model: draft.overrideModel.trim() } : {}),
          }
        : null,
    delivery: {
      target: draft.deliveryTarget,
      letAutonomicReact: draft.letAutonomicReact,
    },
  };

  const flowControl: TriggerFlowControl = {
    ...(draft.cooldownSeconds.trim() !== "" && Number.isFinite(Number(draft.cooldownSeconds))
      ? { cooldownSeconds: Number(draft.cooldownSeconds) }
      : {}),
    ...(draft.rateLimitPerHour.trim() !== "" && Number.isFinite(Number(draft.rateLimitPerHour))
      ? { rateLimitPerHour: Number(draft.rateLimitPerHour) }
      : {}),
    ...(draft.dedupeKeyTemplate.trim() ? { dedupeKeyTemplate: draft.dedupeKeyTemplate.trim() } : {}),
    precheckEnabled: draft.precheckEnabled,
    ...(draft.precheckCommand.trim() ? { precheckCommand: draft.precheckCommand.trim() } : {}),
    ...(draft.precheckTimeoutMs.trim() !== "" && Number.isFinite(Number(draft.precheckTimeoutMs)) && Number(draft.precheckTimeoutMs) >= 0
      ? { precheckTimeoutMs: Number(draft.precheckTimeoutMs) }
      : {}),
    ...(draft.coalesceWindowMs.trim() !== "" && Number.isFinite(Number(draft.coalesceWindowMs)) && Number(draft.coalesceWindowMs) > 0
      ? { coalesceWindowMs: Number(draft.coalesceWindowMs) }
      : {}),
    ...(draft.maxConsecutiveFailures.trim() !== "" && Number.isFinite(Number(draft.maxConsecutiveFailures)) && Number(draft.maxConsecutiveFailures) > 0
      ? { maxConsecutiveFailures: Number(draft.maxConsecutiveFailures) }
      : {}),
  };

  const validConditions: TriggerMatcherCondition[] = draft.conditions
    .filter((c) => c.field.trim().length > 0)
    .map((c) => ({
      field: c.field.trim(),
      op: c.op,
      ...(c.op !== "exists" ? { value: parseConditionValue(c.op, c.valueText) } : {}),
    }));

  return {
    autonomicId: draft.autonomicId,
    name: draft.name.trim(),
    kind: draft.kind,
    enabled: draft.enabled,
    config: { ...config, ...reflexExecConfig },
    matchers: { logic: draft.matcherLogic, conditions: validConditions },
    flowControl,
    promptTemplate: draft.promptTemplate,
  };
}
