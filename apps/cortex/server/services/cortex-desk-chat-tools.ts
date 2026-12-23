/**
 * Flat `Effect.Schema` Cortex Chat tools for the 4 progressive-disclosure desk
 * skill packs: `cortex-runs`, `cortex-inbox`, `cortex-mcp`, and
 * `cortex-settings`.
 *
 * Reuses existing server services/queries directly (zero duplicate business logic).
 * Security contract:
 * - Mutating/destructive tools and budget-cap updates always set `requiresApproval: true` and `riskLevel: "high"`.
 * - `list_mcp_servers`, `get_cortex_settings_summary`, and `update_cortex_preference` emit explicit
 *   allowlisted DTOs and never return or accept API keys, tokens, cookies, masked key strings, headers, or env values.
 */
import { Effect, Schema } from "effect";
import { defineTool, type DefinedTool } from "@reactive-agents/tools";
import { getChatTurns, type ChatTurnRow } from "../db/chat-queries.js";
import { deleteRun, getRecentRuns, getRunById } from "../db/queries.js";
import { getRunChildren } from "../db/lineage-queries.js";
import {
  deleteMcpServer,
  listCachedToolsForServers,
  listMcpServers,
  parseMcpConfig,
  setMcpServerEnabled,
} from "../db/mcp-queries.js";
import { projectBotInbox, type BotInboxOptions } from "./bot-inbox.js";
import { answerBotInboxGate } from "./bot-inbox-answer.js";
import {
  DESK_SKILL_PACK_NAMES,
  DESK_SKILL_TOOL_NAMES,
  matchDeskSkillPacks,
  normalizeDeskSkillPackName,
  resolveDeskPacksForTurn,
  type DeskSkillPackName,
} from "./cortex-desk-skills.js";
import { makeSettingsChatTools } from "./cortex-settings-chat-tools.js";
import { makeLabChatTools, type LabChatToolsDeps } from "./cortex-lab-chat-tools.js";
import type { CortexResourceName } from "./resource-events.js";
import type { McpServerTester } from "./mcp-server-test.js";
import { listConnectorGallery } from "./connector-gallery.js";
import type { ModelCalibrationReader } from "./model-calibration.js";
import type { ProviderKeyStore } from "./provider-key-store.js";
import type { RunCauseReport } from "./run-cause.js";

type DeskDb = Parameters<typeof getRecentRuns>[0];

/** Dependencies injected into the 4 Cortex Desk chat tool packs. */
export interface DeskChatToolsDeps {
  readonly db: DeskDb;
  readonly inboxOpts?: BotInboxOptions | undefined;
  readonly cancelRun?:
    | ((runId: string) => Promise<{ readonly ok: true; readonly outcome: string } | { readonly ok: false; readonly error: string }>)
    | undefined;
  readonly rerunRun?:
    | ((
        runId: string,
        changes?: {
          readonly provider?: string | undefined;
          readonly model?: string | undefined;
          readonly strategy?: string | undefined;
          readonly maxIterations?: number | undefined;
        },
      ) => Promise<{ readonly ok: true; readonly runId: string; readonly agentId: string } | { readonly ok: false; readonly error: string }>)
    | undefined;
  readonly diagnoseRun?: ((runId: string) => Promise<RunCauseReport | null>) | undefined;
  readonly testMcpServer?: McpServerTester | undefined;
  readonly connectedMcpServerNames?: ReadonlySet<string> | undefined;
  readonly getConnectedMcpServerNames?: (() => ReadonlySet<string>) | undefined;
  readonly keyStore?: ProviderKeyStore | null | undefined;
  readonly ollamaEndpoint?: (() => string) | undefined;
  readonly listOllamaModels?: ((endpoint: string) => Promise<readonly string[]>) | undefined;
  readonly voiceEnabled?: (() => { readonly stt: boolean; readonly tts: boolean }) | undefined;
  readonly webSearchEnabled?: (() => boolean) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly calibrationReader?: ModelCalibrationReader | undefined;
  readonly defaultProvider?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly onMutated?: ((pack: DeskSkillPackName, action: string, id: string) => void) | undefined;
  readonly onResourceMutated?: ((resource: CortexResourceName, action: string, id?: string) => void) | undefined;
  readonly stopAgentProcess?: LabChatToolsDeps["stopAgentProcess"];
  readonly agentRemoved?: LabChatToolsDeps["agentRemoved"];
  readonly setAgentSkillMode?: LabChatToolsDeps["setAgentSkillMode"];
  readonly runEvalCase?: LabChatToolsDeps["runEvalCase"];
}

