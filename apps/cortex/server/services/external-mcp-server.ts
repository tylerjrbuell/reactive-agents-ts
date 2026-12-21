/**
 * Opt-in External Cortex MCP Server facade (`POST /mcp`).
 *
 * Delegates 100% of business logic to Cortex's shared Effect-TS services
 * (`autonomics`, `triggers`, `store-service`, `runner-service`, `run-cause`,
 * `run-facts-reader`, `bot-inbox`, `bot-inbox-answer`, `preferences`,
 * `ollama-cloud`, `provider-key-store`, `secret-scrub`) with zero duplicate
 * SQL or domain rules.
 *
 * Security model:
 * - Read-only by default (`scopes: ["read"]`).
 * - Write tools are only registered and callable when `"write"` is explicitly enabled.
 * - Defense-in-depth secret sanitization (`sanitizeMcpPayload`) wraps every response.
 */
import {
  INVALID_PARAMS,
  ProtocolError,
  Server,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/server";
import type { DecisionGateApprovalChoice } from "@reactive-agents/runtime";
import { Effect, Either, Layer, Option } from "effect";
import type { CortexMcpScope, RunId } from "../types.js";
import { effectiveApprovalPolicy } from "./approval-policy.js";
import {
  createAutonomic,
  listAutonomics,
  updateAutonomic,
  type AutonomicsDb,
  type AutonomicsGateway,
  type CreateAutonomicInput,
  type UpdateAutonomicInput,
} from "./autonomics.js";
import {
  clampInboxLimit,
  getBotInboxWorkItemDetail,
  isDecisionGateStatus,
  isStimulusOutcome,
  isWorkItemStatus,
  projectBotInbox,
  type BotInboxOptions,
  type BotInboxQuery,
} from "./bot-inbox.js";
import { answerBotInboxGate, type AnswerBotInboxGateInput } from "./bot-inbox-answer.js";
import { blockedAsValue } from "./budget-gate.js";
import { effectiveDurableRuns } from "./durable-default.js";
import {
  OLLAMA_CLOUD_ENDPOINT,
  effectiveOllamaEndpoint,
  isLoopbackEndpoint,
  isOllamaCloud,
  type OllamaEndpointStore,
} from "./ollama-cloud.js";
import { projectPolicyAuditLog } from "./policy-audit.js";
import { getPreferences, patchPreferences, validatePreferencesPatch } from "./preferences.js";
import type { ProviderKeyStore } from "./provider-key-store.js";
import { emitResourceChanged } from "./resource-events.js";
import type { RunCauseReader } from "./run-cause.js";
import { runControlAck } from "./run-control-ack.js";
import type { RunFactsReader } from "./run-facts-reader.js";
import { CortexRunnerService, type LaunchParams } from "./runner-service.js";
import { scrubSecrets } from "./secret-scrub.js";
import { CortexStoreService } from "./store-service.js";
import { strategyConflictBodyOf } from "./strategy-conflict-guard.js";
import {
  EVENT_CATALOG,
  createTrigger,
  getTrigger,
  listTriggerFirings,
  listTriggers,
  toggleTrigger,
  updateTrigger,
} from "./triggers.js";
import { checkWorkspaceDir } from "./workspace-dir.js";

/** Read-only MCP tool names exposed when `"read"` scope is enabled (default). */
export const CORTEX_MCP_READ_TOOLS = [
  "cortex_list_bots",
  "cortex_get_bot",
  "cortex_list_triggers",
  "cortex_get_trigger",
  "cortex_list_trigger_firings",
  "cortex_list_runs",
  "cortex_get_run",
  "cortex_get_run_assessment",
  "cortex_list_inbox",
  "cortex_get_inbox_work_item",
  "cortex_get_settings",
] as const;

/** Write MCP tool names exposed only when `"write"` scope is explicitly enabled. */
export const CORTEX_MCP_WRITE_TOOLS = [
  "cortex_create_bot",
  "cortex_update_bot",
  "cortex_create_trigger",
  "cortex_update_trigger",
  "cortex_toggle_trigger",
  "cortex_start_run",
  "cortex_stop_run",
  "cortex_answer_inbox_gate",
  "cortex_update_settings",
] as const;

/** Union of read-only Cortex MCP tool names. */
export type CortexMcpReadToolName = (typeof CORTEX_MCP_READ_TOOLS)[number];
/** Union of write Cortex MCP tool names. */
export type CortexMcpWriteToolName = (typeof CORTEX_MCP_WRITE_TOOLS)[number];
/** Union of all Cortex MCP tool names. */
export type CortexMcpToolName = CortexMcpReadToolName | CortexMcpWriteToolName;

const READ_TOOL_SET: ReadonlySet<string> = new Set(CORTEX_MCP_READ_TOOLS);
const WRITE_TOOL_SET: ReadonlySet<string> = new Set(CORTEX_MCP_WRITE_TOOLS);

/** True when `toolName` is a Cortex write MCP tool requiring `"write"` scope. */
export function isCortexMcpWriteTool(toolName: string): toolName is CortexMcpWriteToolName {
  return WRITE_TOOL_SET.has(toolName);
}

/** True when `toolName` is a Cortex read-only MCP tool. */
export function isCortexMcpReadTool(toolName: string): toolName is CortexMcpReadToolName {
  return READ_TOOL_SET.has(toolName);
}

// ─── Secret-Safe Defense-in-Depth ───────────────────────────────────────────

/** Replacement marker used for redacted secret fields and token prefixes. */
export const MCP_REDACTED = "[REDACTED]";

const NON_SECRET_TOKEN_COUNT_RE =
  /^(?:(?:max|min|total|input|output|prompt|completion|cached)tokens?|tokens?(?:used|count|limit|budget|persecond|rate))$/i;

const SECRET_FIELD_KEY_RE =
  /(?:api[_-]?key|secret|password|passwd|authorization|auth[_-]?header|bearer|private[_-]?key|credentials|env[_-]?secrets|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?token|bot[_-]?token|session[_-]?token|[_-]token$|^token$)/i;

const SECRET_VALUE_PATTERNS: readonly Readonly<{ readonly re: RegExp; readonly replace: string }>[] = [
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: `Bearer ${MCP_REDACTED}` },
  { re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, replace: `Basic ${MCP_REDACTED}` },
  { re: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replace: MCP_REDACTED },
  { re: /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, replace: MCP_REDACTED },
  { re: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, replace: MCP_REDACTED },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: MCP_REDACTED },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: MCP_REDACTED },
];

