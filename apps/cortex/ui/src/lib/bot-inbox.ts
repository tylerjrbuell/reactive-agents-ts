/**
 * Pure UI projection helpers and read-only API readers for the Cortex Bot Inbox
 * (`/inbox`, Train 4 Slice 5).
 *
 * Strictly read-only: only performs `GET /api/bot-inbox` and
 * `GET /api/bot-inbox/work-items/:workItemId`.
 */
import { CORTEX_SERVER_URL } from "./constants.js";

/** Badge tone accepted by `kit/Badge.svelte`. */
export type InboxBadgeTone = "neutral" | "accent" | "io" | "ok" | "warn" | "bad";

export const WORK_ITEM_STATUSES = [
  "planned",
  "in_progress",
  "waiting",
  "needs_you",
  "done",
  "cancelled",
] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];

export const DECISION_GATE_KINDS = ["approval", "interaction", "decision"] as const;
export type DecisionGateKind = (typeof DECISION_GATE_KINDS)[number];

export const DECISION_GATE_STATUSES = ["pending", "answered", "cancelled"] as const;
export type DecisionGateStatus = (typeof DECISION_GATE_STATUSES)[number];

export const STIMULUS_OUTCOMES = [
  "fired",
  "deduped",
  "debounced",
  "edge_suppressed",
  "precheck_skipped",
  "quiet_hours_deferred",
  "cancelled",
] as const;
export type StimulusOutcome = (typeof STIMULUS_OUTCOMES)[number];

export const DURABLE_WAIT_STATUSES = [
  "pending",
  "resolved_event",
  "resolved_deadline",
  "cancelled",
] as const;
export type DurableWaitStatus = (typeof DURABLE_WAIT_STATUSES)[number];

export interface BotInboxWait {
  readonly waitId: string;
  readonly dedupKey: string;
  readonly eventName: string;
  readonly entityKey?: string;
  readonly workItemId?: string;
  readonly runId?: string;
  readonly deadlineAt: number;
  readonly status: DurableWaitStatus;
  readonly payload?: unknown;
  readonly wakeupId?: string;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

export interface BotInboxWarning {
  readonly dbPath: string;
  readonly message: string;
}

export interface BotInboxWorkItem {
  readonly workItemId: string;
  readonly agentId: string;
  readonly title: string;
  readonly description?: string;
  readonly status: WorkItemStatus;
  readonly version: number;
  readonly runId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly activeGateId?: string;
  readonly pendingGateCount: number;
}

export interface BotInboxWorkItemTransition {
  readonly workItemId: string;
  readonly fromStatus: WorkItemStatus | null;
  readonly toStatus: WorkItemStatus;
  readonly version: number;
  readonly reason?: string;
  readonly runId?: string;
  readonly actor?: string;
  readonly timestamp: number;
}

export interface BotInboxDecisionGate {
  readonly gateId: string;
  readonly workItemId: string;
  readonly kind: DecisionGateKind;
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly status: DecisionGateStatus;
  readonly runId?: string;
  readonly approvalGateId?: string;
  readonly interactionId?: string;
  readonly decision?: "approved" | "denied";
  readonly answer?: unknown;
  readonly decidedBy?: string;
  readonly reason?: string;
  readonly createdAt: number;
  readonly decidedAt?: number;
}

export interface BotInboxStimulus {
  readonly evaluationId: string;
  readonly ruleId: string;
  readonly entityKey: string;
  readonly stateHash: string;
  readonly outcome: StimulusOutcome;
  readonly reason: string;
  readonly timestamp: number;
  readonly workItemId?: string;
  readonly runId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface BotInboxSummary {
  readonly workItemsTotal: number;
  readonly needsYouCount: number;
  readonly pendingGatesCount: number;
  readonly pendingWaitsCount?: number;
  readonly activeWorkItemsCount: number;
  readonly recentStimuliCount: number;
  readonly firedCount: number;
  readonly suppressedCount: number;
  readonly agents: readonly string[];
  readonly ledgerCount: number;
}

export interface BotInboxProjection {
  readonly summary: BotInboxSummary;
  readonly workItems: readonly BotInboxWorkItem[];
  readonly decisionGates: readonly BotInboxDecisionGate[];
  readonly stimuli: readonly BotInboxStimulus[];
  readonly waits?: readonly BotInboxWait[];
  readonly warnings: readonly BotInboxWarning[];
  readonly readOnly: true;
}

export interface BotInboxWorkItemDetail {
  readonly workItem: BotInboxWorkItem;
  readonly transitions: readonly BotInboxWorkItemTransition[];
  readonly decisionGates: readonly BotInboxDecisionGate[];
  readonly stimuli: readonly BotInboxStimulus[];
  readonly waits?: readonly BotInboxWait[];
  readonly warnings: readonly BotInboxWarning[];
  readonly readOnly: true;
}

export interface BotInboxFilters {
  readonly agentId?: string;
  readonly status?: string;
  readonly gateStatus?: string;
  readonly outcome?: string;
  readonly limit?: number;
}

export type InboxFetchResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string };

export interface AnswerGateInput {
  readonly decision?: "approved" | "denied";
  readonly answer?: unknown;
  readonly expectedVersion?: number;
  readonly note?: string;
  readonly decidedBy?: string;
}

export interface AnswerGateSuccess {
  readonly gate: BotInboxDecisionGate;
  readonly idempotent: boolean;
  readonly workItemVersion?: number;
}

export type AnswerGateResult =
  | { readonly ok: true; readonly data: AnswerGateSuccess }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly code?: string;
      readonly conflict: boolean;
      readonly gate?: BotInboxDecisionGate;
      readonly expectedVersion?: number;
      readonly actualVersion?: number;
    };