const optStr = (description: string) => Schema.optional(Schema.String.annotations({ description }));
const optNum = (description: string) => Schema.optional(Schema.Number.annotations({ description }));

const EmptyInput = Schema.Struct({});

const ListRunsInput = Schema.Struct({
  status: optStr("Optional status filter: running, completed, failed, cancelled, paused, or stopped."),
  query: optStr("Optional case-insensitive substring match against runId, agentId, label, provider, or model."),
  limit: optNum("Maximum runs to return, clamped to [1, 50] (default 15)."),
});

const RunIdInput = Schema.Struct({
  runId: Schema.String.annotations({ description: "Cortex run id." }),
});

const RerunRunInput = Schema.Struct({
  runId: Schema.String.annotations({ description: "Origin Cortex run id to rerun (requires user approval)." }),
  provider: optStr("Optional provider override."),
  model: optStr("Optional model override."),
  strategy: optStr("Optional reasoning strategy override."),
  maxIterations: optNum("Optional iteration cap override (1–200)."),
});

const ListInboxInput = Schema.Struct({
  agentId: optStr("Optional agent id filter."),
  status: optStr("Optional work item status filter."),
  limit: optNum("Maximum items per section, clamped to [1, 50] (default 20)."),
});

const ResolveGateInput = Schema.Struct({
  gateId: Schema.String.annotations({ description: "Pending DecisionGate id to resolve (requires user approval)." }),
  action: Schema.Literal("approve", "deny", "answer").annotations({
    description: 'Action: "approve", "deny", or "answer".',
  }),
  note: optStr("Optional operator note or reason."),
  answer: optStr('Answer text when action is "answer".'),
});

const SetMcpEnabledInput = Schema.Struct({
  name: Schema.String.annotations({ description: "Saved MCP server name (requires user approval)." }),
  enabled: Schema.Boolean.annotations({ description: "True to enable, false to disable." }),
});

const McpNameInput = Schema.Struct({
  name: Schema.String.annotations({ description: "Saved MCP server name." }),
});

const ENUM_HINTS: Readonly<Record<string, readonly string[]>> = {
  action: ["approve", "deny", "answer"],
  status: ["running", "completed", "failed", "cancelled", "paused", "stopped"],
};

function withLocalModelHints(tool: DefinedTool): DefinedTool {
  return {
    ...tool,
    definition: {
      ...tool.definition,
      parameters: tool.definition.parameters.map((p) => {
        const enumHint = ENUM_HINTS[p.name];
        const next = p.type === "array" && !p.items ? { ...p, items: { type: "string" } } : p;
        return enumHint && !next.enum ? { ...next, enum: [...enumHint] } : next;
      }),
    },
  };
}

function clampLimit(raw: number | undefined, fallback: number, max = 50): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(raw)));
}

function errorMessageOf(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err) {
    return String((err as { readonly message?: unknown }).message);
  }
  return String(err);
}

function findMcpRowByName(db: DeskDb, name: string) {
  const target = name.trim();
  if (!target) return undefined;
  const rows = listMcpServers(db);
  return (
    rows.find((r) => r.name === target) ??
    rows.find((r) => r.name.toLowerCase() === target.toLowerCase())
  );
}

