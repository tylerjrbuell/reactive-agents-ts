/**
 * Cortex Chat orchestration tools for Autonomics (`BotHome` manifests backed by
 * `cortex_agents`, validated via `compileBotHomePolicy`).
 *
 * Reuses:
 * - `services/autonomics.ts` (`listAutonomics`, `createAutonomic`, `updateAutonomic`, `deleteAutonomic`)
 * - `services/bot-inbox-simulate.ts` (`simulateBotInboxTriggers`, zero-token dry-run)
 * - Existing `extraTools` + `agentControl` wiring in `chat-session-service.ts`
 *
 * Safety contract: `delete_autonomic` sets `requiresApproval: true` and `riskLevel: "high"`,
 * so Cortex's native `effectiveApprovalPolicy` (`mode: "detach"`) pauses for explicit user approval.
 */
import { Effect, Schema } from "effect";
import { defineTool, type DefinedTool } from "@reactive-agents/tools";
import type { BotHomeAutonomy } from "@reactive-agents/runtime";
import { getChatTurns, type ChatTurnRow } from "../db/chat-queries.js";
import {
  createAutonomic,
  deleteAutonomic,
  listAutonomics,
  updateAutonomic,
  type AutonomicTriggerMode,
  type AutonomicsDb,
  type AutonomicsGateway,
} from "./autonomics.js";
import { AUTONOMIC_STRATEGIES, AUTONOMIC_TIER_PROFILES } from "./autonomics-policy.js";
import type { BotInboxOptions } from "./bot-inbox.js";
import { simulateBotInboxTriggers } from "./bot-inbox-simulate.js";
import { makeSessionControlTool, SESSION_CONTROL_SYSTEM_LINE } from "./session-control-tool.js";
import type { SessionControlPort } from "./chat-proposal-service.js";
import type { CortexSkillsConfig } from "./cortex-agent-config.js";
import {
  CORTEX_ORCHESTRATION_SKILL_NAME,
  isAutonomicsOrchestrationIntent,
  withCortexOrchestrationSkill,
  withoutCortexOrchestrationSkillPin,
  shouldAttachAutonomicsForTurn,
} from "./cortex-orchestration-skill.js";
import {
  availableLazyServers,
  composeLazyMcpExtensions,
  type McpLazyTurnState,
} from "./mcp-lazy-loader.js";
import type { AvailableLazyServer } from "@reactive-agents/tools";
import { isMutatingToolName, resolveToolPosture, type ToolPosture } from "./tool-posture.js";
import { withDeskSkills, type DeskSkillPackName } from "./cortex-desk-skills.js";
import {
  DeskTurnState,
  composeDeskChatExtensions,
  type DeskChatToolsDeps,
} from "./cortex-desk-chat-tools.js";
import { TRIGGER_CHAT_TOOL_NAMES, makeTriggersChatTools } from "./triggers-chat-tools.js";
import { FLEET_TEAM_CHAT_TOOL_NAMES, makeFleetTeamChatTools } from "./fleet-team-chat-tools.js";
import { BOT_WORKER_CHAT_TOOL_NAMES, makeBotWorkersChatTools } from "./bot-workers-chat-tools.js";
import { MEMORY_CHAT_TOOL_NAMES, makeMemoryChatTools } from "./memory-chat-tools.js";
import { MemoryInspector } from "./memory-inspector.js";
import { buildBotDelegationSystemLines } from "./bot-delegation-prompt.js";

type ChatTurnsDb = Parameters<typeof getChatTurns>[0];

/** Tool names registered in Cortex Chat for agentic Autonomics & Triggers orchestration. */
export const AUTONOMICS_TOOL_NAMES = [
  "list_autonomics",
  "create_autonomic",
  "update_autonomic",
  "simulate_autonomic_trigger",
  "run_autonomic_now",
  "delete_autonomic",
  ...TRIGGER_CHAT_TOOL_NAMES,
  ...FLEET_TEAM_CHAT_TOOL_NAMES,
  ...BOT_WORKER_CHAT_TOOL_NAMES,
  ...MEMORY_CHAT_TOOL_NAMES,
] as const;

/** System prompt line added when `/agent` (`agentControl: true`) enables Autonomics orchestration tools. */
export const AUTONOMICS_SYSTEM_LINE =
  "You can orchestrate persistent Autonomics, their multi-trigger rules (including live MCP connector triggers), fleet team routing, governed delegation plans, dynamic subagent workers, and Bot memory (Pinned Core, Tier-0 tidyMemory, Zettelkasten graph) via list_autonomics, create_autonomic, update_autonomic, simulate_autonomic_trigger, run_autonomic_now, delete_autonomic, list_triggers, upsert_trigger, toggle_trigger, simulate_trigger, delete_trigger, list_connector_resources, create_connector_trigger, list_fleet_bots, get_bot_team, update_bot_team, delegate_plan, spawn_worker, list_workers, message_worker, stop_worker, clear_completed_workers, pin_memory, tidy_memory, and memory_graph. " +
  "Call list_autonomics, list_fleet_bots, or list_triggers first to check existing ids and status. " +
  'Use 5-field cron strings for schedules (e.g. "0 9 * * 1-5"). ' +
  "Use simulate_trigger / simulate_autonomic_trigger to dry-run trigger rules with zero tokens before changing them. " +
  "delete_autonomic, delete_trigger, and update_bot_team require explicit user approval.";

