/**
 * Runtime Subagent -> `cortex_bot_workers` Bridge.
 *
 * Eliminates split-brain between runtime `spawn-agent` / `spawn-agents` subagents
 * and persistent `cortex_bot_workers` records owned by a Bot:
 * - Observes both EventBus ingest events (`CortexIngestService.handleEvent`) and
 *   Bot Home Chat stream events (`SubAgentActivity`, `ToolCallStarted`/`Completed`).
 * - Auto-upserts a deduplicated `cortex_bot_workers` row keyed by `(parent_bot_id, sub_agent_id)`
 *   with a real drill-in `chatSessionId` seeded with the subagent's task prompt,
 *   tool calls, and final response.
 * - Emits `cortex.resource.changed` (`resource: "bot-workers"` and `"autonomics"`)
 *   immediately on spawn and completion so the left sidebar tree updates live.
 */
import {
  appendChatTurn,
  getChatTurns,
  updateSessionLastUsed,
} from "../db/chat-queries.js";
import { getGatewayAgent, getRunAgentId } from "../db/queries.js";
import { asOptionalString, isRecord } from "./autonomics-config.js";
import {
  slugifyWorkerSlug,
  spawnBotWorker,
  updateBotWorkerRuntimeState,
  type BotWorkerRecord,
  type BotWorkerStatus,
  type BotWorkersDb,
} from "./bot-workers.js";
import {
  TERMINAL_WORKER_STATUSES,
  cleanWorkerDisplayName,
  lookupRuntimeWorker as lookupWorker,
  settleLiveChildRunRow,
} from "./bot-worker-lookup.js";
import {
  ensureWorkerTaskSeed,
  sumWorkerSessionTokens,
  upsertWorkerAssistantSeed,
} from "./bot-worker-transcript-seed.js";
import { emitResourceChanged } from "./resource-events.js";
import { parseToolPosture, type ToolPosture } from "./tool-posture.js";
import {
  openLiveWorkerStream,
  pushLiveWorkerEvent,
  settleLiveWorkerStream,
  storedToolResultText,
  type RecordedWorkerReasoningStep,
  type RecordedWorkerToolCall,
} from "./bot-worker-live-stream.js";
import { getBotWorkerWakeupService } from "./bot-worker-wakeup.js";

interface RecordedChildToolCall {
  readonly id: string;
  readonly name: string;
  readonly status: "done" | "failed";
  readonly iteration: number;
  readonly args?: unknown;
  readonly result?: string;
}

interface PendingSpawnMeta {
  readonly name: string;
  readonly task?: string;
  readonly ts: number;
}

const MAX_PENDING_META = 128;
const MAX_TRACKED_CALLS = 128;
const MAX_RETAINED_SNAPSHOTS = 32;

/** Bounded in-memory runtime snapshot retained after a subagent settles. */
export interface RetainedWorkerRuntimeSnapshot {
  readonly subAgentId: string;
  readonly parentRunId?: string | undefined;
  readonly parentBotId: string;
  readonly workerId: string;
  readonly sessionId: string;
  readonly task: string;
  readonly output: string;
  readonly status: "completed" | "failed";
  readonly toolCalls: readonly RecordedWorkerToolCall[];
  readonly reasoningSteps: readonly RecordedWorkerReasoningStep[];
  readonly settledAt: number;
}

/** Pending task prompts captured from parent `spawn-agent` / `spawn-agents` tool calls. */
const pendingMetaByParent = new Map<string, PendingSpawnMeta[]>();
/** Recorded tool calls per runtime `subAgentId` for seeding the worker's drill-in trace. */
const toolCallsBySubAgent = new Map<string, RecordedChildToolCall[]>();
/** Retained in-memory runtime snapshots keyed by `subAgentId` (FIFO bounded to 32). */
const retainedSnapshotsBySubAgent = new Map<string, RetainedWorkerRuntimeSnapshot>();

/** Read the retained in-memory runtime snapshot for `subAgentId`, if still resident. */
export function getRetainedWorkerSnapshot(subAgentId: string): RetainedWorkerRuntimeSnapshot | undefined {
  return retainedSnapshotsBySubAgent.get(subAgentId);
}