function isSecretFieldKey(key: string): boolean {
  if (NON_SECRET_TOKEN_COUNT_RE.test(key)) return false;
  return SECRET_FIELD_KEY_RE.test(key);
}

function sanitizeString(input: string): string {
  let out = input;
  for (const { re, replace } of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

function isPlainObject(node: unknown): node is Record<string, unknown> {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return false;
  const proto = Object.getPrototypeOf(node);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively sanitize an MCP response payload:
 * 1. Runs `scrubSecrets` (replacing any registered `{{secret.NAME}}` values).
 * 2. Redacts values under secret/credential object keys (while preserving token count metrics).
 * 3. Redacts common secret string prefixes (`sk-`, `ghp_`, `xoxb-`, `Bearer `, `AIza...`).
 */
export function sanitizeMcpPayload<T>(value: T): T {
  const scrubbed = scrubSecrets(value);
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") return sanitizeString(node);
    if (Array.isArray(node)) return node.map(visit);
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        if (isSecretFieldKey(k)) {
          out[k] = MCP_REDACTED;
        } else {
          out[k] = visit(v);
        }
      }
      return out;
    }
    return node;
  };
  return visit(scrubbed) as T;
}

// ─── Dependencies & Tool Catalog ────────────────────────────────────────────

/** Shared Cortex services injected into the external MCP server facade. */
export interface ExternalMcpDeps {
  readonly db: AutonomicsDb;
  readonly gateway: AutonomicsGateway;
  readonly storeLayer: Layer.Layer<CortexStoreService>;
  readonly runnerLayer: Layer.Layer<CortexRunnerService>;
  readonly runCauseReader: RunCauseReader;
  readonly runFactsReader?: RunFactsReader;
  readonly inboxOpts: BotInboxOptions;
  readonly providerKeys: ProviderKeyStore;
  readonly ollamaEndpoint: OllamaEndpointStore;
  readonly version?: string;
}

const mcpTool = (
  name: CortexMcpToolName,
  title: string,
  description: string,
  properties: NonNullable<Tool["inputSchema"]["properties"]> = {},
  required?: readonly string[],
): Tool => ({
  name,
  title,
  description,
  inputSchema: { type: "object", properties, ...(required && required.length > 0 ? { required: [...required] } : {}) },
});