// ─── Status / Outcome Presentation Rules ───

const WORK_ITEM_LABELS: Readonly<Record<WorkItemStatus, string>> = {
  planned: "Planned",
  in_progress: "In progress",
  waiting: "Waiting",
  needs_you: "Needs you",
  done: "Done",
  cancelled: "Cancelled",
};

const WORK_ITEM_TONES: Readonly<Record<WorkItemStatus, InboxBadgeTone>> = {
  planned: "neutral",
  in_progress: "accent",
  waiting: "io",
  needs_you: "warn",
  done: "ok",
  cancelled: "neutral",
};

const GATE_STATUS_LABELS: Readonly<Record<DecisionGateStatus, string>> = {
  pending: "Pending",
  answered: "Answered",
  cancelled: "Cancelled",
};

const GATE_STATUS_TONES: Readonly<Record<DecisionGateStatus, InboxBadgeTone>> = {
  pending: "warn",
  answered: "ok",
  cancelled: "neutral",
};

const GATE_KIND_LABELS: Readonly<Record<DecisionGateKind, string>> = {
  approval: "Approval",
  interaction: "Question",
  decision: "Decision",
};

const STIMULUS_OUTCOME_LABELS: Readonly<Record<StimulusOutcome, string>> = {
  fired: "Fired",
  deduped: "Deduped",
  debounced: "Debounced",
  edge_suppressed: "Edge suppressed",
  precheck_skipped: "Precheck skipped",
  quiet_hours_deferred: "Quiet hours",
  cancelled: "Cancelled",
};

const STIMULUS_OUTCOME_TONES: Readonly<Record<StimulusOutcome, InboxBadgeTone>> = {
  fired: "ok",
  deduped: "neutral",
  debounced: "neutral",
  edge_suppressed: "io",
  precheck_skipped: "neutral",
  quiet_hours_deferred: "warn",
  cancelled: "bad",
};

export function workItemStatusLabel(status: WorkItemStatus): string {
  return WORK_ITEM_LABELS[status];
}

export function workItemStatusTone(status: WorkItemStatus): InboxBadgeTone {
  return WORK_ITEM_TONES[status];
}

export function gateStatusLabel(status: DecisionGateStatus): string {
  return GATE_STATUS_LABELS[status];
}

export function gateStatusTone(status: DecisionGateStatus): InboxBadgeTone {
  return GATE_STATUS_TONES[status];
}

export function gateKindLabel(kind: DecisionGateKind): string {
  return GATE_KIND_LABELS[kind];
}

export function stimulusOutcomeLabel(outcome: StimulusOutcome): string {
  return STIMULUS_OUTCOME_LABELS[outcome];
}

export function stimulusOutcomeTone(outcome: StimulusOutcome): InboxBadgeTone {
  return STIMULUS_OUTCOME_TONES[outcome];
}

const WAIT_STATUS_LABELS: Readonly<Record<DurableWaitStatus, string>> = {
  pending: "Waiting",
  resolved_event: "Event received",
  resolved_deadline: "Deadline reached",
  cancelled: "Cancelled",
};