function makeRunsTools(deps: DeskChatToolsDeps): readonly DefinedTool[] {
  const listRunsTool = withLocalModelHints(
    defineTool({
      name: "list_runs",
      description: "List recent Cortex runs with status, provider/model, cost, and tokens.",
      input: ListRunsInput,
      riskLevel: "low",
      mutatesExternalState: false,
      handler: async (args) => {
        const limit = clampLimit(args.limit, 15);
        const statusFilter = args.status?.trim().toLowerCase();
        const query = args.query?.trim().toLowerCase();
        const rows = getRecentRuns(deps.db, 200);
        const filtered = rows.filter((r) => {
          if (statusFilter && r.status.toLowerCase() !== statusFilter) return false;
          if (query) {
            const hay = [r.runId, r.agentId, r.displayName ?? "", r.provider ?? "", r.model ?? ""]
              .join(" ")
              .toLowerCase();
            if (!hay.includes(query)) return false;
          }
          return true;
        });
        return JSON.stringify({
          totalMatched: filtered.length,
          runs: filtered.slice(0, limit).map((r) => ({
            runId: r.runId,
            agentId: r.agentId,
            ...(r.displayName ? { displayName: r.displayName } : {}),
            status: r.status,
            startedAt: r.startedAt,
            ...(r.completedAt !== undefined ? { completedAt: r.completedAt } : {}),
            ...(r.provider ? { provider: r.provider } : {}),
            ...(r.model ? { model: r.model } : {}),
            ...(r.strategy ? { strategy: r.strategy } : {}),
            tokensUsed: r.tokensUsed,
            costUsd: r.cost,
          })),
        });
      },
    }),
  );

  const getRunSummaryTool = defineTool({
    name: "get_run_summary",
    description: "Get bounded summary for one run: status, cost breakdown, failure cause (rax diagnose), and lineage.",
    input: RunIdInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const run = getRunById(deps.db, args.runId);
      if (!run) return `error: run "${args.runId}" not found.`;
      const children = getRunChildren(deps.db, args.runId);
      let cause: Record<string, unknown> | null = null;
      if (deps.diagnoseRun) {
        try {
          const report = await deps.diagnoseRun(args.runId);
          if (report?.available) {
            cause = {
              cause: report.cause,
              ...(report.subCause ? { subCause: report.subCause } : {}),
              headline: report.headline,
              confidence: report.confidence,
              verdict: report.attribution.verdict,
              reason: report.attribution.reason,
              nextActions: report.nextActions.slice(0, 3),
            };
          } else if (report) {
            cause = { available: false, reason: report.reason };
          }
        } catch (err) {
          cause = { available: false, reason: errorMessageOf(err) };
        }
      }
      return JSON.stringify({
        runId: run.runId,
        agentId: run.agentId,
        ...(run.displayName ? { displayName: run.displayName } : {}),
        status: run.status,
        startedAt: run.startedAt,
        ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
        ...(run.provider ? { provider: run.provider } : {}),
        ...(run.model ? { model: run.model } : {}),
        ...(run.strategy ? { strategy: run.strategy } : {}),
        cost: {
          usd: run.cost,
          complete: run.costComplete !== false,
          tokensUsed: run.tokensUsed,
        },
        ...(cause ? { cause } : {}),
        lineage: {
          parent: run.lineage ?? null,
          childrenCount: children.length,
          children: children.slice(0, 5).map((c) => ({
            runId: c.runId,
            status: c.status,
            kind: c.lineage.kind,
          })),
        },
      });
    },
  });

  const cancelRunTool = defineTool({
    name: "cancel_run",
    description: "Stop or terminate an active Cortex run. Always requires user approval.",
    input: RunIdInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    handler: async (args) => {
      if (!deps.cancelRun) return "error: run cancellation is not wired in this runtime.";
      const res = await deps.cancelRun(args.runId);
      if (!res.ok) return `error: ${res.error}`;
      deps.onMutated?.("cortex-runs", "cancel", args.runId);
      return JSON.stringify({ ok: true, runId: args.runId, outcome: res.outcome });
    },
  });

  const rerunRunTool = defineTool({
    name: "rerun_run",
    description: "Start a new rerun from a run's saved launch config. Always requires user approval.",
    input: RerunRunInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    handler: async (args) => {
      if (!deps.rerunRun) return "error: rerun is not wired in this runtime.";
      const res = await deps.rerunRun(args.runId, {
        ...(args.provider ? { provider: args.provider } : {}),
        ...(args.model ? { model: args.model } : {}),
        ...(args.strategy ? { strategy: args.strategy } : {}),
        ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
      });
      if (!res.ok) return `error: ${res.error}`;
      deps.onMutated?.("cortex-runs", "rerun", res.runId);
      return JSON.stringify({ ok: true, originRunId: args.runId, runId: res.runId, agentId: res.agentId });
    },
  });

  const deleteRunTool = defineTool({
    name: "delete_run",
    description: "Permanently delete a Cortex run record. Always requires user approval.",
    input: RunIdInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    destructive: true,
    handler: async (args) => {
      const deleted = deleteRun(deps.db, args.runId);
      if (!deleted) return `error: run "${args.runId}" not found.`;
      deps.onMutated?.("cortex-runs", "delete", args.runId);
      return JSON.stringify({ deleted: true, runId: args.runId });
    },
  });

  return [listRunsTool, getRunSummaryTool, cancelRunTool, rerunRunTool, deleteRunTool];
}