/** Clear retained runtime snapshots (intended for unit tests). */
export function resetRetainedWorkerSnapshots(): void {
  retainedSnapshotsBySubAgent.clear();
}

function retainWorkerSnapshot(snapshot: RetainedWorkerRuntimeSnapshot): void {
  retainedSnapshotsBySubAgent.set(snapshot.subAgentId, snapshot);
  while (retainedSnapshotsBySubAgent.size > MAX_RETAINED_SNAPSHOTS) {
    const oldest = retainedSnapshotsBySubAgent.keys().next();
    if (oldest.done) break;
    retainedSnapshotsBySubAgent.delete(oldest.value);
  }
}

const SPAWN_TOOL_NAMES = new Set(["spawn-agent", "spawn-agents"]);

function isConfiguredBot(db: BotWorkersDb, agentId: string | null | undefined): boolean {
  if (!agentId) return false;
  const row = getGatewayAgent(db, agentId);
  if (!row) return false;
  try {
    const cfg: unknown = JSON.parse(row.config);
    return isRecord(cfg) && isRecord(cfg.autonomic) && isRecord(cfg.autonomic.manifest);
  } catch {
    return false;
  }
}

function parentBotPosture(db: BotWorkersDb, parentBotId: string): ToolPosture {
  const row = getGatewayAgent(db, parentBotId);
  if (!row) return "read-only";
  try {
    const cfg: unknown = JSON.parse(row.config);
    if (isRecord(cfg)) {
      return parseToolPosture(cfg.toolPosture) ?? "explicit";
    }
  } catch {
    /* default */
  }
  return "read-only";
}

function rememberPendingSpawn(parentBotId: string, name: string, task: string | undefined): void {
  const list = pendingMetaByParent.get(parentBotId) ?? [];
  list.push({ name, ...(task ? { task } : {}), ts: Date.now() });
  if (list.length > MAX_PENDING_META) list.splice(0, list.length - MAX_PENDING_META);
  pendingMetaByParent.set(parentBotId, list);
}

function consumePendingTask(parentBotId: string, subAgentName: string | undefined): string | undefined {
  const list = pendingMetaByParent.get(parentBotId);
  if (!list || list.length === 0) return undefined;
  const targetSlug = subAgentName ? slugifyWorkerSlug(cleanWorkerDisplayName(subAgentName, "")) : "";
  const idx = targetSlug
    ? list.findIndex((m) => slugifyWorkerSlug(m.name) === targetSlug)
    : 0;
  if (idx < 0) return undefined;
  const [entry] = list.splice(idx, 1);
  if (list.length === 0) pendingMetaByParent.delete(parentBotId);
  return entry?.task;
}

function captureSpawnToolArgs(parentBotId: string, toolName: string, args: unknown): void {
  if (!isRecord(args)) return;
  if (toolName === "manage-agents") {
    const action = asOptionalString(args.action)?.toLowerCase();
    if (action === "continue") {
      const target =
        asOptionalString(args.name) ??
        asOptionalString(args.agent) ??
        asOptionalString(args.id) ??
        asOptionalString(args.agentId) ??
        "subagent";
      const message =
        asOptionalString(args.message) ??
        asOptionalString(args.task) ??
        asOptionalString(args.prompt);
      rememberPendingSpawn(parentBotId, target, message);
    }
    return;
  }
  if (!SPAWN_TOOL_NAMES.has(toolName)) return;
  if (toolName === "spawn-agents" && Array.isArray(args.agents)) {
    for (const item of args.agents) {
      if (!isRecord(item)) continue;
      const name = asOptionalString(item.name) ?? asOptionalString(item.role) ?? "subagent";
      const task = asOptionalString(item.task) ?? asOptionalString(item.prompt) ?? asOptionalString(item.instructions);
      rememberPendingSpawn(parentBotId, name, task);
    }
    return;
  }
  const name = asOptionalString(args.name) ?? asOptionalString(args.role) ?? "subagent";
  const task = asOptionalString(args.task) ?? asOptionalString(args.prompt) ?? asOptionalString(args.instructions);
  rememberPendingSpawn(parentBotId, name, task);
}