/** Mutation event emitted when an agentic tool changes or triggers an autonomic. */
export interface AutonomicChatMutationEvent {
  readonly action: "create" | "update" | "delete" | "run";
  readonly id: string;
}

/** Dependencies required to build the Cortex Chat Autonomics orchestration tools. */
export interface AutonomicsChatToolsDeps {
  readonly db: AutonomicsDb;
  readonly gateway: AutonomicsGateway;
  readonly inboxOpts?: BotInboxOptions;
  readonly memoryInspector?: MemoryInspector | undefined;
  readonly onMutated?: (event: AutonomicChatMutationEvent) => void;
  /** Active chat session provider inherited when `create_autonomic` omits `provider`. */
  readonly defaultProvider?: string | undefined;
  /** Active chat session model inherited when `create_autonomic` omits both `provider` and `model`. */
  readonly defaultModel?: string | undefined;
  /** Optional deps for the 4 progressive-disclosure Cortex Desk skill packs. */
  readonly desk?: DeskChatToolsDeps | undefined;
  /** True when `spawn-agent`/`manage-agents` are active on the same surface so worker tool descriptions disambiguate persistent Bot workers. */
  readonly hasDynamicSubAgents?: boolean | undefined;
}

const optStr = (description: string) => Schema.optional(Schema.String.annotations({ description }));
const optBool = (description: string) => Schema.optional(Schema.Boolean.annotations({ description }));
const optStrArr = (description: string) => Schema.optional(Schema.Array(Schema.String).annotations({ description }));

const EmptyInput = Schema.Struct({});

const CreateInput = Schema.Struct({
  id: Schema.String.annotations({ description: "Slug id (1-64 lowercase letters, digits, hyphens, underscores)." }),
  name: Schema.String.annotations({ description: "Display name for the autonomic." }),
  description: optStr("Optional short description."),
  systemPrompt: optStr("Optional system instructions for the autonomic."),
  prompt: optStr("Optional task prompt executed on each run."),
  provider: optStr("LLM provider id (e.g. ollama, anthropic, openai). Defaults to the active chat provider."),
  model: optStr("Optional model id for the chosen provider."),
  strategy: optStr("Optional reasoning strategy (adaptive, reactive, plan-execute-reflect, tree-of-thought, reflexion)."),
  tierProfile: optStr("Optional model tier profile (local, mid, large, frontier)."),
  egressAllowOutbound: optBool("Network egress: whether outbound HTTP/network calls are allowed (default true; false blocks all outbound)."),
  egressAllowPrivate: optBool("Network egress: whether private/loopback IP targets are allowed (default false, fail-closed)."),
  egressAllowedHosts: optStrArr("Network egress: allowed target hostnames or *.domain wildcards."),
  egressDeniedHosts: optStrArr("Network egress: denied target hostnames or *.domain wildcards (checked before allowedHosts)."),
  enabled: optBool("Start active (true, default) or paused (false)."),
  dynamicSubAgents: optBool("Allow this bot to dynamically spawn child subagent workers at runtime."),
  policyPosture: Schema.optional(
    Schema.Literal("deny", "allow").annotations({ description: 'Default tool policy posture: "deny" (default) or "allow".' }),
  ),
  allowedTools: optStrArr("Tool patterns allowed by the BotHome policy."),
  deniedTools: optStrArr("Tool patterns denied by the BotHome policy."),
  requireApprovalTools: optStrArr("Tool patterns requiring approval under the BotHome policy."),
  triggerMode: Schema.optional(
    Schema.Literal("manual", "schedule", "event").annotations({ description: 'Trigger mode: "manual", "schedule", or "event".' }),
  ),
  schedule: optStr('5-field cron expression when triggerMode is "schedule" (e.g. "0 9 * * 1-5").'),
  event: optStr('Event name when triggerMode is "event".'),
  ruleId: optStr('Optional trigger rule id when triggerMode is "event".'),
  manifestJson: optStr("Optional raw JSON BotHome manifest override (validated by compileBotHomePolicy)."),
});