function makeInboxTools(deps: DeskChatToolsDeps): readonly DefinedTool[] {
  const listInboxTool = defineTool({
    name: "list_inbox_items",
    description: "List pending Bot Inbox DecisionGates, WorkItems, and active durable waits.",
    input: ListInboxInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const limit = clampLimit(args.limit, 20);
      const projection = await Effect.runPromise(
        projectBotInbox(
          deps.inboxOpts ?? { db: deps.db, ...(deps.env ? { env: deps.env } : {}) },
          {
            ...(args.agentId ? { agentId: args.agentId } : {}),
            ...(args.status ? { status: args.status as Parameters<typeof projectBotInbox>[1] extends infer Q ? (Q extends { readonly status?: infer S } ? S : never) : never } : {}),
            limit,
          },
        ),
      );
      return JSON.stringify({
        summary: projection.summary,
        decisionGates: projection.decisionGates.slice(0, limit).map((g) => ({
          gateId: g.gateId,
          workItemId: g.workItemId,
          kind: g.kind,
          status: g.status,
          prompt: g.prompt.slice(0, 240),
          createdAt: g.createdAt,
        })),
        workItems: projection.workItems.slice(0, limit).map((w) => ({
          workItemId: w.workItemId,
          agentId: w.agentId,
          title: w.title,
          status: w.status,
          pendingGateCount: w.pendingGateCount,
          ...(w.activeGateId ? { activeGateId: w.activeGateId } : {}),
          updatedAt: w.updatedAt,
        })),
        waits: projection.waits.slice(0, limit).map((w) => ({
          waitId: w.waitId,
          status: w.status,
          ...(w.workItemId ? { workItemId: w.workItemId } : {}),
          ...(w.runId ? { runId: w.runId } : {}),
        })),
        warningsCount: projection.warnings.length,
      });
    },
  });

  const resolveGateTool = withLocalModelHints(
    defineTool({
      name: "resolve_decision_gate",
      description: 'Approve, deny, or answer a pending DecisionGate. Always requires user approval.',
      input: ResolveGateInput,
      riskLevel: "high",
      requiresApproval: true,
      mutatesExternalState: true,
      handler: async (args) => {
        if (args.action === "answer" && (!args.answer || args.answer.trim() === "")) {
          return 'error: "answer" text is required when action is "answer".';
        }
        const decision =
          args.action === "approve" ? "approved" : args.action === "deny" ? "denied" : undefined;
        const result = await Effect.runPromise(
          answerBotInboxGate(
            args.gateId,
            {
              ...(decision ? { decision } : {}),
              ...(args.action === "answer" ? { answer: args.answer } : {}),
              ...(args.note ? { note: args.note } : {}),
              decidedBy: "cortex-chat",
            },
            deps.inboxOpts ?? { db: deps.db, ...(deps.env ? { env: deps.env } : {}) },
          ),
        );
        if (!result.ok) return `error: [${result.code}] ${result.error}`;
        deps.onMutated?.("cortex-inbox", args.action, args.gateId);
        return JSON.stringify({
          ok: true,
          gateId: result.gate.gateId,
          status: result.gate.status,
          idempotent: result.idempotent,
        });
      },
    }),
  );

  return [listInboxTool, resolveGateTool];
}

