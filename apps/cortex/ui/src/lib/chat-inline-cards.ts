/**
 * Pure helpers, parsers, and shared backend action flows for Cortex Chat inline
 * `AutonomicCreateCard` and `ConnectorOfferCard` components.
 *
 * Single shared backend resource:
 * - Autonomic creation calls `/api/autonomics` (via `autonomicsStore.create`) +
 *   optional `/api/triggers` (via `triggersStore.create`).
 * - Connector enable/connect calls `/api/mcp-servers` (via `tools-page-data.ts`).
 * - Both stay live-synced via `cortex.resource.changed`.
 */
import { CORTEX_SERVER_URL } from "./constants.js";
import {
  describeCron,
  postureToAutonomy,
  slugifyAutonomicId,
  type AutonomicEntry,
  type AutonomicMutationPayload,
  type AutonomicPosture,
  type AutonomicTriggerConfig,
  type AutonomicTriggerMode,
} from "./autonomics.js";
import type { ToolPosture } from "./tool-posture.js";
import { autonomicsStore } from "./stores/autonomics-store.js";
import { triggersStore } from "./stores/triggers-store.js";
import type { TriggerUpsertPayload } from "./triggers.js";
import { fetchServers, setServerEnabled, testServer, type ApiCtx } from "./tools-page-data.js";
import type { ChatTurn } from "./stores/chat-types.js";

/** Proposal rendered inline by `AutonomicCreateCard.svelte`. */
export interface AutonomicCreateProposal {
  readonly id?: string;
  readonly name: string;
  readonly description?: string;
  readonly systemPrompt?: string;
  readonly prompt?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly toolPosture?: ToolPosture;
  readonly triggerMode?: AutonomicTriggerMode;
  readonly schedule?: string;
  readonly event?: string;
  readonly ruleId?: string;
  readonly triggerName?: string;
  readonly askBeforeRiskyTools?: boolean;
  readonly approvalPosture?: string;
  readonly enabled?: boolean;
  /** Present when the autonomic was already created during the turn. */
  readonly createdId?: string;
}

/** Draft values passed to `CreateAutonomicModal` in create mode (Edit before creating). */
export interface AutonomicDraftPrefill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly provider: string;
  readonly model: string;
  readonly toolPosture: AutonomicPosture;
  readonly triggerMode: AutonomicTriggerMode;
  readonly schedule: string;
  readonly event: string;
  readonly ruleId: string;
  readonly enabled: boolean;
}

/** Status of a Connector / MCP server offer rendered by `ConnectorOfferCard.svelte`. */
export type ConnectorOfferStatus = "disabled" | "not-connected" | "needs-sign-in" | "connected";

/** Proposal rendered inline by `ConnectorOfferCard.svelte`. */
export interface ConnectorOfferProposal {
  readonly serverId?: string;
  readonly name: string;
  readonly transport?: string;
  readonly status: ConnectorOfferStatus;
  readonly toolCount?: number;
  readonly reason?: string;
  readonly configureHref?: string;
}

const VALID_POSTURES = new Set<string>([
  "read-only",
  "require-approval",
  "edits-only",
  "auto",
  "answer-for-me",
  "explicit",
]);
const VALID_TRIGGER_MODES = new Set<string>(["manual", "schedule", "event"]);
const VALID_CONNECTOR_STATUSES = new Set<string>(["disabled", "not-connected", "needs-sign-in", "connected"]);

const AUTONOMIC_FENCE_RE = /```(?:autonomic-proposal|cortex-autonomic)\s*\n([\s\S]*?)```/gi;
const CONNECTOR_FENCE_RE = /```(?:connector-offer|cortex-connector)\s*\n([\s\S]*?)```/gi;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