const UpdateInput = Schema.Struct({
  id: Schema.String.annotations({ description: "Existing autonomic id to modify." }),
  name: optStr("New display name."),
  description: optStr("New description."),
  systemPrompt: optStr("New system instructions."),
  prompt: optStr("New task prompt."),
  provider: optStr("New LLM provider id. Pass provider when switching model across providers."),
  model: optStr("New model id."),
  strategy: optStr("New reasoning strategy (adaptive, reactive, plan-execute-reflect, tree-of-thought, reflexion)."),
  tierProfile: optStr("New model tier profile (local, mid, large, frontier)."),
  egressAllowOutbound: optBool("Network egress: whether outbound HTTP/network calls are allowed (false blocks all outbound)."),
  egressAllowPrivate: optBool("Network egress: whether private/loopback IP targets are allowed (default false)."),
  egressAllowedHosts: optStrArr("Network egress: allowed target hostnames or *.domain wildcards."),
  egressDeniedHosts: optStrArr("Network egress: denied target hostnames or *.domain wildcards."),
  enabled: optBool("Set true to enable/resume or false to pause."),
  dynamicSubAgents: optBool("Set true to allow dynamically spawning child subagent workers, or false to disable."),
  status: Schema.optional(
    Schema.Literal("active", "paused").annotations({ description: 'Set "active" or "paused".' }),
  ),
  policyPosture: Schema.optional(
    Schema.Literal("deny", "allow").annotations({ description: 'Default tool policy posture: "deny" or "allow".' }),
  ),
  allowedTools: optStrArr("Tool patterns allowed by the BotHome policy."),
  deniedTools: optStrArr("Tool patterns denied by the BotHome policy."),
  requireApprovalTools: optStrArr("Tool patterns requiring approval under the BotHome policy."),
  triggerMode: Schema.optional(
    Schema.Literal("manual", "schedule", "event").annotations({ description: 'Trigger mode: "manual", "schedule", or "event".' }),
  ),
  schedule: optStr('5-field cron expression when triggerMode is "schedule" (e.g. "*/15 * * * *").'),
  event: optStr('Event name when triggerMode is "event".'),
  ruleId: optStr('Optional trigger rule id when triggerMode is "event".'),
  manifestJson: optStr("Optional raw JSON BotHome manifest override (validated by compileBotHomePolicy)."),
});

const SimulateInput = Schema.Struct({
  ruleId: optStr("Optional trigger ruleId to filter recorded stimulus evaluations."),
  since: Schema.optional(Schema.Number.annotations({ description: "Optional non-negative timestamp in ms." })),
  maxSamples: Schema.optional(Schema.Number.annotations({ description: "Sample limit clamped to [1, 20] (default 5)." })),
});

const RunNowInput = Schema.Struct({
  id: Schema.String.annotations({ description: "Autonomic id to run now." }),
  variableValuesJson: optStr("Optional JSON object mapping template variable names to string or number values."),
});

const DeleteInput = Schema.Struct({
  id: Schema.String.annotations({ description: "Autonomic id to delete (requires user approval)." }),
});

function buildAutonomy(args: {
  readonly policyPosture?: "deny" | "allow" | undefined;
  readonly allowedTools?: readonly string[] | undefined;
  readonly deniedTools?: readonly string[] | undefined;
  readonly requireApprovalTools?: readonly string[] | undefined;
}): BotHomeAutonomy | undefined {
  const hasTools =
    args.allowedTools !== undefined ||
    args.deniedTools !== undefined ||
    args.requireApprovalTools !== undefined;
  if (args.policyPosture === undefined && !hasTools) return undefined;
  return {
    ...(args.policyPosture !== undefined ? { defaultAction: args.policyPosture } : {}),
    ...(hasTools
      ? {
          tools: {
            ...(args.allowedTools !== undefined ? { allow: [...args.allowedTools] } : {}),
            ...(args.deniedTools !== undefined ? { deny: [...args.deniedTools] } : {}),
            ...(args.requireApprovalTools !== undefined ? { requireApproval: [...args.requireApprovalTools] } : {}),
          },
        }
      : {}),
  };
}

function buildTrigger(args: {
  readonly triggerMode?: AutonomicTriggerMode | undefined;
  readonly schedule?: string | undefined;
  readonly event?: string | undefined;
  readonly ruleId?: string | undefined;
}): Record<string, unknown> | undefined {
  if (
    args.triggerMode === undefined &&
    args.schedule === undefined &&
    args.event === undefined &&
    args.ruleId === undefined
  ) {
    return undefined;
  }
  const mode: AutonomicTriggerMode =
    args.triggerMode ?? (args.schedule !== undefined ? "schedule" : args.event !== undefined ? "event" : "manual");
  return {
    mode,
    ...(args.schedule !== undefined ? { schedule: args.schedule } : {}),
    ...(args.event !== undefined ? { event: args.event } : {}),
    ...(args.ruleId !== undefined ? { ruleId: args.ruleId } : {}),
  };
}