function makeMcpTools(deps: DeskChatToolsDeps): readonly DefinedTool[] {
  const listMcpTool = defineTool({
    name: "list_mcp_servers",
    description: "List saved MCP servers (name, enabled, connected, cachedToolCount, transport). Never returns env or header secrets.",
    input: EmptyInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async () => {
      const rows = listMcpServers(deps.db);
      const cached = listCachedToolsForServers(
        deps.db,
        rows.map((r) => r.server_id),
      );
      const countById = new Map<string, number>();
      for (const c of cached) {
        countById.set(c.server_id, (countById.get(c.server_id) ?? 0) + 1);
      }
      const connected =
        deps.getConnectedMcpServerNames?.() ?? deps.connectedMcpServerNames ?? new Set<string>();
      // Explicit allowlisted projection: never emit config_json, env, headers, endpoint, or args.
      const servers = rows.map((r) => {
        let transport = "unknown";
        try {
          transport = parseMcpConfig(r).transport ?? "unknown";
        } catch {
          transport = "invalid";
        }
        return {
          name: r.name,
          enabled: r.enabled !== 0,
          connected: connected.has(r.name),
          cachedToolCount: countById.get(r.server_id) ?? 0,
          transport,
          lastStatus: r.last_status,
          lastCheckedAt: r.last_checked_at,
        };
      });
      return JSON.stringify({ servers });
    },
  });

  const setEnabledTool = defineTool({
    name: "set_mcp_server_enabled",
    description: "Enable or disable a saved MCP server by name. Always requires user approval.",
    input: SetMcpEnabledInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    handler: async (args) => {
      const row = findMcpRowByName(deps.db, args.name);
      if (!row) return `error: MCP server "${args.name}" not found.`;
      const updated = setMcpServerEnabled(deps.db, row.server_id, args.enabled);
      if (!updated) return `error: could not update MCP server "${args.name}".`;
      deps.onMutated?.("cortex-mcp", args.enabled ? "enable" : "disable", row.name);
      return JSON.stringify({ ok: true, name: row.name, enabled: args.enabled });
    },
  });

  const testServerTool = defineTool({
    name: "test_mcp_server",
    description: "Probe a saved MCP server by name to verify connectivity. Always requires user approval.",
    input: McpNameInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    handler: async (args) => {
      if (!deps.testMcpServer) return "error: MCP server testing is not wired in this runtime.";
      const row = findMcpRowByName(deps.db, args.name);
      if (!row) return `error: MCP server "${args.name}" not found.`;
      const outcome = await deps.testMcpServer(row.server_id);
      if (!outcome) return `error: MCP server "${args.name}" not found.`;
      deps.onMutated?.("cortex-mcp", "test", row.name);
      if (!outcome.ok) {
        return JSON.stringify({
          ok: false,
          name: row.name,
          checkedAt: outcome.checkedAt,
          error: "probe failed",
          ...(outcome.authRequired ? { authRequired: true } : {}),
        });
      }
      return JSON.stringify({
        ok: true,
        name: row.name,
        checkedAt: outcome.checkedAt,
        toolCount: outcome.tools.length,
      });
    },
  });

  const deleteServerTool = defineTool({
    name: "delete_mcp_server",
    description: "Permanently delete a saved MCP server by name. Always requires user approval.",
    input: McpNameInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    destructive: true,
    handler: async (args) => {
      const row = findMcpRowByName(deps.db, args.name);
      if (!row) return `error: MCP server "${args.name}" not found.`;
      const deleted = deleteMcpServer(deps.db, row.server_id);
      if (!deleted) return `error: could not delete MCP server "${args.name}".`;
      deps.onMutated?.("cortex-mcp", "delete", row.name);
      return JSON.stringify({ deleted: true, name: row.name });
    },
  });

  const listConnectorPresetsTool = defineTool({
    name: "list_connector_presets",
    description:
      "List curated Cortex MCP connector presets (GitHub, Slack, Linear, Notion, Google, Discord, Playwright, Umami) merged with live status, Docker image refs, required credential key names, and webhook events. Never returns secret values.",
    input: Schema.Struct({
      category: optStr("Optional category filter: engineering, communication, knowledge, automation, or analytics."),
      query: optStr("Optional case-insensitive substring filter against id, name, tagline, Docker image, or webhook event."),
      dockerOnly: Schema.optional(
        Schema.Boolean.annotations({ description: "When true, return only connectors supporting Docker MCP images." }),
      ),
    }),
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const connected =
        deps.getConnectedMcpServerNames?.() ?? deps.connectedMcpServerNames ?? new Set<string>();
      let items = listConnectorGallery(deps.db, { connectedServerNames: connected });
      const cat = args.category?.trim().toLowerCase();
      if (cat) items = items.filter((i) => i.category === cat);
      if (args.dockerOnly === true) items = items.filter((i) => i.transports.includes("docker"));
      const q = args.query?.trim().toLowerCase();
      if (q) {
        items = items.filter((i) =>
          [
            i.id,
            i.name,
            i.tagline,
            i.dockerImage ?? "",
            ...i.webhookEvents.map((e) => e.eventName),
          ]
            .join(" ")
            .toLowerCase()
            .includes(q),
        );
      }
      // Explicit allowlisted projection: never emit raw env/header values.
      const presets = items.map((i) => ({
        id: i.id,
        name: i.name,
        tagline: i.tagline,
        category: i.category,
        status: i.status,
        transports: i.transports,
        recommendedTransport: i.recommendedTransport,
        isDocker: i.isDocker,
        ...(i.dockerImage ? { dockerImage: i.dockerImage } : {}),
        cachedToolCount: i.cachedToolCount,
        requiredEnv: i.requiredEnv,
        requiredHeaders: i.requiredHeaders,
        configuredEnvKeys: i.configuredEnvKeys,
        configuredHeaderKeys: i.configuredHeaderKeys,
        oauthSupported: i.oauthSupported,
        webhookEvents: i.webhookEvents.map((e) => ({
          eventName: e.eventName,
          webhookPath: e.defaultWebhookPath,
        })),
      }));
      return JSON.stringify({ presets });
    },
  });

  return [listMcpTool, listConnectorPresetsTool, setEnabledTool, testServerTool, deleteServerTool];
}