function parseJsonRecord(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizePosture(raw: unknown): ToolPosture | undefined {
  if (typeof raw === "string" && VALID_POSTURES.has(raw)) return raw as ToolPosture;
  if (raw === "allow") return "auto";
  if (raw === "deny") return "read-only";
  return undefined;
}

function normalizeTriggerMode(raw: unknown, schedule?: string, event?: string): AutonomicTriggerMode | undefined {
  if (typeof raw === "string" && VALID_TRIGGER_MODES.has(raw)) return raw as AutonomicTriggerMode;
  if (schedule) return "schedule";
  if (event) return "event";
  return undefined;
}

function parseAutonomicRecord(rec: Record<string, unknown>): AutonomicCreateProposal | null {
  const name = str(rec.name) ?? str(rec.id);
  if (!name) return null;
  const triggerObj = isRecord(rec.trigger) ? rec.trigger : undefined;
  const schedule = str(rec.schedule) ?? str(triggerObj?.schedule);
  const event = str(rec.event) ?? str(triggerObj?.event);
  const ruleId = str(rec.ruleId) ?? str(triggerObj?.ruleId);
  const triggerMode = normalizeTriggerMode(rec.triggerMode ?? triggerObj?.mode, schedule, event);
  const toolPosture = normalizePosture(rec.toolPosture ?? rec.posture ?? rec.policyPosture);
  return {
    ...(str(rec.id) ? { id: str(rec.id) } : {}),
    name,
    ...(str(rec.description) ? { description: str(rec.description) } : {}),
    ...(str(rec.systemPrompt) ? { systemPrompt: str(rec.systemPrompt) } : {}),
    ...(str(rec.prompt) ? { prompt: str(rec.prompt) } : {}),
    ...(str(rec.provider) ? { provider: str(rec.provider) } : {}),
    ...(str(rec.model) ? { model: str(rec.model) } : {}),
    ...(toolPosture ? { toolPosture } : {}),
    ...(triggerMode ? { triggerMode } : {}),
    ...(schedule ? { schedule } : {}),
    ...(event ? { event } : {}),
    ...(ruleId ? { ruleId } : {}),
    ...(str(rec.triggerName) ? { triggerName: str(rec.triggerName) } : {}),
    ...(bool(rec.askBeforeRiskyTools) !== undefined ? { askBeforeRiskyTools: bool(rec.askBeforeRiskyTools) } : {}),
    ...(str(rec.approvalPosture) ? { approvalPosture: str(rec.approvalPosture) } : {}),
    ...(bool(rec.enabled) !== undefined ? { enabled: bool(rec.enabled) } : {}),
    ...(str(rec.createdId) ? { createdId: str(rec.createdId) } : {}),
  };
}

function parseConnectorRecord(rec: Record<string, unknown>): ConnectorOfferProposal | null {
  const name = str(rec.name) ?? str(rec.server);
  if (!name) return null;
  const rawStatus = str(rec.status);
  const status: ConnectorOfferStatus =
    rawStatus && VALID_CONNECTOR_STATUSES.has(rawStatus)
      ? (rawStatus as ConnectorOfferStatus)
      : "not-connected";
  return {
    ...(str(rec.serverId) ? { serverId: str(rec.serverId) } : {}),
    name,
    ...(str(rec.transport) ? { transport: str(rec.transport) } : {}),
    status,
    ...(num(rec.toolCount) !== undefined ? { toolCount: num(rec.toolCount) } : {}),
    ...(str(rec.reason) ? { reason: str(rec.reason) } : {}),
    ...(str(rec.configureHref) ? { configureHref: str(rec.configureHref) } : {}),
  };
}

function autonomicDedupKey(p: AutonomicCreateProposal): string {
  return (p.id ?? slugifyAutonomicId(p.name) ?? p.name).toLowerCase();
}

function connectorDedupKey(c: ConnectorOfferProposal): string {
  return (c.serverId ?? c.name).toLowerCase();
}

/**
 * Extract deduplicated inline `AutonomicCreateProposal` items from a chat turn:
 * 1. Explicit `turn.autonomicProposals`
 * 2. `create_autonomic` / `propose_autonomic` tool calls
 * 3. Fenced ```autonomic-proposal / ```cortex-autonomic JSON blocks in `turn.content`
 */
export function extractAutonomicProposals(turn: ChatTurn): readonly AutonomicCreateProposal[] {
  const out: AutonomicCreateProposal[] = [];
  const seen = new Set<string>();
  const push = (item: AutonomicCreateProposal | null) => {
    if (!item) return;
    const key = autonomicDedupKey(item);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  if (turn.autonomicProposals) {
    for (const p of turn.autonomicProposals) push(p);
  }

  for (const call of turn.toolCalls ?? []) {
    if (call.name !== "create_autonomic" && call.name !== "propose_autonomic") continue;
    const args = isRecord(call.args) ? call.args : {};
    const res = parseJsonRecord(call.result);
    const createdAuto = res && isRecord(res.autonomic) ? res.autonomic : undefined;
    const merged: Record<string, unknown> = {
      ...args,
      ...(createdAuto ?? {}),
      ...(res?.ok === true && str(createdAuto?.id) ? { createdId: str(createdAuto?.id) } : {}),
    };
    push(parseAutonomicRecord(merged));
  }

  if (turn.content) {
    for (const match of turn.content.matchAll(AUTONOMIC_FENCE_RE)) {
      const rec = parseJsonRecord(match[1]);
      if (rec) push(parseAutonomicRecord(rec));
    }
  }

  return out;
}

/**
 * Extract deduplicated inline `ConnectorOfferProposal` items from a chat turn:
 * 1. Explicit `turn.connectorOffers`
 * 2. `load_mcp_server` tool calls that returned an unconnected/disabled offer
 * 3. Fenced ```connector-offer / ```cortex-connector JSON blocks in `turn.content`
 */
export function extractConnectorOffers(turn: ChatTurn): readonly ConnectorOfferProposal[] {
  const out: ConnectorOfferProposal[] = [];
  const seen = new Set<string>();
  const push = (item: ConnectorOfferProposal | null) => {
    if (!item) return;
    const key = connectorDedupKey(item);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  if (turn.connectorOffers) {
    for (const c of turn.connectorOffers) push(c);
  }

  for (const call of turn.toolCalls ?? []) {
    if (call.name !== "load_mcp_server") continue;
    const res = parseJsonRecord(call.result);
    if (!res) continue;
    if (res.loaded === true) continue;
    if (res.offer === true || res.loaded === false) {
      const args = isRecord(call.args) ? call.args : {};
      const parsed = parseConnectorRecord({
        ...res,
        name: str(res.name) ?? str(args.server),
        reason: str(res.reason) ?? str(res.error),
      });
      push(parsed);
    }
  }

  if (turn.content) {
    for (const match of turn.content.matchAll(CONNECTOR_FENCE_RE)) {
      const rec = parseJsonRecord(match[1]);
      if (rec) push(parseConnectorRecord(rec));
    }
  }

  return out;
}

/** Convert an inline proposal into `/api/autonomics` + optional `/api/triggers` payloads. */
export function autonomicProposalToMutationPayload(
  proposal: AutonomicCreateProposal,
  fallbackProvider = "anthropic",
  fallbackModel = "",
): {
  readonly autonomic: AutonomicMutationPayload;
  readonly trigger?: TriggerUpsertPayload;
} {
  const id = proposal.id?.trim() || slugifyAutonomicId(proposal.name) || "autonomic";
  const provider = proposal.provider?.trim() || fallbackProvider;
  const model = proposal.model?.trim() || fallbackModel;
  const posture: AutonomicPosture = proposal.toolPosture ?? "read-only";
  const triggerMode: AutonomicTriggerMode =
    proposal.triggerMode ?? (proposal.schedule ? "schedule" : proposal.event ? "event" : "manual");

  const triggerConfig: AutonomicTriggerConfig =
    triggerMode === "schedule" && proposal.schedule
      ? { mode: "schedule", schedule: proposal.schedule }
      : triggerMode === "event" && proposal.event
        ? { mode: "event", event: proposal.event, ruleId: proposal.ruleId || `${id}-event` }
        : { mode: "manual" };

  const autonomic: AutonomicMutationPayload = {
    id,
    name: proposal.name.trim(),
    ...(proposal.description ? { description: proposal.description.trim() } : {}),
    ...(proposal.systemPrompt ? { systemPrompt: proposal.systemPrompt.trim() } : {}),
    ...(proposal.prompt ? { prompt: proposal.prompt.trim() } : {}),
    provider,
    ...(model ? { model } : {}),
    enabled: proposal.enabled ?? true,
    ...(proposal.askBeforeRiskyTools !== undefined ? { askBeforeRiskyTools: proposal.askBeforeRiskyTools } : {}),
    toolPosture: posture,
    autonomy: postureToAutonomy(posture),
    trigger: triggerConfig,
  };

  let trigger: TriggerUpsertPayload | undefined;
  if (triggerMode === "schedule" && proposal.schedule) {
    trigger = {
      autonomicId: id,
      name: proposal.triggerName || `${proposal.name.trim()} schedule`,
      kind: "schedule",
      enabled: proposal.enabled ?? true,
      config: { cron: proposal.schedule },
      promptTemplate: proposal.prompt?.trim() || "",
    };
  } else if (triggerMode === "event" && proposal.event) {
    trigger = {
      autonomicId: id,
      name: proposal.triggerName || `${proposal.name.trim()} event`,
      kind: "event",
      enabled: proposal.enabled ?? true,
      config: { eventName: proposal.event, ruleId: proposal.ruleId || `${id}-event` },
      promptTemplate: proposal.prompt?.trim() || "",
    };
  }

  return trigger ? { autonomic, trigger } : { autonomic };
}

/** Convert an inline proposal into `CreateAutonomicModal` prefill fields (create mode). */
export function autonomicProposalToPrefill(
  proposal: AutonomicCreateProposal,
  fallbackProvider = "anthropic",
  fallbackModel = "",
): AutonomicDraftPrefill {
  const id = proposal.id?.trim() || slugifyAutonomicId(proposal.name) || "";
  const triggerMode: AutonomicTriggerMode =
    proposal.triggerMode ?? (proposal.schedule ? "schedule" : proposal.event ? "event" : "manual");
  return {
    id,
    name: proposal.name.trim(),
    description: proposal.description?.trim() ?? "",
    systemPrompt: proposal.systemPrompt?.trim() ?? "",
    prompt: proposal.prompt?.trim() ?? "",
    provider: proposal.provider?.trim() || fallbackProvider,
    model: proposal.model?.trim() || fallbackModel,
    toolPosture: proposal.toolPosture ?? "read-only",
    triggerMode,
    schedule: proposal.schedule?.trim() || "0 9 * * 1-5",
    event: proposal.event?.trim() ?? "",
    ruleId: proposal.ruleId?.trim() ?? "",
    enabled: proposal.enabled ?? true,
  };
}

/** Human-readable initial trigger summary for `AutonomicCreateCard`. */
export function formatAutonomicProposalTrigger(proposal: AutonomicCreateProposal): string {
  const mode = proposal.triggerMode ?? (proposal.schedule ? "schedule" : proposal.event ? "event" : "manual");
  if (mode === "schedule" && proposal.schedule) {
    const desc = describeCron(proposal.schedule);
    return desc === proposal.schedule ? `Schedule · ${proposal.schedule}` : `Schedule · ${desc} (${proposal.schedule})`;
  }
  if (mode === "event" && proposal.event) {
    return `Event · ${proposal.event}`;
  }
  return "Manual · Run on demand";
}

/** Human-readable approval posture summary for `AutonomicCreateCard`. */
export function approvalPostureLabel(proposal: AutonomicCreateProposal): string {
  if (proposal.approvalPosture?.trim()) return proposal.approvalPosture.trim();
  if (proposal.askBeforeRiskyTools === false) return "Unattended (no approval prompts)";
  return "Ask before risky tools";
}

/** Badge label & tone for a `ConnectorOfferStatus`. */
export function connectorStatusMeta(status: ConnectorOfferStatus): {
  readonly label: string;
  readonly tone: "warn" | "neutral" | "accent" | "ok";
} {
  switch (status) {
    case "disabled":
      return { label: "Disabled", tone: "warn" };
    case "needs-sign-in":
      return { label: "Needs sign-in", tone: "accent" };
    case "connected":
      return { label: "Connected", tone: "ok" };
    default:
      return { label: "Not connected", tone: "neutral" };
  }
}

/** Short display label for an MCP transport string. */
export function formatConnectorTransport(transport?: string): string {
  switch (transport?.toLowerCase()) {
    case "stdio":
      return "stdio";
    case "streamable-http":
    case "http":
      return "HTTP";
    case "sse":
      return "SSE";
    case "websocket":
    case "ws":
      return "WebSocket";
    default:
      return transport?.trim() || "MCP";
  }
}

/** Format cached tool count for `ConnectorOfferCard`. */
export function formatCachedToolCount(count?: number): string {
  const n = typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (n === 0) return "No cached tools";
  return n === 1 ? "1 cached tool" : `${n} cached tools`;
}

/** Create an autonomic via `/api/autonomics` + optional `/api/triggers`. */
export async function createAutonomicFromProposal(
  proposal: AutonomicCreateProposal,
  deps: {
    readonly fallbackProvider?: string;
    readonly fallbackModel?: string;
    readonly createAutonomic?: typeof autonomicsStore.create;
    readonly createTrigger?: typeof triggersStore.create;
  } = {},
): Promise<{ readonly ok: true; readonly entry: AutonomicEntry } | { readonly ok: false; readonly error: string }> {
  const { autonomic, trigger } = autonomicProposalToMutationPayload(
    proposal,
    deps.fallbackProvider,
    deps.fallbackModel,
  );
  const createAuto = deps.createAutonomic ?? autonomicsStore.create;
  const res = await createAuto(autonomic);
  if (!res.ok) return { ok: false, error: res.error };

  if (trigger) {
    const createTrig = deps.createTrigger ?? triggersStore.create;
    await createTrig({ ...trigger, autonomicId: res.data.autonomic.id }).catch(() => {
      // Best-effort secondary trigger row: the autonomic itself is already created with its trigger config.
    });
  }
  return { ok: true, entry: res.data.autonomic };
}

export type ConnectorEnableOutcome =
  | { readonly ok: true; readonly status: "connected"; readonly serverId: string; readonly toolCount: number }
  | { readonly ok: false; readonly status: ConnectorOfferStatus; readonly serverId?: string; readonly error: string };

/** Enable and test/connect an MCP server via `/api/mcp-servers` endpoints. */
export async function enableAndConnectServer(
  offer: ConnectorOfferProposal,
  deps: {
    readonly base?: string;
    readonly listServers?: () => ReturnType<typeof fetchServers>;
    readonly setEnabled?: (serverId: string, enabled: boolean) => ReturnType<typeof setServerEnabled>;
    readonly testServer?: (serverId: string) => ReturnType<typeof testServer>;
  } = {},
): Promise<ConnectorEnableOutcome> {
  const ctx: ApiCtx = { base: deps.base ?? CORTEX_SERVER_URL };
  let serverId = offer.serverId?.trim();

  if (!serverId) {
    const listRes = await (deps.listServers ? deps.listServers() : fetchServers(ctx));
    if (!listRes.ok) {
      return { ok: false, status: offer.status, error: listRes.error };
    }
    const lower = offer.name.trim().toLowerCase();
    const matched = listRes.value.find(
      (s) => s.serverId === offer.name || s.name.toLowerCase() === lower,
    );
    if (!matched) {
      return {
        ok: false,
        status: "not-connected",
        error: `"${offer.name}" is not configured yet. Open Configure to add it in Lab > Tools.`,
      };
    }
    serverId = matched.serverId;
  }

  const enableRes = await (deps.setEnabled
    ? deps.setEnabled(serverId, true)
    : setServerEnabled(ctx, serverId, true));
  if (!enableRes.ok) {
    return { ok: false, status: offer.status, serverId, error: enableRes.error };
  }

  const probeRes = await (deps.testServer
    ? deps.testServer(serverId)
    : testServer(ctx, serverId, { timeoutMs: 12_000 }));
  if (!probeRes.ok) {
    return { ok: false, status: "not-connected", serverId, error: probeRes.error };
  }
  if (!probeRes.value.ok) {
    if (probeRes.value.authRequired) {
      return {
        ok: false,
        status: "needs-sign-in",
        serverId,
        error: probeRes.value.error || "Sign in required before connecting.",
      };
    }
    return {
      ok: false,
      status: "not-connected",
      serverId,
      error: probeRes.value.error || "Could not connect to MCP server.",
    };
  }

  return {
    ok: true,
    status: "connected",
    serverId,
    toolCount: probeRes.value.toolCount,
  };
}