function recordSubAgentToolCall(subAgentId: string, call: RecordedChildToolCall): void {
  const list = toolCallsBySubAgent.get(subAgentId) ?? [];
  if (!list.some((c) => c.id === call.id)) {
    list.push(call);
    if (list.length > MAX_TRACKED_CALLS) list.shift();
    toolCallsBySubAgent.set(subAgentId, list);
  }
}

function emitWorkerChanged(parentBotId: string, action: string): void {
  emitResourceChanged("bot-workers", action, parentBotId);
  emitResourceChanged("autonomics", "update", parentBotId);
}

/** Input for {@link upsertRuntimeSubAgentWorker}. */
export interface UpsertRuntimeSubAgentInput {
  readonly parentBotId: string;
  readonly subAgentId: string;
  readonly altIds?: readonly (string | undefined)[] | undefined;
  readonly continuedFrom?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly name?: string | undefined;
  readonly task?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly status?: BotWorkerStatus | undefined;
}

/**
 * Idempotently create or update a `cortex_bot_workers` record for a runtime
 * `spawn-agent` subagent, seeding its drill-in chat session with its task prompt
 * and emitting `cortex.resource.changed` (`bot-workers`).
 */
export function upsertRuntimeSubAgentWorker(
  db: BotWorkersDb,
  input: UpsertRuntimeSubAgentInput,
): BotWorkerRecord | null {
  if (!isConfiguredBot(db, input.parentBotId)) return null;

  const existing = lookupWorker(
    db,
    input.subAgentId,
    input.parentBotId,
    input.continuedFrom,
    {
      altIds: input.altIds,
      parentRunId: input.parentRunId,
      name: input.name,
    },
  );
  const task = input.task ?? consumePendingTask(input.parentBotId, input.name);

  if (existing) {
    const canonicalSubId = existing.subAgentId ?? input.subAgentId;
    // Preserve parentRunId linkage if a later event supplies it when the initial spawn lacked one.
    if (input.parentRunId && !existing.parentRunId) {
      db.prepare(
        `UPDATE cortex_bot_workers SET parent_run_id = ? WHERE id = ? AND parent_bot_id = ?`,
      ).run(input.parentRunId, existing.id, input.parentBotId);
    }
    const nextStatus = input.status ?? existing.status;
    const isContinuation = nextStatus === "running" && TERMINAL_WORKER_STATUSES.has(existing.status);
    if (isContinuation) {
      const nextSubId = input.subAgentId || canonicalSubId;
      appendChatTurn(db, {
        sessionId: existing.sessionId,
        role: "user",
        content: task?.trim() || "Continued subagent",
        tokensUsed: 0,
      });
      updateSessionLastUsed(db, existing.sessionId);
      openLiveWorkerStream(nextSubId, {
        parentBotId: input.parentBotId,
        sessionId: existing.sessionId,
        task,
      });
      const updated = updateBotWorkerRuntimeState(db, input.parentBotId, existing.id, {
        status: "running",
        subAgentId: nextSubId,
        attempts: (existing.attempts ?? 1) + 1,
        continuedFrom: input.continuedFrom ?? existing.continuedFrom ?? existing.subAgentId ?? null,
      });
      emitWorkerChanged(input.parentBotId, "continue");
      return updated ?? existing;
    }

    if (task) ensureWorkerTaskSeed(db, existing.sessionId, task);
    if (nextStatus === "running") {
      openLiveWorkerStream(canonicalSubId, {
        parentBotId: input.parentBotId,
        sessionId: existing.sessionId,
        task,
      });
    }
    if (nextStatus !== existing.status) {
      const updated = updateBotWorkerRuntimeState(db, input.parentBotId, existing.id, {
        status: nextStatus,
      });
      emitWorkerChanged(input.parentBotId, nextStatus === "running" ? "spawn" : "update");
      return updated ?? existing;
    }
    return existing;
  }

  const displayName = cleanWorkerDisplayName(input.name, input.subAgentId);
  const parentPosture = parentBotPosture(db, input.parentBotId);
  const res = spawnBotWorker(db, input.parentBotId, {
    name: displayName,
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
    toolPosture: parentPosture,
    status: input.status ?? "running",
    parentRunId: input.parentRunId,
    subAgentId: input.subAgentId,
    ...(task ? { systemPrompt: `You are subagent worker "${displayName}". Original delegated task:\n${task}` } : {}),
  });
  if (!res.ok) return null;

  if (task) ensureWorkerTaskSeed(db, res.worker.sessionId, task);
  if ((input.status ?? "running") === "running") {
    openLiveWorkerStream(input.subAgentId, {
      parentBotId: input.parentBotId,
      sessionId: res.worker.sessionId,
      task,
    });
    const wakeup = getBotWorkerWakeupService();
    if (wakeup) {
      void wakeup.registerWorkerWaits({
        parentBotId: input.parentBotId,
        workerId: res.worker.id,
        parentRunId: input.parentRunId,
      });
    }
  }
  emitWorkerChanged(input.parentBotId, "spawn");
  return res.worker;
}