function parseJsonObject(
  raw: string | undefined,
  fieldName: string,
): { readonly ok: true; readonly value: Record<string, unknown> | undefined } | { readonly ok: false; readonly error: string } {
  if (raw === undefined || raw.trim() === "") return { ok: true, value: undefined };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: `error: ${fieldName} must be a JSON object.` };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    const message =
      typeof err === "object" && err !== null && "message" in err
        ? String((err as { readonly message?: unknown }).message)
        : String(err);
    return { ok: false, error: `error: invalid JSON in ${fieldName}: ${message}` };
  }
}

function buildEgress(args: {
  readonly egressAllowOutbound?: boolean | undefined;
  readonly egressAllowPrivate?: boolean | undefined;
  readonly egressAllowedHosts?: readonly string[] | undefined;
  readonly egressDeniedHosts?: readonly string[] | undefined;
}): Record<string, unknown> | undefined {
  if (
    args.egressAllowOutbound === undefined &&
    args.egressAllowPrivate === undefined &&
    args.egressAllowedHosts === undefined &&
    args.egressDeniedHosts === undefined
  ) {
    return undefined;
  }
  return {
    ...(args.egressAllowOutbound !== undefined ? { allowOutbound: args.egressAllowOutbound } : {}),
    ...(args.egressAllowPrivate !== undefined ? { allowPrivate: args.egressAllowPrivate } : {}),
    ...(args.egressAllowedHosts !== undefined ? { allowedHosts: [...args.egressAllowedHosts] } : {}),
    ...(args.egressDeniedHosts !== undefined ? { deniedHosts: [...args.egressDeniedHosts] } : {}),
  };
}

function compactAutonomic(entry: Awaited<ReturnType<typeof listAutonomics>>["autonomics"][number]) {
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    configured: entry.configured,
    status: entry.status,
    provider: entry.provider,
    model: entry.model,
    strategy: entry.strategy,
    tierProfile: entry.tierProfile,
    egress: entry.egress,
    dynamicSubAgents: entry.dynamicSubAgents,
    schedule: entry.schedule,
    trigger: entry.trigger,
    prompt: entry.prompt,
    policySummary: entry.policySummary,
    processRunning: entry.processRunning,
    runCount: entry.runCount,
    summary: entry.summary,
  };
}