const READ_TOOL_DEFS: readonly Tool[] = [
  mcpTool("cortex_list_bots", "List Cortex Bots", "List all configured Cortex bots (autonomics) with their status, policy summary, and live run rollups."),
  mcpTool("cortex_get_bot", "Get Cortex Bot", "Get one Cortex bot by ID along with its recent policy audit log entries.", {
    botId: { type: "string", minLength: 1, description: "Bot (autonomic) ID." },
    auditLimit: { type: "number", minimum: 1, maximum: 200, description: "Max policy audit entries (default 25)." },
  }, ["botId"]),
  mcpTool("cortex_list_triggers", "List Cortex Triggers", "List configured triggers and the event catalog. Optionally filter by autonomicId (bot ID).", {
    autonomicId: { type: "string", description: "Optional bot ID to filter triggers." },
  }),
  mcpTool("cortex_get_trigger", "Get Cortex Trigger", "Get one trigger by ID.", {
    triggerId: { type: "string", minLength: 1, description: "Trigger ID." },
  }, ["triggerId"]),
  mcpTool("cortex_list_trigger_firings", "List Trigger Firings", "List recent trigger firing history, optionally filtered by autonomicId and/or triggerId.", {
    autonomicId: { type: "string", description: "Optional bot ID filter." },
    triggerId: { type: "string", description: "Optional trigger ID filter." },
    limit: { type: "number", minimum: 1, maximum: 200, description: "Max firings to return." },
  }),
  mcpTool("cortex_list_runs", "List Cortex Runs", "List recent agent runs recorded in Cortex.", {
    limit: { type: "number", minimum: 1, maximum: 200, description: "Max runs to return (default 50)." },
  }),
  mcpTool("cortex_get_run", "Get Cortex Run", "Get details, bounded events, and cause diagnosis for a single run ID.", {
    runId: { type: "string", minLength: 1, description: "Run ID." },
    eventLimit: { type: "number", minimum: 1, maximum: 500, description: "Max events to return (default 100)." },
  }, ["runId"]),
  mcpTool("cortex_get_run_assessment", "Get Run Assessment", "Get the failure cause/attribution assessment for a specific runId, or recent fleet run facts when runId is omitted.", {
    runId: { type: "string", description: "Optional run ID to diagnose. When omitted, returns aggregate run facts." },
    windowMs: { type: "number", minimum: 1, description: "Optional lookback window in ms for fleet facts." },
    limit: { type: "number", minimum: 1, maximum: 200, description: "Max runs to analyse for fleet facts (default 50)." },
  }),
  mcpTool("cortex_list_inbox", "List Bot Inbox", "List durable WorkItems, DecisionGates, Waits, and Stimuli from the Bot Inbox.", {
    agentId: { type: "string", description: "Optional agent/bot ID filter." },
    status: { type: "string", description: "Optional WorkItem status filter." },
    gateStatus: { type: "string", description: "Optional DecisionGate status filter." },
    outcome: { type: "string", description: "Optional Stimulus outcome filter." },
    limit: { type: "number", minimum: 1, maximum: 500, description: "Max items to return." },
  }),
  mcpTool("cortex_get_inbox_work_item", "Get Inbox Work Item", "Get detailed history (transitions, gates, waits, stimuli) for one Bot Inbox WorkItem.", {
    workItemId: { type: "string", minLength: 1, description: "WorkItem ID." },
  }, ["workItemId"]),
  mcpTool("cortex_get_settings", "Get Cortex Settings", "Get non-secret Cortex preferences, Ollama endpoint status, and masked provider key status (never raw keys)."),
];