/** Complete or fail a runtime subagent worker, seeding its drill-in chat session and emitting live sync. */
export function settleRuntimeSubAgentWorker(
  db: BotWorkersDb,
  opts: {
    readonly parentBotId?: string | undefined;
    readonly subAgentId: string;
    readonly altIds?: readonly (string | undefined)[] | undefined;
    readonly continuedFrom?: string | undefined;
    readonly parentRunId?: string | undefined;
    readonly name?: string | undefined;
    readonly status: "completed" | "failed";
    readonly output?: string | undefined;
    readonly error?: string | undefined;
    readonly costUsd?: number | undefined;
    readonly tokensUsed?: number | undefined;
    readonly toolsUsed?: readonly string[] | undefined;
  },
): BotWorkerRecord | null {
  let worker = lookupWorker(db, opts.subAgentId, opts.parentBotId, opts.continuedFrom, {
    altIds: opts.altIds,
    parentRunId: opts.parentRunId,
    name: opts.name,
  });
  if (!worker && opts.parentBotId) {
    worker = upsertRuntimeSubAgentWorker(db, {
      parentBotId: opts.parentBotId,
      subAgentId: opts.subAgentId,
      altIds: opts.altIds,
      continuedFrom: opts.continuedFrom,
      parentRunId: opts.parentRunId,
      name: opts.name,
      status: opts.status,
    });
  }
  if (!worker) {
    settleLiveChildRunRow(db, [opts.subAgentId, opts.continuedFrom, ...(opts.altIds ?? [])], opts.status);
    return null;
  }

  const canonicalSubId = worker.subAgentId ?? opts.subAgentId;

  const settledLive =
    settleLiveWorkerStream(canonicalSubId, {
      status: opts.status,
      output: opts.output,
      error: opts.error,
      tokensUsed: opts.tokensUsed,
      costUsd: opts.costUsd,
      toolsUsed: opts.toolsUsed,
    }) ??
    (opts.subAgentId !== canonicalSubId
      ? settleLiveWorkerStream(opts.subAgentId, {
          status: opts.status,
          output: opts.output,
          error: opts.error,
          tokensUsed: opts.tokensUsed,
          costUsd: opts.costUsd,
          toolsUsed: opts.toolsUsed,
        })
      : null);

  const recordedCalls =
    settledLive && settledLive.toolCalls.length > 0
      ? settledLive.toolCalls
      : (toolCallsBySubAgent.get(canonicalSubId) ?? toolCallsBySubAgent.get(opts.subAgentId) ?? []);
  const reasoningSteps = settledLive?.reasoningSteps ?? [];
  const finalContent =
    opts.status === "failed"
      ? (opts.error?.trim() || opts.output?.trim() || settledLive?.accumulatedText.trim() || "Subagent failed.")
      : (opts.output?.trim() || settledLive?.accumulatedText.trim() || "Subagent completed.");

  const attemptTokens = Math.max(opts.tokensUsed ?? 0, settledLive?.tokensUsed ?? 0);
  const appendedNewAttemptTurn = upsertWorkerAssistantSeed(db, worker.sessionId, {
    content: finalContent,
    tokensUsed: attemptTokens,
    toolsUsed: opts.toolsUsed,
    toolCalls: recordedCalls,
    reasoningSteps,
  });
  const cumulativeTokens = Math.max(
    sumWorkerSessionTokens(db, worker.sessionId),
    worker.tokensUsed ?? 0,
    attemptTokens,
  );
  const isAdditionalAttemptCost = appendedNewAttemptTurn && (worker.attempts ?? 1) > 1;
  const updated =
    updateBotWorkerRuntimeState(db, worker.parentBotId, worker.id, {
      status: opts.status,
      tokensUsed: cumulativeTokens,
      ...(opts.costUsd !== undefined
        ? isAdditionalAttemptCost
          ? { addCostUsd: opts.costUsd }
          : { costUsd: opts.costUsd }
        : {}),
    }) ?? worker;

  const firstUserTurn = getChatTurns(db, updated.sessionId).find((t) => t.role === "user");
  retainWorkerSnapshot({
    subAgentId: canonicalSubId,
    parentRunId: opts.parentRunId ?? updated.parentRunId ?? undefined,
    parentBotId: updated.parentBotId,
    workerId: updated.id,
    sessionId: updated.sessionId,
    task: firstUserTurn?.content ?? updated.name,
    output: finalContent,
    status: opts.status,
    toolCalls: recordedCalls,
    reasoningSteps,
    settledAt: Date.now(),
  });
  toolCallsBySubAgent.delete(canonicalSubId);
  toolCallsBySubAgent.delete(opts.subAgentId);
  settleLiveChildRunRow(
    db,
    [canonicalSubId, opts.subAgentId, opts.continuedFrom, updated.continuedFrom ?? undefined, ...(opts.altIds ?? [])],
    opts.status,
  );

  emitWorkerChanged(updated.parentBotId, opts.status === "failed" ? "fail" : "complete");
  const wakeup = getBotWorkerWakeupService();
  if (wakeup) {
    void wakeup.deliverWorkerWakeEvent({
      parentBotId: updated.parentBotId,
      workerId: updated.id,
      kind: opts.status === "failed" ? "failed" : "completed",
      summary: finalContent,
    });
  }
  return updated;
}