/** Build the 6 `Effect.Schema`-validated Cortex Chat tools for Autonomics orchestration. */
export function makeAutonomicsChatTools(deps: AutonomicsChatToolsDeps): readonly DefinedTool[] {
  const { db, gateway, inboxOpts, onMutated, defaultProvider } = deps;

  const listTool = defineTool({
    name: "list_autonomics",
    description: "List configured autonomics with status, provider/model, trigger/schedule summary, policy summary, and pending counts.",
    input: EmptyInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async () => {
      const result = await listAutonomics(db, gateway, inboxOpts ?? { db });
      return JSON.stringify({
        autonomics: result.autonomics.map(compactAutonomic),
        warnings: result.warnings,
      });
    },
  });

  const createTool = defineTool({
    name: "create_autonomic",
    description: "Create a new persistent autonomic validated via compileBotHomePolicy and stored in cortex_agents.",
    input: CreateInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const manifestParsed = parseJsonObject(args.manifestJson, "manifestJson");
      if (!manifestParsed.ok) return manifestParsed.error;
      const autonomy = buildAutonomy(args);
      const trigger = buildTrigger(args);
      const egress = buildEgress(args);
      const res = await createAutonomic(db, gateway, {
        id: args.id,
        name: args.name,
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.systemPrompt !== undefined ? { systemPrompt: args.systemPrompt } : {}),
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        ...(args.provider !== undefined
          ? { provider: args.provider }
          : defaultProvider !== undefined
            ? { provider: defaultProvider }
            : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.strategy !== undefined ? { strategy: args.strategy } : {}),
        ...(args.tierProfile !== undefined ? { tierProfile: args.tierProfile } : {}),
        ...(egress !== undefined ? { egress } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(args.dynamicSubAgents !== undefined ? { dynamicSubAgents: args.dynamicSubAgents } : {}),
        ...(autonomy !== undefined ? { autonomy } : {}),
        ...(trigger !== undefined ? { trigger } : {}),
        ...(manifestParsed.value !== undefined ? { manifest: manifestParsed.value } : {}),
      });
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      onMutated?.({ action: "create", id: res.entry.id });
      return JSON.stringify({ ok: true, autonomic: compactAutonomic(res.entry) });
    },
  });

  const updateTool = defineTool({
    name: "update_autonomic",
    description: "Modify instructions, provider/model, trigger/schedule, policy posture, or pause/enable an existing autonomic.",
    input: UpdateInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const manifestParsed = parseJsonObject(args.manifestJson, "manifestJson");
      if (!manifestParsed.ok) return manifestParsed.error;
      const autonomy = buildAutonomy(args);
      const trigger = buildTrigger(args);
      const egress = buildEgress(args);
      const res = await updateAutonomic(db, gateway, args.id, {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.systemPrompt !== undefined ? { systemPrompt: args.systemPrompt } : {}),
        ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
        ...(args.provider !== undefined ? { provider: args.provider } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.strategy !== undefined ? { strategy: args.strategy } : {}),
        ...(args.tierProfile !== undefined ? { tierProfile: args.tierProfile } : {}),
        ...(egress !== undefined ? { egress } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(args.dynamicSubAgents !== undefined ? { dynamicSubAgents: args.dynamicSubAgents } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(autonomy !== undefined ? { autonomy } : {}),
        ...(trigger !== undefined ? { trigger } : {}),
        ...(manifestParsed.value !== undefined ? { manifest: manifestParsed.value } : {}),
      });
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      onMutated?.({ action: "update", id: res.entry.id });
      return JSON.stringify({ ok: true, autonomic: compactAutonomic(res.entry) });
    },
  });

  const simulateTool = defineTool({
    name: "simulate_autonomic_trigger",
    description: "Dry-run trigger rules against recorded stimulus evaluations (read-only, zero LLM tokens).",
    input: SimulateInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const res = await Effect.runPromise(
        simulateBotInboxTriggers(
          {
            ...(args.ruleId !== undefined ? { ruleId: args.ruleId } : {}),
            ...(args.since !== undefined ? { since: args.since } : {}),
            ...(args.maxSamples !== undefined ? { maxSamples: args.maxSamples } : {}),
          },
          inboxOpts ?? { db },
        ),
      );
      return JSON.stringify(res);
    },
  });

  const runNowTool = defineTool({
    name: "run_autonomic_now",
    description: 'Trigger a manual one-shot run for an autonomic (origin: "gateway").',
    input: RunNowInput,
    riskLevel: "medium",
    mutatesExternalState: true,
    handler: async (args) => {
      const parsed = parseJsonObject(args.variableValuesJson, "variableValuesJson");
      if (!parsed.ok) return parsed.error;
      const variableValues: Record<string, string | number> = {};
      if (parsed.value) {
        for (const [k, v] of Object.entries(parsed.value)) {
          if (typeof v === "string" || typeof v === "number") variableValues[k] = v;
        }
      }
      const result = await gateway.triggerNow(args.id, Object.keys(variableValues).length > 0 ? variableValues : undefined);
      if ("error" in result) return `error: ${result.error}`;
      onMutated?.({ action: "run", id: result.agentId });
      return JSON.stringify({ triggered: true, runId: result.runId, agentId: result.agentId });
    },
  });

  const deleteTool = defineTool({
    name: "delete_autonomic",
    description: "Stop and permanently delete a configured autonomic. Always requires explicit user approval.",
    input: DeleteInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    handler: async (args) => {
      const res = deleteAutonomic(db, gateway, args.id);
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      onMutated?.({ action: "delete", id: res.id });
      return JSON.stringify({ deleted: true, id: res.id });
    },
  });

  const ENUM_HINTS: Readonly<Record<string, string[]>> = {
    policyPosture: ["deny", "allow"],
    triggerMode: ["manual", "schedule", "event"],
    status: ["active", "paused"],
    strategy: [...AUTONOMIC_STRATEGIES],
    tierProfile: [...AUTONOMIC_TIER_PROFILES],
  };

  const withLocalModelHints = (tool: DefinedTool): DefinedTool => ({
    ...tool,
    definition: {
      ...tool.definition,
      parameters: tool.definition.parameters.map((p) => {
        const enumHint = ENUM_HINTS[p.name];
        const next = p.type === "array" && !p.items ? { ...p, items: { type: "string" } } : p;
        return enumHint && !next.enum ? { ...next, enum: [...enumHint] } : next;
      }),
    },
  });

  return [
    listTool,
    withLocalModelHints(createTool),
    withLocalModelHints(updateTool),
    simulateTool,
    runNowTool,
    deleteTool,
    ...makeTriggersChatTools({ db, inboxOpts, onMutated }),
    ...makeFleetTeamChatTools({ db, onMutated }),
    ...makeBotWorkersChatTools({ db, onMutated, hasDynamicSubAgents: deps.hasDynamicSubAgents }),
    ...makeMemoryChatTools({ inspector: deps.memoryInspector ?? new MemoryInspector(), db }),
  ];
}

/** True when a chat session is an Orchestrator Autonomic's Home Chat. */
export function isOrchestratorHomeChat(
  cfg: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return cfg?.isBotHomeChat === true && cfg?.botRole === "orchestrator";
}