const WRITE_TOOL_DEFS: readonly Tool[] = [
  mcpTool("cortex_create_bot", "Create Cortex Bot", "Create a new Cortex bot (autonomic) manifest. Requires write scope.", {
    id: { type: "string", minLength: 1, description: "Lowercase slug ID for the bot (e.g. 'ops-bot')." },
    name: { type: "string", minLength: 1, description: "Display name for the bot." },
    description: { type: "string", description: "Optional bot description." },
    provider: { type: "string", description: "Optional LLM provider." },
    model: { type: "string", description: "Optional model name." },
    systemPrompt: { type: "string", description: "Optional system prompt." },
    prompt: { type: "string", description: "Optional default task prompt." },
    toolPosture: { type: "string", enum: ["auto", "read-only", "explicit"], description: "Optional tool posture." },
    enabled: { type: "boolean", description: "Optional enabled state (default true)." },
    maxIterations: { type: "number", minimum: 1, description: "Optional max iterations." },
  }, ["id", "name"]),
  mcpTool("cortex_update_bot", "Update Cortex Bot", "Update an existing Cortex bot by ID. Requires write scope.", {
    botId: { type: "string", minLength: 1, description: "Bot ID to update." },
    patch: { type: "object", description: "Partial bot update fields." },
  }, ["botId", "patch"]),
  mcpTool("cortex_create_trigger", "Create Cortex Trigger", "Create a new trigger rule for a Cortex bot. Requires write scope.", {
    autonomicId: { type: "string", minLength: 1, description: "Target bot ID." },
    name: { type: "string", minLength: 1, description: "Trigger name." },
    kind: { type: "string", description: "Trigger kind (manual, cron, event, webhook, delta_poll, mcp_poll)." },
    enabled: { type: "boolean", description: "Whether enabled (default true)." },
    config: { type: "object", description: "Kind-specific trigger configuration." },
    matchers: { type: "object", description: "Optional matcher group." },
    flowControl: { type: "object", description: "Optional flow control settings." },
    promptTemplate: { type: "string", description: "Optional prompt template." },
  }, ["autonomicId", "name", "kind"]),
  mcpTool("cortex_update_trigger", "Update Cortex Trigger", "Update an existing trigger rule by ID. Requires write scope.", {
    triggerId: { type: "string", minLength: 1, description: "Trigger ID." },
    patch: { type: "object", description: "Partial trigger fields to update." },
  }, ["triggerId", "patch"]),
  mcpTool("cortex_toggle_trigger", "Toggle Cortex Trigger", "Enable or disable a trigger by ID. Requires write scope.", {
    triggerId: { type: "string", minLength: 1, description: "Trigger ID." },
    enabled: { type: "boolean", description: "Desired enabled state." },
  }, ["triggerId", "enabled"]),
  mcpTool("cortex_start_run", "Start Cortex Run", "Start a new Cortex agent run while preserving budget gates and approval policies. Requires write scope.", {
    prompt: { type: "string", minLength: 1, description: "Task prompt for the run." },
    provider: { type: "string", description: "Optional LLM provider." },
    model: { type: "string", description: "Optional model name." },
    agentName: { type: "string", description: "Optional display name." },
    strategy: { type: "string", description: "Optional reasoning strategy." },
    maxIterations: { type: "number", minimum: 1, description: "Optional max iterations." },
    systemPrompt: { type: "string", description: "Optional system prompt." },
    tools: { type: "array", items: { type: "string" }, description: "Optional tool allowlist." },
    workspace: { type: "string", description: "Optional working directory path." },
    budget: { type: "object", description: "Optional per-run token/cost budget cap." },
    approvalPolicy: { type: "object", description: "Optional approval policy override." },
    durableRuns: { type: "object", description: "Optional durable execution settings." },
    budgetOverrideToken: { type: "string", description: "Optional single-use budget override token." },
  }, ["prompt"]),
  mcpTool("cortex_stop_run", "Stop Cortex Run", "Stop an active run by ID. Requires write scope.", {
    runId: { type: "string", minLength: 1, description: "Run ID to stop." },
  }, ["runId"]),
  mcpTool("cortex_answer_inbox_gate", "Answer Inbox Decision Gate", "Answer a durable Bot Inbox DecisionGate (approve/deny or provide an answer). Requires write scope.", {
    gateId: { type: "string", minLength: 1, description: "DecisionGate ID." },
    decision: { type: "string", enum: ["approved", "denied"], description: "Approval decision." },
    answer: { description: "Optional structured or text answer." },
    expectedVersion: { type: "number", minimum: 1, description: "Optional WorkItem optimistic concurrency version." },
    note: { type: "string", description: "Optional operator note." },
    decidedBy: { type: "string", description: "Optional operator identifier." },
  }, ["gateId"]),
  mcpTool("cortex_update_settings", "Update Cortex Settings", "Update non-secret Cortex preferences (rejects any secret/key fields). Requires write scope.", {
    patch: { type: "object", description: "Partial non-secret preferences object." },
  }, ["patch"]),
];

// ─── Argument & Result Helpers ──────────────────────────────────────────────

function argsRecord(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (isPlainObject(raw)) return raw;
  throw new ProtocolError(INVALID_PARAMS, "Tool arguments must be a JSON object.");
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string" || val.trim() === "") {
    throw new ProtocolError(INVALID_PARAMS, `Missing or invalid "${key}" (expected non-empty string).`);
  }
  return val.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    throw new ProtocolError(INVALID_PARAMS, `Invalid "${key}" (expected string).`);
  }
  const t = val.trim();
  return t === "" ? undefined : t;
}

function optionalPositiveInt(
  args: Record<string, unknown>,
  key: string,
  max: number,
): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val) || val < 1) {
    throw new ProtocolError(INVALID_PARAMS, `Invalid "${key}" (expected positive number).`);
  }
  return Math.min(Math.floor(val), max);
}

function jsonResult(payload: unknown, isError = false): CallToolResult {
  const safe = sanitizeMcpPayload(payload);
  const structuredContent = isPlainObject(safe) ? safe : { result: safe };
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

function errorMessageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null && "message" in err) {
    const m = (err as { readonly message?: unknown }).message;
    if (typeof m === "string" && m.trim() !== "") return m;
  }
  return String(err);
}