function resolveParentBotIdForEvent(
  db: BotWorkersDb,
  agentId: string,
  e: Record<string, unknown>,
): string | null {
  const explicit = asOptionalString(e.parentBotId);
  if (explicit && isConfiguredBot(db, explicit)) return explicit;

  const parentRunId = asOptionalString(e.parentRunId);
  if (parentRunId) {
    const parentAgent = getRunAgentId(db, parentRunId);
    if (isConfiguredBot(db, parentAgent)) return parentAgent;
  }

  const rootRunId = asOptionalString(e.rootRunId);
  if (rootRunId) {
    const rootAgent = getRunAgentId(db, rootRunId);
    if (isConfiguredBot(db, rootAgent)) return rootAgent;
  }

  if (isConfiguredBot(db, agentId)) return agentId;
  return null;
}

/**
 * Observe a bus event from `CortexIngestService.handleEvent` and bridge any
 * Bot-owned runtime subagent lifecycle events into `cortex_bot_workers`.
 * Never throws so ingest cannot be disrupted.
 */
export function syncRuntimeSubAgentIngestEvent(
  db: BotWorkersDb,
  agentId: string,
  runId: string,
  event: { readonly _tag: string } & Readonly<Record<string, unknown>>,
): void {
  try {
    const tag = event._tag;

    if (tag === "ToolCallStarted") {
      const toolName = asOptionalString(event.toolName);
      if (toolName && (SPAWN_TOOL_NAMES.has(toolName) || toolName === "manage-agents") && isConfiguredBot(db, agentId)) {
        captureSpawnToolArgs(agentId, toolName, event.args);
      }
      const subId = asOptionalString(event.subAgentId) ?? runId;
      const childWorker = lookupWorker(db, subId, undefined, asOptionalString(event.continuedFrom));
      if (childWorker) {
        const canonical = childWorker.subAgentId ?? subId;
        openLiveWorkerStream(canonical, { parentBotId: childWorker.parentBotId, sessionId: childWorker.sessionId });
        pushLiveWorkerEvent(canonical, "ingest", event);
      }
      return;
    }

    if (tag === "SubAgentSpawned") {
      const parentBotId = resolveParentBotIdForEvent(db, agentId, event);
      const subAgentId = asOptionalString(event.subAgentId) ?? asOptionalString(event.childId) ?? asOptionalString(event.childRunId) ?? runId;
      if (!parentBotId || !subAgentId) return;
      const altIds = [
        asOptionalString(event.subAgentId),
        asOptionalString(event.childId),
        asOptionalString(event.childRunId),
        asOptionalString(event.agentId),
      ].filter((v): v is string => Boolean(v && v !== subAgentId));
      upsertRuntimeSubAgentWorker(db, {
        parentBotId,
        subAgentId,
        altIds,
        continuedFrom: asOptionalString(event.continuedFrom),
        parentRunId: asOptionalString(event.parentRunId) ?? runId,
        name: asOptionalString(event.name) ?? asOptionalString(event.subAgentName) ?? asOptionalString(event.displayName) ?? asOptionalString(event.agentDisplayName),
        task: asOptionalString(event.task) ?? asOptionalString(event.taskPrompt) ?? asOptionalString(event.prompt) ?? asOptionalString(event.instructions),
        provider: asOptionalString(event.provider),
        model: asOptionalString(event.model),
        status: "running",
      });
      return;
    }

    if (tag === "SubAgentCompleted" || tag === "SubAgentFailed") {
      const parentBotId = resolveParentBotIdForEvent(db, agentId, event) ?? undefined;
      const subAgentId = asOptionalString(event.subAgentId) ?? asOptionalString(event.childId) ?? asOptionalString(event.childRunId) ?? runId;
      if (!subAgentId) return;
      const altIds = [
        asOptionalString(event.subAgentId),
        asOptionalString(event.childId),
        asOptionalString(event.childRunId),
        asOptionalString(event.agentId),
      ].filter((v): v is string => Boolean(v && v !== subAgentId));
      const success = tag === "SubAgentCompleted" && event.success !== false;
      const toolsUsed = Array.isArray(event.toolsUsed)
        ? event.toolsUsed.filter((t): t is string => typeof t === "string")
        : undefined;
      settleRuntimeSubAgentWorker(db, {
        parentBotId,
        subAgentId,
        altIds,
        continuedFrom: asOptionalString(event.continuedFrom),
        parentRunId: asOptionalString(event.parentRunId) ?? runId,
        name: asOptionalString(event.name) ?? asOptionalString(event.subAgentName),
        status: success ? "completed" : "failed",
        output: asOptionalString(event.output) ?? asOptionalString(event.result),
        error: asOptionalString(event.error) ?? asOptionalString(event.reason),
        costUsd: typeof event.costUsd === "number" ? event.costUsd : typeof event.cost === "number" ? event.cost : undefined,
        tokensUsed: typeof event.tokensUsed === "number" ? event.tokensUsed : undefined,
        toolsUsed,
      });
      return;
    }

    // Standard framework EventBus lifecycle for runtime `spawn-agent` child runs:
    if (tag === "AgentStarted") {
      const parentRunId = asOptionalString(event.parentRunId);
      if (!parentRunId) return;
      const parentBotId = resolveParentBotIdForEvent(db, "", event);
      if (!parentBotId) return;
      const subAgentId = asOptionalString(event.subAgentId) ?? runId;
      const altIds = [
        asOptionalString(event.runId),
        asOptionalString(event.childId),
        asOptionalString(event.agentId),
      ].filter((v): v is string => Boolean(v && v !== subAgentId));
      upsertRuntimeSubAgentWorker(db, {
        parentBotId,
        subAgentId,
        altIds,
        continuedFrom: asOptionalString(event.continuedFrom),
        parentRunId,
        name: asOptionalString(event.agentDisplayName) ?? asOptionalString(event.agentId) ?? runId,
        task: asOptionalString(event.task) ?? asOptionalString(event.prompt),
        provider: asOptionalString(event.provider),
        model: asOptionalString(event.model),
        status: "running",
      });
      return;
    }

    if (tag === "ToolCallCompleted" || tag === "ToolCallFailed") {
      const toolName = asOptionalString(event.toolName);
      if (!toolName) return;
      // Record child tool call if this run is a tracked subagent worker
      const subId = asOptionalString(event.subAgentId) ?? runId;
      const childWorker = lookupWorker(db, subId, undefined, asOptionalString(event.continuedFrom));
      if (childWorker) {
        const canonical = childWorker.subAgentId ?? subId;
        const resStr = storedToolResultText(toolName, event.result);
        recordSubAgentToolCall(canonical, {
          id: asOptionalString(event.callId) ?? `${toolName}-${Date.now()}`,
          name: toolName,
          status: tag === "ToolCallFailed" || event.success === false ? "failed" : "done",
          iteration: typeof event.iteration === "number" ? event.iteration : 1,
          ...(event.args !== undefined ? { args: event.args } : {}),
          ...(resStr !== undefined ? { result: resStr } : {}),
        });
        openLiveWorkerStream(canonical, { parentBotId: childWorker.parentBotId, sessionId: childWorker.sessionId });
        pushLiveWorkerEvent(canonical, "ingest", event);
      }
      return;
    }

    if (
      tag === "TextDelta" ||
      tag === "ThoughtEmitted" ||
      tag === "ThinkingEmitted" ||
      tag === "ReasoningStepCompleted" ||
      tag === "IterationProgress" ||
      tag === "LLMRequestCompleted" ||
      tag === "TokenUsage" ||
      tag === "UserSteeringQueued" ||
      tag === "UserSteeringApplied" ||
      tag === "SteeringApplied"
    ) {
      const subId = asOptionalString(event.subAgentId) ?? runId;
      const childWorker = lookupWorker(db, subId, undefined, asOptionalString(event.continuedFrom));
      if (childWorker) {
        const canonical = childWorker.subAgentId ?? subId;
        openLiveWorkerStream(canonical, { parentBotId: childWorker.parentBotId, sessionId: childWorker.sessionId });
        pushLiveWorkerEvent(canonical, "ingest", event);
      }
      return;
    }

    if (tag === "AgentCompleted" || tag === "TaskFailed" || tag === "AgentAborted") {
      const continuedFrom = asOptionalString(event.continuedFrom);
      const childWorker = lookupWorker(db, runId, undefined, continuedFrom);
      if (!childWorker) return;
      const failed = tag !== "AgentCompleted" || event.success === false;
      settleRuntimeSubAgentWorker(db, {
        parentBotId: childWorker.parentBotId,
        subAgentId: runId,
        continuedFrom,
        status: failed ? "failed" : "completed",
        output: asOptionalString(event.output) ?? asOptionalString(event.result),
        error: asOptionalString(event.error) ?? asOptionalString(event.reason),
        costUsd: typeof event.cost === "number" ? event.cost : undefined,
        tokensUsed: typeof event.totalTokens === "number" ? event.totalTokens : undefined,
      });
    }
  } catch {
    /* Runtime worker bridge must never fail event ingest */
  }
}