/** Compose `agentControl`, on-demand Autonomics host tools, or lazy MCP loader tools without growing `chat-session-service.ts`. */
export function composeChatControlExtensions(params: {
  readonly sessionId: string;
  readonly agentControl: boolean;
  readonly autonomicsOnDemand?: boolean;
  readonly posture?: ToolPosture | undefined;
  readonly turnState?: AutonomicsTurnState | undefined;
  readonly sessionControl: SessionControlPort | undefined;
  readonly autonomicsControl: AutonomicsChatToolsDeps | undefined;
  readonly defaultProvider?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly lazyMcp?: {
    readonly db: ChatTurnsDb;
    readonly state: McpLazyTurnState;
    readonly agentConfig: Record<string, unknown>;
    readonly onLoaded?: (() => void) | undefined;
    readonly hydrateServer?: ((serverId: string) => Promise<import("./mcp-lazy-loader.js").HydrateMcpServerResult>) | undefined;
    readonly onHydrationStatus?: ((serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void) | undefined;
    readonly liveStatus?: import("./mcp-lazy-loader.js").LazyMcpLiveStatus | undefined;
  };
}): {
  readonly extraTools: readonly DefinedTool[];
  readonly systemLines: readonly string[];
  readonly availableLazyServers?: () => ReadonlyArray<AvailableLazyServer>;
} {
  const extraTools: DefinedTool[] = [];
  const systemLines: string[] = [];
  if (params.agentControl && params.sessionControl) {
    extraTools.push(makeSessionControlTool(params.sessionId, params.sessionControl));
    systemLines.push(SESSION_CONTROL_SYSTEM_LINE);
  }
  const autonomicsActive = params.turnState
    ? params.turnState.isAutonomicsActive(params.sessionId, params.lazyMcp?.db)
    : params.autonomicsOnDemand === true;
  const agentCfg = params.lazyMcp?.agentConfig;
  const effectivePosture: ToolPosture =
    params.posture ?? (agentCfg ? resolveToolPosture(agentCfg) : "explicit");
  const isReadOnly = effectivePosture === "read-only";
  const isBotHomeChat = agentCfg?.isBotHomeChat === true;
  const botRole = typeof agentCfg?.botRole === "string" ? agentCfg.botRole : undefined;
  const botId = typeof agentCfg?.botId === "string" ? agentCfg.botId : undefined;
  const orchestratorHome = isOrchestratorHomeChat(agentCfg);
  const dsaRaw = agentCfg?.dynamicSubAgents;
  const dynamicSubAgentsEnabled = !isReadOnly && (dsaRaw === true || (typeof dsaRaw === "object" && dsaRaw !== null && !Array.isArray(dsaRaw) && (dsaRaw as { enabled?: unknown }).enabled === true));
  // Orchestrator Home Chats attach full Cortex orchestration + worker tools by default on turn 1
  // (not gated on a brittle keyword regex) so they can scaffold peer Autonomics, Reflexes, and workers immediately.
  const fullAutonomicsAttached = Boolean(
    params.autonomicsControl && (params.agentControl || autonomicsActive || orchestratorHome),
  );
  if (fullAutonomicsAttached && params.autonomicsControl) {
    const mergedDeps: AutonomicsChatToolsDeps = {
      ...params.autonomicsControl,
      ...(params.defaultProvider !== undefined ? { defaultProvider: params.defaultProvider } : {}),
      ...(params.defaultModel !== undefined ? { defaultModel: params.defaultModel } : {}),
      hasDynamicSubAgents: dynamicSubAgentsEnabled,
    };
    const autonomicsTools = makeAutonomicsChatTools(mergedDeps);
    if (isReadOnly) {
      extraTools.push(...autonomicsTools.filter((t) => !isMutatingToolName(t.definition.name)));
    } else {
      extraTools.push(...autonomicsTools);
      systemLines.push(AUTONOMICS_SYSTEM_LINE);
    }
  }
  // Orchestrator Bots immediately surface worker tools without requiring explicit user keywords or discover-tools.
  const attachOrchestratorWorkers = Boolean(
    isBotHomeChat && botRole === "orchestrator" && params.autonomicsControl && !fullAutonomicsAttached,
  );
  if (attachOrchestratorWorkers && params.autonomicsControl) {
    const workerTools = makeBotWorkersChatTools({
      db: params.autonomicsControl.db,
      onMutated: params.autonomicsControl.onMutated,
      hasDynamicSubAgents: dynamicSubAgentsEnabled,
    });
    extraTools.push(
      ...(isReadOnly ? workerTools.filter((t) => !isMutatingToolName(t.definition.name)) : workerTools),
    );
  }
  if (isBotHomeChat && (botRole === "orchestrator" || dynamicSubAgentsEnabled) && !isReadOnly) {
    systemLines.push(
      ...buildBotDelegationSystemLines({
        role: botRole,
        dynamicSubAgents: dynamicSubAgentsEnabled,
        botId,
        hasWorkerTools: fullAutonomicsAttached || attachOrchestratorWorkers,
      }),
    );
  }
  const deskDeps = params.autonomicsControl?.desk;
  if (deskDeps && params.turnState) {
    const activeDeskPacks = params.turnState.deskPacks(params.sessionId, params.lazyMcp?.db);
    if (activeDeskPacks.length > 0) {
      const deskExt = composeDeskChatExtensions({
        activePacks: activeDeskPacks,
        deps: deskDeps,
        defaultProvider: params.defaultProvider,
        defaultModel: params.defaultModel,
      });
      extraTools.push(...deskExt.extraTools);
      systemLines.push(...deskExt.systemLines);
    }
  }
  let lazyServersProvider: (() => ReadonlyArray<AvailableLazyServer>) | undefined;
  if (params.lazyMcp) {
    const lazyMcp = params.lazyMcp;
    const posture = resolveToolPosture(lazyMcp.agentConfig);
    const configuredMcpIds = Array.isArray(lazyMcp.agentConfig.mcpServerIds)
      ? lazyMcp.agentConfig.mcpServerIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    const mcpExt = composeLazyMcpExtensions({
      sessionId: params.sessionId,
      db: lazyMcp.db,
      state: lazyMcp.state,
      posture,
      connectedServerIds: configuredMcpIds,
      onLoaded: lazyMcp.onLoaded,
      ...(lazyMcp.hydrateServer ? { hydrateServer: lazyMcp.hydrateServer } : {}),
      ...(lazyMcp.onHydrationStatus ? { onHydrationStatus: lazyMcp.onHydrationStatus } : {}),
      ...(lazyMcp.liveStatus ? { liveHydration: true } : {}),
    });
    extraTools.push(...mcpExt.extraTools);
    systemLines.push(...mcpExt.systemLines);
    if (posture !== "explicit") {
      lazyServersProvider = () => {
        const live = lazyMcp.liveStatus;
        const loadedIds = live
          ? new Set([...configuredMcpIds, ...live.mountedServerIds])
          : new Set([...configuredMcpIds, ...lazyMcp.state.loadedIds(params.sessionId, lazyMcp.db)]);
        return availableLazyServers(lazyMcp.db, loadedIds, {
          ...(live ? { pendingServerIds: live.pendingServerIds, failedServers: live.failedServers } : {}),
        });
      };
    }
  }
  return {
    extraTools,
    systemLines,
    ...(lazyServersProvider ? { availableLazyServers: lazyServersProvider } : {}),
  };
}

/** Attach the bundled `cortex-orchestration` and active desk skill paths for this build. */
export function resolveChatOrchestrationSkills(
  skills: CortexSkillsConfig,
  opts: {
    readonly agentControl: boolean;
    readonly autonomicsOnDemand: boolean;
    readonly orchestratorHome?: boolean | undefined;
    readonly attached: boolean;
    readonly posture?: ToolPosture | undefined;
    readonly deskPacks?: readonly DeskSkillPackName[] | undefined;
  },
): CortexSkillsConfig {
  let next = skills;
  const orchestrationAttached =
    opts.attached &&
    opts.posture !== "read-only" &&
    (opts.agentControl || opts.autonomicsOnDemand || opts.orchestratorHome === true);
  if (orchestrationAttached) {
    next = withCortexOrchestrationSkill(next, { pin: opts.autonomicsOnDemand && !opts.agentControl && opts.orchestratorHome !== true });
  } else if (opts.posture === "read-only") next = withoutCortexOrchestrationSkillPin(next);
  if (opts.attached && opts.deskPacks && opts.deskPacks.length > 0) {
    next = withDeskSkills(next, opts.deskPacks, { pin: true });
  }
  return next;
}

const AUTONOMICS_TOOL_NAME_SET: ReadonlySet<string> = new Set(AUTONOMICS_TOOL_NAMES);
const isOrchestrationSkill = (name: string): boolean =>
  name.toLowerCase() === CORTEX_ORCHESTRATION_SKILL_NAME;

/**
 * Inspect persisted session turns to determine whether this session previously
 * activated `cortex-orchestration`, used any autonomics tool, or asked an
 * autonomics orchestration request (surviving server restarts).
 */
export function hasPersistedAutonomicsActivation(turns: readonly ChatTurnRow[]): boolean {
  for (const turn of turns) {
    if (turn.toolsUsed?.some((name) => AUTONOMICS_TOOL_NAME_SET.has(name))) return true;
    const calls = turn.trace?.toolCalls;
    if (calls?.some((c) => AUTONOMICS_TOOL_NAME_SET.has(c.name))) return true;
    const skills = turn.trace?.skills;
    if (skills?.activations.some((a) => isOrchestrationSkill(a.name))) return true;
    if (skills?.pinned.some((p) => isOrchestrationSkill(p))) return true;
    if (turn.role === "user" && isAutonomicsOrchestrationIntent(turn.content)) return true;
  }
  return false;
}

/** Tracks per-session on-demand Autonomics + desk pack attachment and rehydrates from persisted turns across restarts. */
export class AutonomicsTurnState {
  private readonly active = new Set<string>();
  private readonly hydrated = new Set<string>();
  private readonly desk = new DeskTurnState();
  private readonly turnBuiltinPins = new Map<string, readonly string[]>();

  /** Rehydrate sticky state from `cortex_chat_turns` once per session after restart. */
  hydrateFromDb(sessionId: string, db: ChatTurnsDb): boolean {
    const hasDesk = this.desk.hydrateFromDb(sessionId, db).length > 0;
    if (this.active.has(sessionId)) return true;
    if (this.hydrated.has(sessionId)) return hasDesk;
    this.hydrated.add(sessionId);
    if (hasPersistedAutonomicsActivation(getChatTurns(db, sessionId))) {
      this.active.add(sessionId);
      return true;
    }
    return hasDesk;
  }

  isAutonomicsActive(sessionId: string, db?: ChatTurnsDb): boolean {
    if (this.active.has(sessionId)) return true;
    if (!this.hydrated.has(sessionId) && db) {
      this.hydrated.add(sessionId);
      if (hasPersistedAutonomicsActivation(getChatTurns(db, sessionId))) {
        this.active.add(sessionId);
        return true;
      }
    }
    return false;
  }

  /**
   * Mark `cortex-orchestration` active immediately in memory for a live session
   * (e.g. when `SkillActivated` fires mid-turn) so orchestration tools attach on
   * the next turn without requiring a server restart. Returns `true` on transition.
   */
  markAutonomicsActive(sessionId: string): boolean {
    if (this.active.has(sessionId)) return false;
    this.active.add(sessionId);
    return true;
  }

  deskPacks(sessionId: string, db?: ChatTurnsDb): readonly DeskSkillPackName[] {
    return this.desk.packs(sessionId, db);
  }

  /** Explicit per-turn `/skill cortex-*` pins requested on the current turn. */
  builtinPins(sessionId: string): readonly string[] {
    return this.turnBuiltinPins.get(sessionId) ?? [];
  }

  has(sessionId: string, db?: ChatTurnsDb): boolean {
    if (this.active.has(sessionId) || this.desk.hasAny(sessionId, db)) return true;
    return db ? this.hydrateFromDb(sessionId, db) : false;
  }

  forget(sessionId: string): void {
    this.active.delete(sessionId);
    this.hydrated.delete(sessionId);
    this.desk.forget(sessionId);
    this.turnBuiltinPins.delete(sessionId);
  }

  async prepare(
    sessionId: string,
    cfg: Record<string, unknown>,
    message: string,
    opts: {
      readonly pins?: readonly string[] | undefined;
      readonly attached: boolean;
      readonly db?: ChatTurnsDb | undefined;
      readonly evict: () => Promise<void>;
    },
  ): Promise<boolean> {
    const orchestratorHome = opts.attached && isOrchestratorHomeChat(cfg);
    const alreadyActive = opts.db ? this.isAutonomicsActive(sessionId, opts.db) : this.active.has(sessionId);
    const want =
      !orchestratorHome &&
      cfg.agentControl !== true &&
      shouldAttachAutonomicsForTurn({
        message,
        agentControl: false,
        pinnedSkills: opts.pins,
        attached: opts.attached,
        alreadyActive,
      });
    let evicted = false;
    const evictOnce = async (): Promise<void> => {
      if (evicted) return;
      evicted = true;
      await opts.evict();
    };
    const nextPins = [...new Set((opts.pins ?? []).map((p) => p.trim().toLowerCase()).filter((p) => p.startsWith("cortex-")))].sort();
    const prevPins = this.turnBuiltinPins.get(sessionId) ?? [];
    if (nextPins.join(",") !== prevPins.join(",")) {
      if (nextPins.length > 0) this.turnBuiltinPins.set(sessionId, nextPins);
      else this.turnBuiltinPins.delete(sessionId);
      await evictOnce();
    }
    if (!orchestratorHome && want !== alreadyActive) {
      want ? this.active.add(sessionId) : this.active.delete(sessionId);
      await evictOnce();
    }
    const deskActive = opts.attached
      ? await this.desk.prepare(sessionId, message, { pins: opts.pins, db: opts.db, evict: evictOnce })
      : [];
    return orchestratorHome || want || deskActive.length > 0;
  }
}