const WAIT_STATUS_TONES: Readonly<Record<DurableWaitStatus, InboxBadgeTone>> = {
  pending: "io",
  resolved_event: "ok",
  resolved_deadline: "warn",
  cancelled: "neutral",
};

export function waitStatusLabel(status: DurableWaitStatus): string {
  return WAIT_STATUS_LABELS[status];
}

export function waitStatusTone(status: DurableWaitStatus): InboxBadgeTone {
  return WAIT_STATUS_TONES[status];
}

/** Format a durable wait deadline relative to `now` (e.g. `in 12m`, `overdue 3m`). */
export function formatWaitDeadline(deadlineAt: number, now = Date.now()): string {
  if (!Number.isFinite(deadlineAt)) return "—";
  const diffSec = Math.round((deadlineAt - now) / 1000);
  const absSec = Math.abs(diffSec);
  const unit =
    absSec < 60
      ? `${absSec}s`
      : absSec < 3600
        ? `${Math.floor(absSec / 60)}m`
        : absSec < 86_400
          ? `${Math.floor(absSec / 3600)}h`
          : `${Math.floor(absSec / 86_400)}d`;
  if (absSec <= 5) return "due now";
  return diffSec > 0 ? `in ${unit}` : `overdue ${unit}`;
}

/** Format a Unix millisecond timestamp as compact relative time (or short UTC date when >7d). */
export function formatInboxTimestamp(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts)) return "—";
  const diffSec = Math.round((now - ts) / 1000);
  if (diffSec < 0) return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
  if (diffSec < 60) return diffSec <= 5 ? "just now" : `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

/** Concise one-line summary of a resolved `DecisionGate`'s outcome. */
export function formatGateResolution(gate: BotInboxDecisionGate): string | undefined {
  if (gate.status === "pending") return undefined;
  const parts: string[] = [];
  if (gate.decision) parts.push(gate.decision === "approved" ? "Approved" : "Denied");
  if (gate.answer !== undefined) {
    parts.push(typeof gate.answer === "string" ? gate.answer : JSON.stringify(gate.answer));
  }
  if (gate.decidedBy) parts.push(`by ${gate.decidedBy}`);
  if (gate.reason) parts.push(`— ${gate.reason}`);
  if (parts.length === 0) return gate.status === "cancelled" ? "Cancelled" : "Resolved";
  return parts.join(" ");
}

/** True when no C1 RunLedger facts exist in the projection at all. */
export function isInboxEmpty(projection: BotInboxProjection): boolean {
  return (
    projection.summary.workItemsTotal === 0 &&
    projection.summary.recentStimuliCount === 0 &&
    projection.decisionGates.length === 0
  );
}

/** True when the current filtered projection returned zero visible rows across all three sections. */
export function isFilteredInboxEmpty(projection: BotInboxProjection): boolean {
  return (
    projection.workItems.length === 0 &&
    projection.decisionGates.length === 0 &&
    projection.stimuli.length === 0
  );
}

/** Grouped read-only RunLedger slices projected in the collapsible Chat Right Inspector. */
export interface BotInboxInspectorSlices {
  readonly needsYouGates: readonly BotInboxDecisionGate[];
  readonly needsYouItems: readonly BotInboxWorkItem[];
  readonly waitingItems: readonly BotInboxWorkItem[];
  readonly pendingWaits: readonly BotInboxWait[];
  readonly pendingWaitsCount: number;
  readonly activeItems: readonly BotInboxWorkItem[];
  readonly closedItems: readonly BotInboxWorkItem[];
  readonly closedTotal: number;
  readonly recentStimuli: readonly BotInboxStimulus[];
  readonly stimuliTotal: number;
  readonly firedStimuliCount: number;
  readonly skippedStimuliCount: number;
  readonly attentionCount: number;
  readonly totalFacts: number;
}

export interface SliceInspectorOptions {
  readonly maxClosed?: number;
  readonly maxStimuli?: number;
}

/**
 * Partition a read-only `BotInboxProjection` into compact inspector groups:
 * - `Needs you`: pending `DecisionGate`s + `needs_you` `WorkItem`s
 * - `Waiting` / `Active` (`in_progress` + `planned`) / `Closed` (`done` + `cancelled`) `WorkItem`s
 * - Recent `StimulusEvaluated` fires and skips/suppressions
 */
export function sliceInspectorFacts(
  projection: BotInboxProjection | null,
  options: SliceInspectorOptions = {},
): BotInboxInspectorSlices {
  if (!projection) {
    return {
      needsYouGates: [],
      needsYouItems: [],
      waitingItems: [],
      pendingWaits: [],
      pendingWaitsCount: 0,
      activeItems: [],
      closedItems: [],
      closedTotal: 0,
      recentStimuli: [],
      stimuliTotal: 0,
      firedStimuliCount: 0,
      skippedStimuliCount: 0,
      attentionCount: 0,
      totalFacts: 0,
    };
  }

  const maxClosed = options.maxClosed ?? 6;
  const maxStimuli = options.maxStimuli ?? 8;

  const needsYouGates = projection.decisionGates.filter((g) => g.status === "pending");
  const needsYouItems: BotInboxWorkItem[] = [];
  const waitingItems: BotInboxWorkItem[] = [];
  const activeItems: BotInboxWorkItem[] = [];
  const allClosedItems: BotInboxWorkItem[] = [];

  for (const item of projection.workItems) {
    if (item.status === "needs_you") {
      needsYouItems.push(item);
    } else if (item.status === "waiting") {
      waitingItems.push(item);
    } else if (item.status === "in_progress" || item.status === "planned") {
      activeItems.push(item);
    } else {
      allClosedItems.push(item);
    }
  }

  let firedStimuliCount = 0;
  let skippedStimuliCount = 0;
  for (const stim of projection.stimuli) {
    if (stim.outcome === "fired") firedStimuliCount += 1;
    else skippedStimuliCount += 1;
  }

  const pendingWaits = (projection.waits ?? []).filter((w) => w.status === "pending");

  // Deduplicate attention count when a `needs_you` WorkItem already has a pending gate in view
  const gatedWorkItemIds = new Set(needsYouGates.map((g) => g.workItemId));
  const ungatedNeedsYouCount = needsYouItems.filter((i) => !gatedWorkItemIds.has(i.workItemId)).length;
  const attentionCount = needsYouGates.length + ungatedNeedsYouCount;

  return {
    needsYouGates,
    needsYouItems,
    waitingItems,
    pendingWaits,
    pendingWaitsCount: pendingWaits.length,
    activeItems,
    closedItems: allClosedItems.slice(0, Math.max(0, maxClosed)),
    closedTotal: allClosedItems.length,
    recentStimuli: projection.stimuli.slice(0, Math.max(0, maxStimuli)),
    stimuliTotal: projection.stimuli.length,
    firedStimuliCount,
    skippedStimuliCount,
    attentionCount,
    totalFacts:
      projection.workItems.length +
      projection.decisionGates.length +
      projection.stimuli.length +
      pendingWaits.length,
  };
}

/** Per-bot rollup shown in the Chat left rail `Bots` section. */
export interface BotInboxBotSummary {
  readonly agentId: string;
  readonly workItemCount: number;
  readonly attentionCount: number;
  readonly activeCount: number;
  readonly pendingWaitCount: number;
  /** Pending `DecisionGate`s owned by this bot's work items (a subset of `attentionCount`). */
  readonly pendingGateCount: number;
  /** Timestamp and outcome of this bot's newest `StimulusEvaluated`, or `null` when none. */
  readonly lastStimulusAt: number | null;
  readonly lastStimulusOutcome: StimulusOutcome | null;
  readonly lastUpdatedAt: number | null;
}

/** Derived left-rail triage badge count and distinct `Bots` list from `botInboxStore`. */
export interface BotInboxLeftRailSummary {
  readonly pendingCount: number;
  readonly bots: readonly BotInboxBotSummary[];
}

/**
 * Derive the Chat left rail's live `Inbox` badge count and distinct `Bots`
 * list strictly from a read-only `BotInboxProjection` (zero extra endpoints).
 *
 * `pendingCount` matches `sliceInspectorFacts(projection).attentionCount` so
 * the left rail and right inspector always agree. Bots are discovered from both
 * `summary.agents` and `workItems[].agentId`, with per-bot attention counts
 * deduplicating pending `DecisionGate`s against their parent `needs_you` items.
 */
export function summarizeLeftRail(
  projection: BotInboxProjection | null,
): BotInboxLeftRailSummary {
  if (!projection) {
    return { pendingCount: 0, bots: [] };
  }

  const pendingCount = sliceInspectorFacts(projection).attentionCount;
  const itemById = new Map<string, BotInboxWorkItem>();
  const buckets = new Map<
    string,
    {
      workItemCount: number;
      pendingGateCount: number;
      ungatedNeedsYouCount: number;
      activeCount: number;
      pendingWaitCount: number;
      lastStimulusAt: number | null;
      lastStimulusOutcome: StimulusOutcome | null;
      lastUpdatedAt: number | null;
    }
  >();

  const ensureBucket = (rawAgentId: string) => {
    const agentId = rawAgentId.trim();
    if (!agentId) return null;
    let bucket = buckets.get(agentId);
    if (!bucket) {
      bucket = {
        workItemCount: 0,
        pendingGateCount: 0,
        ungatedNeedsYouCount: 0,
        activeCount: 0,
        pendingWaitCount: 0,
        lastStimulusAt: null,
        lastStimulusOutcome: null,
        lastUpdatedAt: null,
      };
      buckets.set(agentId, bucket);
    }
    return bucket;
  };

  for (const agentId of projection.summary.agents) {
    ensureBucket(agentId);
  }

  for (const item of projection.workItems) {
    itemById.set(item.workItemId, item);
    const bucket = ensureBucket(item.agentId);
    if (!bucket) continue;
    bucket.workItemCount += 1;
    if (item.status === "in_progress" || item.status === "planned") {
      bucket.activeCount += 1;
    }
    if (Number.isFinite(item.updatedAt)) {
      bucket.lastUpdatedAt =
        bucket.lastUpdatedAt === null ? item.updatedAt : Math.max(bucket.lastUpdatedAt, item.updatedAt);
    }
  }

  const gatedWorkItemIds = new Set<string>();
  for (const gate of projection.decisionGates) {
    if (gate.status !== "pending") continue;
    gatedWorkItemIds.add(gate.workItemId);
    const owner = itemById.get(gate.workItemId);
    if (!owner) continue;
    const bucket = ensureBucket(owner.agentId);
    if (bucket) bucket.pendingGateCount += 1;
  }

  for (const item of projection.workItems) {
    if (item.status !== "needs_you" || gatedWorkItemIds.has(item.workItemId)) continue;
    const bucket = ensureBucket(item.agentId);
    if (bucket) bucket.ungatedNeedsYouCount += 1;
  }

  for (const wait of projection.waits ?? []) {
    if (wait.status !== "pending" || !wait.workItemId) continue;
    const owner = itemById.get(wait.workItemId);
    if (!owner) continue;
    const bucket = ensureBucket(owner.agentId);
    if (bucket) bucket.pendingWaitCount += 1;
  }

  // Same owner rule as the server projection: the work item's agent, else `metadata.agentId`.
  for (const stim of projection.stimuli) {
    const metaAgent = stim.metadata?.agentId;
    const owner =
      (stim.workItemId ? itemById.get(stim.workItemId)?.agentId : undefined) ??
      (typeof metaAgent === "string" ? metaAgent : undefined);
    const bucket = owner ? ensureBucket(owner) : null;
    if (bucket && (bucket.lastStimulusAt === null || stim.timestamp > bucket.lastStimulusAt)) {
      bucket.lastStimulusAt = stim.timestamp;
      bucket.lastStimulusOutcome = stim.outcome;
    }
  }

  const bots: BotInboxBotSummary[] = [...buckets.entries()]
    .map(([agentId, b]) => ({
      agentId,
      workItemCount: b.workItemCount,
      attentionCount: b.pendingGateCount + b.ungatedNeedsYouCount,
      activeCount: b.activeCount,
      pendingWaitCount: b.pendingWaitCount,
      pendingGateCount: b.pendingGateCount,
      lastStimulusAt: b.lastStimulusAt,
      lastStimulusOutcome: b.lastStimulusOutcome,
      lastUpdatedAt: b.lastUpdatedAt,
    }))
    .sort((a, b) => {
      if (b.attentionCount !== a.attentionCount) return b.attentionCount - a.attentionCount;
      if (b.activeCount !== a.activeCount) return b.activeCount - a.activeCount;
      const aTs = a.lastUpdatedAt ?? 0;
      const bTs = b.lastUpdatedAt ?? 0;
      if (bTs !== aTs) return bTs - aTs;
      return a.agentId.localeCompare(b.agentId);
    });

  return { pendingCount, bots };
}

/** True when any filter is currently active. */
export function hasActiveInboxFilters(filters: BotInboxFilters): boolean {
  return Boolean(
    filters.agentId?.trim() ||
      filters.status?.trim() ||
      filters.gateStatus?.trim() ||
      filters.outcome?.trim(),
  );
}

/** Build the query string (including leading `?` when non-empty) for `GET /api/bot-inbox`. */
export function buildBotInboxQueryString(filters: BotInboxFilters): string {
  const params = new URLSearchParams();
  if (filters.agentId?.trim()) params.set("agentId", filters.agentId.trim());
  if (filters.status?.trim()) params.set("status", filters.status.trim());
  if (filters.gateStatus?.trim()) params.set("gateStatus", filters.gateStatus.trim());
  if (filters.outcome?.trim()) params.set("outcome", filters.outcome.trim());
  if (filters.limit !== undefined && Number.isFinite(filters.limit) && filters.limit > 0) {
    params.set("limit", String(Math.floor(filters.limit)));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

// ─── Read-Only HTTP Fetchers ───

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { readonly error?: unknown };
    if (typeof body.error === "string" && body.error.trim() !== "") return body.error;
  } catch {
    // Non-JSON error response
  }
  return `Request failed (${res.status})`;
}

/** Minimal read-only fetch function signature accepted by Bot Inbox readers. */
export type InboxFetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Fetch the read-only Bot Inbox projection (`GET /api/bot-inbox`). */
export async function fetchBotInbox(
  filters: BotInboxFilters = {},
  baseUrl = CORTEX_SERVER_URL,
  fetcher: InboxFetcher = fetch,
): Promise<InboxFetchResult<BotInboxProjection>> {
  try {
    const qs = buildBotInboxQueryString(filters);
    const res = await fetcher(`${baseUrl}/api/bot-inbox${qs}`, { method: "GET" });
    if (!res.ok) return { ok: false, error: await readErrorMessage(res) };
    const data = (await res.json()) as BotInboxProjection;
    return { ok: true, data };
  } catch (err) {
    const message =
      typeof err === "object" && err !== null && "message" in err && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
    return { ok: false, error: message };
  }
}

/** Fetch a single WorkItem's transition history and linked facts (`GET /api/bot-inbox/work-items/:id`). */
export async function fetchWorkItemDetail(
  workItemId: string,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: InboxFetcher = fetch,
): Promise<InboxFetchResult<BotInboxWorkItemDetail>> {
  try {
    const res = await fetcher(`${baseUrl}/api/bot-inbox/work-items/${encodeURIComponent(workItemId)}`, {
      method: "GET",
    });
    if (!res.ok) return { ok: false, error: await readErrorMessage(res) };
    const data = (await res.json()) as BotInboxWorkItemDetail;
    return { ok: true, data };
  } catch (err) {
    const message =
      typeof err === "object" && err !== null && "message" in err && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
    return { ok: false, error: message };
  }
}

/** Answer a C1 `DecisionGate` (`POST /api/bot-inbox/gates/:gateId/answer`). */
export async function answerDecisionGate(
  gateId: string,
  input: AnswerGateInput,
  baseUrl = CORTEX_SERVER_URL,
  fetcher: InboxFetcher = fetch,
): Promise<AnswerGateResult> {
  try {
    const res = await fetcher(`${baseUrl}/api/bot-inbox/gates/${encodeURIComponent(gateId)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      let body: Readonly<Record<string, unknown>> = {};
      try {
        const parsed: unknown = await res.json();
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Readonly<Record<string, unknown>>;
        }
      } catch {
        // non-JSON response
      }
      const message =
        typeof body.error === "string" && body.error.trim() !== ""
          ? body.error
          : `Request failed (${res.status})`;
      const code = typeof body.code === "string" ? body.code : undefined;
      const gate =
        typeof body.gate === "object" && body.gate !== null
          ? (body.gate as BotInboxDecisionGate)
          : undefined;
      const expectedVersion = typeof body.expectedVersion === "number" ? body.expectedVersion : undefined;
      const actualVersion = typeof body.actualVersion === "number" ? body.actualVersion : undefined;
      return {
        ok: false,
        status: res.status,
        error: message,
        conflict: res.status === 409,
        ...(code !== undefined ? { code } : {}),
        ...(gate !== undefined ? { gate } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(actualVersion !== undefined ? { actualVersion } : {}),
      };
    }
    const data = (await res.json()) as AnswerGateSuccess;
    return { ok: true, data };
  } catch (err) {
    const message =
      typeof err === "object" && err !== null && "message" in err && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
    return { ok: false, status: 0, error: message, conflict: false };
  }
}