/**
 * Observe a Bot Home Chat SSE stream event (`SubAgentActivity` / `ToolCallStarted`)
 * so subagent outputs, tool calls, and spawn tasks sync immediately into `cortex_bot_workers`.
 */
export function syncChatSubAgentStreamEvent(
  db: BotWorkersDb,
  sessionAgentConfig: Record<string, unknown>,
  event: { readonly _tag: string } & Readonly<Record<string, unknown>>,
): void {
  try {
    if (sessionAgentConfig.isBotHomeChat !== true) return;
    const parentBotId = asOptionalString(sessionAgentConfig.botId);
    if (!parentBotId) return;

    if (event._tag === "ToolCallStarted") {
      const toolName = asOptionalString(event.toolName);
      if (toolName && (SPAWN_TOOL_NAMES.has(toolName) || toolName === "manage-agents")) {
        captureSpawnToolArgs(parentBotId, toolName, event.args);
      }
      return;
    }

    if (event._tag !== "SubAgentActivity") return;
    const run = event.run;
    const inner = event.event;
    if (!isRecord(run) || !isRecord(inner)) return;

    // `run.key` is the stable per-child taskId matching EventBus `AgentStarted` runId,
    // whereas `run.runId` can be a hierarchical RunContext id (`<parent>.<name>-<hex>`).
    const runKey = asOptionalString(run.key);
    const runRunId = asOptionalString(run.runId);
    const subAgentId = runKey ?? runRunId;
    if (!subAgentId) return;
    const altIds = [runKey, runRunId, asOptionalString(run.childId), asOptionalString(run.agentId)].filter(
      (v): v is string => Boolean(v && v !== subAgentId),
    );
    const continuedFrom = asOptionalString(run.continuedFrom) ?? asOptionalString(inner.continuedFrom);
    const parentRunId = asOptionalString(run.parentRunId);
    const name = asOptionalString(run.name) ?? subAgentId;
    const innerTag = asOptionalString(inner._tag);

    if (innerTag === "PhaseStarted") {
      upsertRuntimeSubAgentWorker(db, {
        parentBotId,
        subAgentId,
        altIds,
        continuedFrom,
        parentRunId,
        name,
        status: "running",
      });
      return;
    }

    if (
      innerTag === "TextDelta" ||
      innerTag === "ThoughtEmitted" ||
      innerTag === "ThinkingEmitted" ||
      innerTag === "IterationProgress" ||
      innerTag === "ToolCallStarted" ||
      innerTag === "TokenUsage" ||
      innerTag === "UserSteeringQueued" ||
      innerTag === "UserSteeringApplied" ||
      innerTag === "SteeringApplied"
    ) {
      const worker = upsertRuntimeSubAgentWorker(db, {
        parentBotId,
        subAgentId,
        altIds,
        continuedFrom,
        parentRunId,
        name,
        status: "running",
      });
      pushLiveWorkerEvent(worker?.subAgentId ?? subAgentId, "stream", { ...inner, _tag: innerTag });
      return;
    }

    if (innerTag === "ToolCallCompleted") {
      const toolName = asOptionalString(inner.toolName);
      if (toolName) {
        const worker = upsertRuntimeSubAgentWorker(db, {
          parentBotId,
          subAgentId,
          altIds,
          continuedFrom,
          parentRunId,
          name,
          status: "running",
        });
        const targetSubId = worker?.subAgentId ?? subAgentId;
        const resStr = storedToolResultText(toolName, inner.result);
        recordSubAgentToolCall(targetSubId, {
          id: asOptionalString(inner.callId) ?? `${toolName}-${Date.now()}`,
          name: toolName,
          status: inner.success === false ? "failed" : "done",
          iteration: typeof inner.iteration === "number" ? inner.iteration : 1,
          ...(inner.args !== undefined ? { args: inner.args } : {}),
          ...(resStr !== undefined ? { result: resStr } : {}),
        });
        pushLiveWorkerEvent(targetSubId, "stream", { ...inner, _tag: innerTag });
      }
      return;
    }

    if (innerTag === "StreamCompleted") {
      const meta = isRecord(inner.metadata) ? inner.metadata : undefined;
      const costUsd = typeof meta?.cost === "number" ? meta.cost : undefined;
      const tokensUsed = typeof meta?.tokensUsed === "number" ? meta.tokensUsed : undefined;
      const toolSummary = Array.isArray(inner.toolSummary)
        ? inner.toolSummary
            .map((t) => (isRecord(t) ? asOptionalString(t.name) : undefined))
            .filter((n): n is string => Boolean(n))
        : undefined;
      settleRuntimeSubAgentWorker(db, {
        parentBotId,
        subAgentId,
        altIds,
        continuedFrom,
        parentRunId,
        name,
        status: inner.success === false ? "failed" : "completed",
        output: asOptionalString(inner.output),
        error: asOptionalString(inner.error),
        costUsd,
        tokensUsed,
        toolsUsed: toolSummary,
      });
    }
  } catch {
    /* Stream worker bridge must never interrupt SSE streaming */
  }
}