/** Build the flat `Effect.Schema` tools for the specified active desk packs. */
export function makeDeskChatTools(
  activePacks: readonly DeskSkillPackName[],
  deps: DeskChatToolsDeps,
): readonly DefinedTool[] {
  const out: DefinedTool[] = [];
  for (const pack of activePacks) {
    if (pack === "cortex-runs") out.push(...makeRunsTools(deps));
    else if (pack === "cortex-inbox") out.push(...makeInboxTools(deps));
    else if (pack === "cortex-mcp") out.push(...makeMcpTools(deps));
    else if (pack === "cortex-settings") out.push(...makeSettingsChatTools(deps));
    else if (pack === "cortex-lab") out.push(...makeLabChatTools(deps));
  }
  return out;
}

const PACK_SYSTEM_LINES: Readonly<Record<DeskSkillPackName, string>> = {
  "cortex-runs":
    "Cortex Runs tools are active (list_runs, get_run_summary, cancel_run, rerun_run, delete_run). Read first; cancel_run, rerun_run, and delete_run require user approval.",
  "cortex-inbox":
    "Cortex Inbox tools are active (list_inbox_items, resolve_decision_gate). List items first; resolve_decision_gate requires user approval.",
  "cortex-mcp":
    "Cortex MCP tools are active (list_mcp_servers, set_mcp_server_enabled, test_mcp_server, delete_mcp_server). Never expose secrets; mutating tools require user approval.",
  "cortex-settings":
    "Cortex Settings tools are active (get_cortex_settings_summary, get_model_calibration, update_cortex_preference, update_budget_limit). Never accept or expose secrets; report key state as booleans only; update_budget_limit requires user approval.",
  "cortex-lab":
    "Cortex Lab tools are active (list_lab_agents, save_lab_agent, delete_lab_agent, list_skills, delete_skill, set_agent_skill_mode, list_eval_cases, run_eval_case). Read first; never expose secrets; all mutating tools require user approval.",
};

/** Compose tools and system prompt lines ONLY for active desk skill packs. */
export function composeDeskChatExtensions(params: {
  readonly activePacks: readonly DeskSkillPackName[];
  readonly deps: DeskChatToolsDeps;
  readonly defaultProvider?: string | undefined;
  readonly defaultModel?: string | undefined;
}): { readonly extraTools: readonly DefinedTool[]; readonly systemLines: readonly string[] } {
  if (params.activePacks.length === 0) return { extraTools: [], systemLines: [] };
  const mergedDeps: DeskChatToolsDeps = {
    ...params.deps,
    ...(params.defaultProvider !== undefined ? { defaultProvider: params.defaultProvider } : {}),
    ...(params.defaultModel !== undefined ? { defaultModel: params.defaultModel } : {}),
  };
  return {
    extraTools: makeDeskChatTools(params.activePacks, mergedDeps),
    systemLines: params.activePacks.map((p) => PACK_SYSTEM_LINES[p]),
  };
}