function isProtocolError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { readonly code?: unknown }).code === "number" &&
    (err as { readonly name?: unknown }).name === "ProtocolError"
  );
}

function parseEventPayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// ─── Tool Execution ─────────────────────────────────────────────────────────

async function executeReadTool(
  name: CortexMcpReadToolName,
  args: Record<string, unknown>,
  deps: ExternalMcpDeps,
): Promise<CallToolResult> {
  switch (name) {
    case "cortex_list_bots": {
      const listed = await listAutonomics(deps.db, deps.gateway, deps.inboxOpts);
      return jsonResult({ bots: listed.autonomics, warnings: listed.warnings });
    }
    case "cortex_get_bot": {
      const botId = requiredString(args, "botId");
      const auditLimit = optionalPositiveInt(args, "auditLimit", 200) ?? 25;
      const listed = await listAutonomics(deps.db, deps.gateway, deps.inboxOpts);
      const bot = listed.autonomics.find((b) => b.id === botId);
      if (!bot) return jsonResult({ error: `Bot "${botId}" not found.`, code: "not-found" }, true);
      const audit = projectPolicyAuditLog(deps.db, { agentId: botId, limit: auditLimit });
      return jsonResult({ bot, audit });
    }
    case "cortex_list_triggers": {
      const autonomicId = optionalString(args, "autonomicId");
      const triggers = await Effect.runPromise(
        listTriggers(deps.db, autonomicId ? { autonomicId } : {}),
      );
      return jsonResult({ triggers, catalog: EVENT_CATALOG });
    }
    case "cortex_get_trigger": {
      const triggerId = requiredString(args, "triggerId");
      const trigger = await Effect.runPromise(getTrigger(deps.db, triggerId));
      if (!trigger) return jsonResult({ error: `Trigger "${triggerId}" not found.`, code: "not-found" }, true);
      return jsonResult({ trigger });
    }
    case "cortex_list_trigger_firings": {
      const autonomicId = optionalString(args, "autonomicId");
      const triggerId = optionalString(args, "triggerId");
      const limit = optionalPositiveInt(args, "limit", 200);
      const firings = await Effect.runPromise(
        listTriggerFirings(deps.db, {
          ...(autonomicId ? { autonomicId } : {}),
          ...(triggerId ? { triggerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
      return jsonResult({ firings });
    }
    case "cortex_list_runs": {
      const limit = optionalPositiveInt(args, "limit", 200) ?? 50;
      const runs = await Effect.runPromise(CortexStoreService.pipe(Effect.flatMap((s) => s.getRecentRuns(limit)), Effect.provide(deps.storeLayer)));
      return jsonResult({ runs });
    }
    case "cortex_get_run": {
      const runId = requiredString(args, "runId");
      const eventLimit = optionalPositiveInt(args, "eventLimit", 500) ?? 100;
      const [detailOpt, rawEvents, assessment] = await Promise.all([
        Effect.runPromise(CortexStoreService.pipe(Effect.flatMap((s) => s.getRunDetail(runId)), Effect.provide(deps.storeLayer))),
        Effect.runPromise(CortexStoreService.pipe(Effect.flatMap((s) => s.getRunEvents(runId)), Effect.provide(deps.storeLayer))),
        Effect.runPromise(deps.runCauseReader.causeOf(runId).pipe(Effect.catchAll(() => Effect.succeed({ available: false as const, reason: "no-trace" as const })))),
      ]);
      if (Option.isNone(detailOpt)) return jsonResult({ error: `Run "${runId}" not found.`, code: "not-found" }, true);
      const events = rawEvents.slice(0, eventLimit).map((ev) => ({ ts: ev.ts, type: ev.type, payload: parseEventPayload(ev.payload) }));
      return jsonResult({ run: detailOpt.value, events, eventsTruncated: rawEvents.length > eventLimit, assessment });
    }
    case "cortex_get_run_assessment": {
      const runId = optionalString(args, "runId");
      if (runId !== undefined) return jsonResult({ runId, assessment: await Effect.runPromise(deps.runCauseReader.causeOf(runId)) });
      if (!deps.runFactsReader) return jsonResult({ error: "Provide runId to assess a specific run.", code: "missing-run-id" }, true);
      const limit = optionalPositiveInt(args, "limit", 200) ?? 50;
      const windowMs = optionalPositiveInt(args, "windowMs", 365 * 24 * 60 * 60 * 1000);
      return jsonResult(await Effect.runPromise(deps.runFactsReader.read({ limit, budgetMs: 3_000, ...(windowMs !== undefined ? { windowMs } : {}) })));
    }
    case "cortex_list_inbox": {
      const agentId = optionalString(args, "agentId");
      const rawStatus = optionalString(args, "status");
      if (rawStatus !== undefined && !isWorkItemStatus(rawStatus)) {
        return jsonResult({ error: `Invalid status "${rawStatus}".`, code: "invalid-status" }, true);
      }
      const rawGateStatus = optionalString(args, "gateStatus");
      if (rawGateStatus !== undefined && !isDecisionGateStatus(rawGateStatus)) {
        return jsonResult({ error: `Invalid gateStatus "${rawGateStatus}".`, code: "invalid-gate-status" }, true);
      }
      const rawOutcome = optionalString(args, "outcome");
      if (rawOutcome !== undefined && !isStimulusOutcome(rawOutcome)) {
        return jsonResult({ error: `Invalid outcome "${rawOutcome}".`, code: "invalid-outcome" }, true);
      }
      const rawLimit = args.limit;
      const query: BotInboxQuery = {
        ...(agentId ? { agentId } : {}),
        ...(rawStatus && isWorkItemStatus(rawStatus) ? { status: rawStatus } : {}),
        ...(rawGateStatus && isDecisionGateStatus(rawGateStatus) ? { gateStatus: rawGateStatus } : {}),
        ...(rawOutcome && isStimulusOutcome(rawOutcome) ? { outcome: rawOutcome } : {}),
        ...(typeof rawLimit === "number" || typeof rawLimit === "string" ? { limit: clampInboxLimit(rawLimit) } : {}),
      };
      const projection = await Effect.runPromise(projectBotInbox(deps.inboxOpts, query));
      return jsonResult(projection);
    }
    case "cortex_get_inbox_work_item": {
      const workItemId = requiredString(args, "workItemId");
      const detail = await Effect.runPromise(getBotInboxWorkItemDetail(workItemId, deps.inboxOpts));
      if (!detail) {
        return jsonResult({ error: `Work item "${workItemId}" not found.`, code: "not-found" }, true);
      }
      return jsonResult(detail);
    }
    case "cortex_get_settings": {
      const preferences = await Effect.runPromise(getPreferences(deps.db));
      const effective = effectiveOllamaEndpoint();
      const ollama = {
        endpoint: deps.ollamaEndpoint.get() ?? null,
        effective,
        cloud: isOllamaCloud(effective),
        local: isLoopbackEndpoint(effective),
        cloudEndpoint: OLLAMA_CLOUD_ENDPOINT,
      };
      const keysRes = deps.providerKeys.list();
      const providerKeys = keysRes.ok ? keysRes.value : [];
      return jsonResult({ preferences, ollama, providerKeys });
    }
  }
}

async function executeWriteTool(
  name: CortexMcpWriteToolName,
  args: Record<string, unknown>,
  deps: ExternalMcpDeps,
): Promise<CallToolResult> {
  switch (name) {
    case "cortex_create_bot": {
      const id = requiredString(args, "id");
      const name = requiredString(args, "name");
      const input: CreateAutonomicInput = {
        ...args,
        id,
        name,
      };
      const res = await createAutonomic(deps.db, deps.gateway, input);
      if (!res.ok) return jsonResult({ error: res.error, code: res.code }, true);
      emitResourceChanged("autonomics", "create", res.entry.id);
      return jsonResult({ bot: res.entry });
    }
    case "cortex_update_bot": {
      const botId = requiredString(args, "botId");
      const patch = isPlainObject(args.patch) ? args.patch : undefined;
      if (!patch) {
        throw new ProtocolError(INVALID_PARAMS, 'Missing or invalid "patch" (expected JSON object).');
      }
      const res = await updateAutonomic(deps.db, deps.gateway, botId, patch as UpdateAutonomicInput);
      if (!res.ok) return jsonResult({ error: res.error, code: res.code }, true);
      emitResourceChanged("autonomics", "update", res.entry.id);
      return jsonResult({ bot: res.entry });
    }
    case "cortex_create_trigger": {
      const res = await Effect.runPromise(createTrigger(deps.db, args));
      if (!res.ok) return jsonResult({ error: res.error, code: res.code }, true);
      emitResourceChanged("autonomics", "trigger-create", res.trigger.id);
      return jsonResult({ trigger: res.trigger });
    }
    case "cortex_update_trigger": {
      const triggerId = requiredString(args, "triggerId");
      const patch = isPlainObject(args.patch) ? args.patch : undefined;
      if (!patch) {
        throw new ProtocolError(INVALID_PARAMS, 'Missing or invalid "patch" (expected JSON object).');
      }
      const res = await Effect.runPromise(updateTrigger(deps.db, triggerId, patch));
      if (!res.ok) return jsonResult({ error: res.error, code: res.code }, true);
      emitResourceChanged("autonomics", "trigger-update", res.trigger.id);
      return jsonResult({ trigger: res.trigger });
    }
    case "cortex_toggle_trigger": {
      const triggerId = requiredString(args, "triggerId");
      if (typeof args.enabled !== "boolean") {
        throw new ProtocolError(INVALID_PARAMS, 'Field "enabled" must be a boolean.');
      }
      const res = await Effect.runPromise(toggleTrigger(deps.db, triggerId, args.enabled));
      if (!res.ok) return jsonResult({ error: res.error, code: res.code }, true);
      emitResourceChanged("autonomics", "trigger-toggle", res.trigger.id);
      return jsonResult({ trigger: res.trigger });
    }
    case "cortex_start_run": {
      const prompt = requiredString(args, "prompt");
      const workspaceRaw = optionalString(args, "workspace");
      const ws = workspaceRaw ? checkWorkspaceDir(workspaceRaw) : undefined;
      if (ws && !ws.ok) {
        return jsonResult({ error: ws.error, code: "invalid-workspace" }, true);
      }
      const strategy = optionalString(args, "strategy");
      const approvalPolicyInput = isPlainObject(args.approvalPolicy) ? args.approvalPolicy : undefined;
      const tools = Array.isArray(args.tools)
        ? args.tools.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : undefined;
      const conflict = strategyConflictBodyOf({
        ...(strategy ? { strategy } : {}),
        ...(tools && tools.length > 0 ? { tools } : {}),
        ...(approvalPolicyInput ? { approvalPolicy: approvalPolicyInput } : {}),
      });
      if (conflict) {
        return jsonResult(conflict, true);
      }
      const approvalPolicy = effectiveApprovalPolicy({
        ...(approvalPolicyInput ? { approvalPolicy: approvalPolicyInput } : {}),
      });
      const durableInput = isPlainObject(args.durableRuns) ? args.durableRuns : undefined;
      const durableRuns = effectiveDurableRuns({
        ...(durableInput ? { durableRuns: durableInput } : {}),
      });
      const provider = optionalString(args, "provider");
      const model = optionalString(args, "model");
      const agentName = optionalString(args, "agentName");
      const systemPrompt = optionalString(args, "systemPrompt");
      const maxIterations = optionalPositiveInt(args, "maxIterations", 100);
      const budgetRaw = isPlainObject(args.budget) ? args.budget : undefined;
      const tokenLimit = typeof budgetRaw?.tokenLimit === "number" && budgetRaw.tokenLimit > 0 ? budgetRaw.tokenLimit : undefined;
      const costLimit = typeof budgetRaw?.costLimit === "number" && budgetRaw.costLimit > 0 ? budgetRaw.costLimit : undefined;
      const budget = tokenLimit !== undefined || costLimit !== undefined
        ? { ...(tokenLimit !== undefined ? { tokenLimit } : {}), ...(costLimit !== undefined ? { costLimit } : {}) }
        : undefined;
      const override = optionalString(args, "budgetOverrideToken");
      const launch: LaunchParams = {
        prompt,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(agentName ? { agentName } : {}),
        ...(strategy ? { strategy } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(maxIterations !== undefined ? { maxIterations } : {}),
        ...(tools && tools.length > 0 ? { tools } : {}),
        ...(ws?.ok ? { workspace: ws.path } : {}),
        ...(budget ? { budget } : {}),
        ...(approvalPolicy ? { approvalPolicy } : {}),
        ...(durableRuns ? { durableRuns } : {}),
        ...(override ? { budgetOverrideToken: override } : {}),
      };
      const out = await Effect.runPromise(
        CortexRunnerService.pipe(Effect.flatMap((r) => blockedAsValue(r.start(launch))), Effect.provide(deps.runnerLayer)),
      );
      if ("budgetBlocked" in out) return jsonResult({ error: "Budget limit reached", code: "budget-blocked", budgetBlocked: out.budgetBlocked }, true);
      emitResourceChanged("runs", "start", out.runId);
      return jsonResult(out);
    }
    case "cortex_stop_run": {
      const runId = requiredString(args, "runId");
      const ack = await Effect.runPromise(
        Effect.gen(function* () {
          const runner = yield* CortexRunnerService;
          const live = (yield* runner.getActive()).has(runId);
          const outcome = yield* runner.stop(runId as RunId);
          emitResourceChanged("runs", "stop", runId);
          return runControlAck("stop", runId, live, outcome, Date.now());
        }).pipe(Effect.provide(deps.runnerLayer)),
      );
      return jsonResult(ack);
    }
    case "cortex_answer_inbox_gate": {
      const gateId = requiredString(args, "gateId");
      const rawDecision = args.decision;
      if (rawDecision !== undefined && rawDecision !== "approved" && rawDecision !== "denied") {
        return jsonResult({ error: 'Invalid decision. Expected "approved" or "denied".', code: "invalid-decision" }, true);
      }
      const expectedVersion = optionalPositiveInt(args, "expectedVersion", 1_000_000);
      const note = optionalString(args, "note");
      const decidedBy = optionalString(args, "decidedBy");
      const input: AnswerBotInboxGateInput = {
        ...(rawDecision !== undefined ? { decision: rawDecision as DecisionGateApprovalChoice } : {}),
        ...(args.answer !== undefined ? { answer: args.answer } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(note ? { note } : {}),
        ...(decidedBy ? { decidedBy } : {}),
      };
      const result = await Effect.runPromise(answerBotInboxGate(gateId, input, deps.inboxOpts));
      if (!result.ok) {
        return jsonResult(
          {
            error: result.error,
            code: result.code,
            ...(result.gate !== undefined ? { gate: result.gate } : {}),
            ...(result.expectedVersion !== undefined ? { expectedVersion: result.expectedVersion } : {}),
            ...(result.actualVersion !== undefined ? { actualVersion: result.actualVersion } : {}),
          },
          true,
        );
      }
      emitResourceChanged("inbox", "answer", result.gate.gateId);
      return jsonResult({
        gate: result.gate,
        idempotent: result.idempotent,
        ...(result.workItemVersion !== undefined ? { workItemVersion: result.workItemVersion } : {}),
      });
    }
    case "cortex_update_settings": {
      const rawPatch = isPlainObject(args.patch) ? args.patch : args;
      const checked = validatePreferencesPatch(rawPatch);
      if (Either.isLeft(checked)) {
        return jsonResult({ error: checked.left.message, code: "invalid-preferences", key: checked.left.key }, true);
      }
      const updatedKeys = Object.keys(checked.right);
      const preferences = await Effect.runPromise(
        patchPreferences(deps.db, checked.right).pipe(
          Effect.catchTag("PreferenceValidationError", (e) => Effect.fail(e)),
        ),
      );
      if (updatedKeys.length > 0) {
        emitResourceChanged("settings", "preference", updatedKeys.join(","));
      }
      return jsonResult({ preferences, updatedKeys });
    }
  }
}

/**
 * Build a stateless MCP `Server` instance for Cortex over the provided shared services
 * and enabled scopes.
 *
 * - Read-only scope exposes only {@link CORTEX_MCP_READ_TOOLS}.
 * - Write scope additionally exposes {@link CORTEX_MCP_WRITE_TOOLS}.
 * - All responses pass through {@link sanitizeMcpPayload}.
 */
export function buildExternalMcpServer(
  deps: ExternalMcpDeps,
  scopes: readonly CortexMcpScope[] = ["read"],
): Server {
  const writeEnabled = scopes.includes("write");
  const tools: Tool[] = writeEnabled
    ? [...READ_TOOL_DEFS, ...WRITE_TOOL_DEFS]
    : [...READ_TOOL_DEFS];

  const server = new Server(
    { name: "cortex", version: deps.version ?? "0.22.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler("tools/list", () => ({ tools }));

  server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
    const toolName = request.params.name;
    const args = argsRecord(request.params.arguments);

    if (isCortexMcpWriteTool(toolName)) {
      if (!writeEnabled) {
        return jsonResult(
          {
            error: `Forbidden: tool '${toolName}' requires 'write' scope. Enable with --mcp-scopes read,write or CORTEX_MCP_SCOPES=read,write.`,
            code: "scope_denied",
            requiredScope: "write",
            tool: toolName,
          },
          true,
        );
      }
      try {
        return await executeWriteTool(toolName, args, deps);
      } catch (err) {
        if (isProtocolError(err)) throw err;
        return jsonResult({ error: errorMessageOf(err), code: "tool-error" }, true);
      }
    }

    if (isCortexMcpReadTool(toolName)) {
      try {
        return await executeReadTool(toolName, args, deps);
      } catch (err) {
        if (isProtocolError(err)) throw err;
        return jsonResult({ error: errorMessageOf(err), code: "tool-error" }, true);
      }
    }

    throw new ProtocolError(INVALID_PARAMS, "Unknown tool");
  });

  return server;
}