const TOOL_TO_PACK = new Map<string, DeskSkillPackName>();
for (const pack of DESK_SKILL_PACK_NAMES) {
  for (const tool of DESK_SKILL_TOOL_NAMES[pack]) {
    TOOL_TO_PACK.set(tool, pack);
  }
}

/**
 * Inspect persisted session turns to rehydrate sticky desk skill pack activations
 * across cold server restarts.
 */
export function hasPersistedDeskActivations(turns: readonly ChatTurnRow[]): readonly DeskSkillPackName[] {
  const found = new Set<DeskSkillPackName>();
  for (const turn of turns) {
    for (const name of turn.toolsUsed ?? []) {
      const pack = TOOL_TO_PACK.get(name);
      if (pack) found.add(pack);
    }
    for (const call of turn.trace?.toolCalls ?? []) {
      const pack = TOOL_TO_PACK.get(call.name);
      if (pack) found.add(pack);
    }
    const skills = turn.trace?.skills;
    for (const act of skills?.activations ?? []) {
      const normalized = normalizeDeskSkillPackName(act.name);
      if (normalized) found.add(normalized);
    }
    for (const pin of skills?.pinned ?? []) {
      const normalized = normalizeDeskSkillPackName(pin);
      if (normalized) found.add(normalized);
    }
    if (turn.role === "user") {
      for (const pack of matchDeskSkillPacks(turn.content)) found.add(pack);
    }
  }
  return DESK_SKILL_PACK_NAMES.filter((name) => found.has(name));
}

type ChatTurnsDb = Parameters<typeof getChatTurns>[0];

/** Tracks per-session sticky desk pack activations and rehydrates from `cortex_chat_turns`. */
export class DeskTurnState {
  private readonly active = new Map<string, Set<DeskSkillPackName>>();
  private readonly hydrated = new Set<string>();

  /** Rehydrate sticky pack state from `cortex_chat_turns` once per session after restart. */
  hydrateFromDb(sessionId: string, db: ChatTurnsDb): readonly DeskSkillPackName[] {
    if (this.hydrated.has(sessionId)) {
      return this.packsFromMemory(sessionId);
    }
    this.hydrated.add(sessionId);
    const persisted = hasPersistedDeskActivations(getChatTurns(db, sessionId));
    if (persisted.length > 0) {
      this.active.set(sessionId, new Set(persisted));
    }
    return this.packsFromMemory(sessionId);
  }

  private packsFromMemory(sessionId: string): readonly DeskSkillPackName[] {
    const set = this.active.get(sessionId);
    if (!set || set.size === 0) return [];
    return DESK_SKILL_PACK_NAMES.filter((name) => set.has(name));
  }

  packs(sessionId: string, db?: ChatTurnsDb): readonly DeskSkillPackName[] {
    if (!this.hydrated.has(sessionId) && db) {
      return this.hydrateFromDb(sessionId, db);
    }
    return this.packsFromMemory(sessionId);
  }

  hasAny(sessionId: string, db?: ChatTurnsDb): boolean {
    return this.packs(sessionId, db).length > 0;
  }

  forget(sessionId: string): void {
    this.active.delete(sessionId);
    this.hydrated.delete(sessionId);
  }

  async prepare(
    sessionId: string,
    message: string,
    opts: {
      readonly pins?: readonly string[] | undefined;
      readonly db?: ChatTurnsDb | undefined;
      readonly evict: () => Promise<void>;
    },
  ): Promise<readonly DeskSkillPackName[]> {
    const prev = this.packs(sessionId, opts.db);
    const next = resolveDeskPacksForTurn({
      message,
      activePacks: prev,
      pinnedSkills: opts.pins,
    });
    const changed = next.length !== prev.length || next.some((p, i) => p !== prev[i]);
    if (changed) {
      this.active.set(sessionId, new Set(next));
      await opts.evict();
    }
    return next;
  }
}
