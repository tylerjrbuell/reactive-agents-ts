/**
 * Durable ChatSession binding for Cortex chat threads (Wave 2: Item 349 + GH #611).
 *
 * Binds each Cortex Chat thread 1:1 to `@reactive-agents/runtime`'s `SessionEntryStore`
 * initialized directly on Cortex's existing SQLite DB (zero second DB — C1), projects
 * structured `KernelMessage[]` via `projectSession`, persists DAG entries + GH #611
 * `groundedIds` + cache telemetry + sticky `SessionSnapshot`, and injects `sessionMessages`
 * into `agent.run`/`agent.runStream` so Cortex never flattens conversation history.
 */
import { Effect } from "effect";
import {
  computeSessionCacheTelemetry, contentText, emptySessionSnapshot, extractSessionEntryChain,
  generateSessionEntryId, normalizeContent,
  type ActivatedSkillRef, type ActiveChildRef, type ActiveGrantRef, type AgentEvent,
  type CompactBoundarySessionEntry, type CompactPinnedState, type HydratedMcpServerRef,
  type MessageContent, type SessionCacheTelemetry, type SessionEntry, type SessionSnapshot,
  type SuspendedGoal, type ToolCallSessionEntry, type ToolResultSessionEntry, type TurnSessionEntry,
} from "@reactive-agents/core";
import {
  buildCompactBoundaryEntry, buildEvidenceCorpusFromSteps, extractIdentifiers, projectSession,
  type KernelMessage, type ReasoningStep, type SessionProjection, type SessionVolatileTurnContext,
} from "@reactive-agents/reasoning";
import {
  ChatSession, createDurableChatSession, initSessionEntrySchema, isContinueMessage, makeSessionEntryStore,
  type ChatReply, type ChatSessionTurnToolCall, type SessionEntryStore, type SessionSnapshotPatch, type TaskInput,
} from "@reactive-agents/runtime";
import { detectToolCallShape } from "@reactive-agents/tools";
import type { CortexDb } from "../db/toolset-queries.js";
import { getChatActivatedSkills } from "../db/chat-carried-tools-queries.js";
import { getChatSession, getChatTurns } from "../db/chat-queries.js";
import { CortexError } from "../errors.js";
import type { ChatStreamEvent } from "./chat-detached-turn.js";
import { historyContentOf, isInterruptedOutcome, type StoredTurnOutcome, type StoredTurnTrace } from "./chat-turn-trace.js";

type DurableDatabaseLike = Parameters<typeof initSessionEntrySchema>[0];
type DurableStatementLike = ReturnType<DurableDatabaseLike["prepare"]>;
type StatementRunArgs = Parameters<ReturnType<CortexDb["prepare"]>["run"]>;

/** Wrap `CortexDb` into the `DatabaseLike` contract expected by `initSessionEntrySchema` / `makeSessionEntryStore`. */
export function asDatabaseLike(db: CortexDb): DurableDatabaseLike {
  const wrapStmt = (stmt: ReturnType<CortexDb["prepare"]>): DurableStatementLike => ({
    run: (...params: unknown[]) => { const res = stmt.run(...(params as StatementRunArgs)); return { changes: res.changes, lastInsertRowid: res.lastInsertRowid }; },
    get: (...params: unknown[]) => { const row = stmt.get(...(params as StatementRunArgs)); return row === null ? undefined : row; },
    all: (...params: unknown[]) => stmt.all(...(params as StatementRunArgs)),
  });
  return {
    exec: (sql: string) => { db.exec(sql); },
    prepare: (sql: string) => wrapStmt(db.prepare(sql)),
    query: (sql: string) => wrapStmt(db.query(sql)),
    transaction: ((fn: (...args: never[]) => unknown) => db.transaction(fn)) as DurableDatabaseLike["transaction"],
    close: () => { db.close(); },
  };
}

const taskInputToText = (input: TaskInput): string =>
  typeof input === "string" ? input : contentText(normalizeContent(input));

function dedupeStrings(lists: readonly (readonly string[] | undefined)[], caseInsensitive: boolean): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      const key = caseInsensitive ? item.toLowerCase() : item;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function formatPausedGoalReminder(sg: SuspendedGoal): string {
  const details = [`reason=${sg.reason}`];
  if (sg.runId !== undefined) details.push(`runId=${sg.runId}`);
  if (sg.gateId !== undefined) details.push(`gateId=${sg.gateId}`);
  if (sg.pendingSummary?.trim()) details.push(`pending=${sg.pendingSummary.trim()}`);
  return `Resume suspended goal: ${sg.goal} (${details.join(", ")})`;
}

function parseArgsObject(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { return { raw }; }
  }
  return {};
}

interface ExtractedToolPair {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly thought?: string;
  readonly result: MessageContent;
  readonly isError?: boolean;
  readonly storedKey?: string;
  readonly spilloverPath?: string;
  readonly rawChars?: number;
}

function extractToolPairs(record: CortexDurableTurnRecord): readonly ExtractedToolPair[] {
  if (record.toolCalls && record.toolCalls.length > 0) {
    return record.toolCalls.map((tc, idx) => ({
      toolCallId: tc.toolCallId ?? `tc_${idx + 1}`,
      toolName: tc.toolName,
      arguments: { ...tc.arguments },
      ...(tc.thought !== undefined ? { thought: tc.thought } : {}),
      result: normalizeContent(tc.result),
      ...(tc.isError !== undefined ? { isError: tc.isError } : {}),
      ...(tc.storedKey !== undefined ? { storedKey: tc.storedKey } : {}),
      ...(tc.spilloverPath !== undefined ? { spilloverPath: tc.spilloverPath } : {}),
      ...(tc.rawChars !== undefined ? { rawChars: tc.rawChars } : {}),
    }));
  }
  const steps = record.reasoningSteps;
  if (!steps || steps.length === 0) return [];
  const pending: { readonly toolCallId: string; readonly toolName: string; readonly arguments: Record<string, unknown>; readonly thought?: string }[] = [];
  const pairs: ExtractedToolPair[] = [];
  let lastThought: string | undefined;
  let seq = 0;
  for (const step of steps) {
    if (step.type === "thought") { if (step.content.trim()) lastThought = step.content; continue; }
    const meta = step.metadata ?? {};
    if (step.type === "action") {
      seq += 1;
      const tcMeta = meta.toolCall as { readonly id?: string; readonly name?: string; readonly arguments?: unknown } | undefined;
      const toolName = tcMeta?.name ?? (typeof meta.toolUsed === "string" ? meta.toolUsed : typeof meta.toolName === "string" ? meta.toolName : typeof meta.tool === "string" ? meta.tool : "tool");
      if (toolName === "system" || toolName === "final-answer") continue;
      const toolCallId = tcMeta?.id ?? (typeof meta.toolCallId === "string" ? meta.toolCallId : typeof meta.callId === "string" ? meta.callId : `tc_${seq}`);
      pending.push({ toolCallId, toolName, arguments: parseArgsObject(tcMeta?.arguments ?? meta.arguments ?? meta.input), ...(lastThought !== undefined ? { thought: lastThought } : {}) });
      lastThought = undefined;
    } else if (step.type === "observation") {
      const obsResult = meta.observationResult as { readonly toolName?: string; readonly success?: boolean } | undefined;
      const obsTool = obsResult?.toolName ?? (typeof meta.toolName === "string" ? meta.toolName : typeof meta.tool === "string" ? meta.tool : undefined);
      if (obsTool === "system" || obsTool === "final-answer") continue;
      const obsCallId = typeof meta.toolCallId === "string" ? meta.toolCallId : typeof meta.callId === "string" ? meta.callId : undefined;
      const idx = obsCallId !== undefined ? pending.findIndex((a) => a.toolCallId === obsCallId) : obsTool !== undefined ? pending.findIndex((a) => a.toolName === obsTool) : pending.length > 0 ? 0 : -1;
      const matched = idx >= 0 ? pending.splice(idx, 1)[0] : undefined;
      const storedKey = typeof meta.storedKey === "string" ? meta.storedKey : undefined;
      const fullContent = storedKey && record.scratchpad?.[storedKey] !== undefined ? record.scratchpad[storedKey]! : step.content;
      const isError = obsResult?.success === false || meta.success === false || meta.isError === true ? true : undefined;
      const spilled = meta.spilled as { readonly path?: string; readonly rawChars?: number } | undefined;
      pairs.push({
        toolCallId: matched?.toolCallId ?? obsCallId ?? `tc_${++seq}`,
        toolName: matched?.toolName ?? obsTool ?? "tool",
        arguments: matched?.arguments ?? {},
        ...(matched?.thought !== undefined ? { thought: matched.thought } : {}),
        result: fullContent,
        ...(isError !== undefined ? { isError } : {}),
        ...(storedKey !== undefined ? { storedKey } : {}),
        ...(typeof spilled?.path === "string" ? { spilloverPath: spilled.path } : {}),
        ...(typeof spilled?.rawChars === "number" ? { rawChars: spilled.rawChars } : {}),
      });
    }
  }
  return pairs;
}

function applySnapshotPatch(base: SessionSnapshot, patch: SessionSnapshotPatch | undefined, nowMs: number): SessionSnapshot {
  if (!patch) return base;
  const nextSuspended = patch.suspendedGoal === null ? undefined : (patch.suspendedGoal ?? base.suspendedGoal);
  return {
    sessionId: base.sessionId,
    activatedSkills: patch.activatedSkills !== undefined ? [...patch.activatedSkills] : base.activatedSkills,
    hydratedMcpServers: patch.hydratedMcpServers !== undefined ? [...patch.hydratedMcpServers] : base.hydratedMcpServers,
    activeGrants: patch.activeGrants !== undefined ? [...patch.activeGrants] : base.activeGrants,
    activeChildren: patch.activeChildren !== undefined ? [...patch.activeChildren] : base.activeChildren,
    ...(nextSuspended !== undefined ? { suspendedGoal: nextSuspended } : {}),
    updatedAt: nowMs,
  };
}

function snapshotsEqual(a: SessionSnapshot, b: SessionSnapshot): boolean {
  const { updatedAt: _a, ...ra } = a;
  const { updatedAt: _b, ...rb } = b;
  return JSON.stringify(ra) === JSON.stringify(rb);
}

function buildAutoPinnedState(entries: readonly SessionEntry[], snapshot: SessionSnapshot, extra?: CompactPinnedState): CompactPinnedState | undefined {
  const firstUser = entries.find((e): e is TurnSessionEntry => e.kind === "turn" && e.role === "user");
  const goal = extra?.goal ?? snapshot.suspendedGoal?.goal ?? (firstUser ? contentText(firstUser.content).slice(0, 240) : undefined);
  const pathKeys = ["path", "filePath", "file_path", "targetPath", "filename"] as const;
  const rawPaths: string[] = [];
  const idLists: (readonly string[] | undefined)[] = [];
  const errors: string[] = [];
  for (const entry of entries) {
    if (entry.kind === "tool_call") {
      for (const k of pathKeys) { const v = entry.arguments[k]; if (typeof v === "string" && v.trim()) rawPaths.push(v.trim()); }
    } else if (entry.kind === "tool_result") {
      idLists.push(entry.groundedIds);
      if (entry.isError) { const p = contentText(entry.content).trim().slice(0, 160); if (p) errors.push(`${entry.toolName}: ${p}`); }
    } else if (entry.kind === "turn" && entry.role === "assistant") {
      idLists.push(entry.groundedIds);
      if (entry.failed && entry.error) errors.push(entry.error);
    }
  }
  const touchedPaths = dedupeStrings([rawPaths, extra?.touchedPaths], false);
  const pinnedIds = dedupeStrings([...idLists, extra?.pinnedIds], true);
  const unresolvedApprovals = dedupeStrings([snapshot.suspendedGoal?.reason === "pending_decision_gate" && snapshot.suspendedGoal.gateId ? [snapshot.suspendedGoal.gateId] : undefined, extra?.unresolvedApprovals], false);
  const unresolvedErrors = dedupeStrings([errors, extra?.unresolvedErrors], false);
  const out: { goal?: string; touchedPaths?: readonly string[]; pinnedIds?: readonly string[]; unresolvedApprovals?: readonly string[]; unresolvedErrors?: readonly string[] } = {};
  if (goal?.trim()) out.goal = goal;
  if (touchedPaths.length > 0) out.touchedPaths = touchedPaths;
  if (pinnedIds.length > 0) out.pinnedIds = pinnedIds;
  if (unresolvedApprovals.length > 0) out.unresolvedApprovals = unresolvedApprovals;
  if (unresolvedErrors.length > 0) out.unresolvedErrors = unresolvedErrors;
  return Object.keys(out).length > 0 ? out : undefined;
}

function estimateEntriesTokens(entries: readonly SessionEntry[]): number {
  let chars = 0;
  for (const e of entries) {
    if (e.kind === "turn" || e.kind === "tool_result") chars += contentText(e.content).length;
    else if (e.kind === "tool_call") chars += e.toolName.length + JSON.stringify(e.arguments).length;
    else if (e.kind === "compact_boundary") chars += e.summary.length;
  }
  return Math.ceil(chars / 4);
}

/** Input to {@link CortexDurableChatStore.recordCompletedTurn}. */
export interface CortexDurableTurnRecord {
  readonly userContent: TaskInput;
  readonly assistantContent: string;
  readonly runId?: string;
  readonly toolCalls?: readonly ChatSessionTurnToolCall[];
  readonly reasoningSteps?: readonly { readonly id?: string; readonly type: string; readonly content: string; readonly metadata?: Record<string, unknown> }[];
  readonly scratchpad?: Readonly<Record<string, string>>;
  readonly failed?: boolean;
  readonly error?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly snapshotPatch?: SessionSnapshotPatch;
  readonly suspendedGoal?: SuspendedGoal | null;
}

/** Result of {@link CortexDurableChatStore.projectForTurn}. */
export interface CortexTurnProjectionResult {
  readonly projection: SessionProjection;
  readonly snapshot: SessionSnapshot;
  readonly resumedSuspendedGoal: boolean;
}

/** Result of {@link CortexDurableChatStore.recordCompletedTurn}. */
export interface CortexRecordedTurnResult {
  readonly entryId: string;
  readonly groundedIds: readonly string[];
  readonly snapshot: SessionSnapshot;
  readonly telemetry: SessionCacheTelemetry;
}

/** Durable ChatSession DAG & sticky `SessionSnapshot` store backed by Cortex's existing SQLite DB (zero second DB — C1). */
export class CortexDurableChatStore {
  private readonly db: CortexDb;
  readonly store: SessionEntryStore;

  constructor(db: CortexDb) {
    this.db = db;
    const dbLike = asDatabaseLike(db);
    initSessionEntrySchema(dbLike);
    this.store = makeSessionEntryStore(dbLike);
  }

  /** Seed legacy or `seedTurns` rows from `cortex_chat_turns` into `session_entries` on first access. */
  ensureSeededFromTurns(sessionId: string): readonly SessionEntry[] {
    const existing = Effect.runSync(this.store.getSessionChain(sessionId));
    if (existing.length > 0) return existing;
    const turns = getChatTurns(this.db, sessionId);
    if (turns.length === 0) return [];
    const filtered: Array<{ readonly role: "user" | "assistant"; readonly content: string; readonly ts: number; readonly runId?: string; readonly groundedIds?: readonly string[]; readonly failed?: boolean; readonly error?: string; readonly inputTokens?: number; readonly outputTokens?: number }> = [];
    for (const t of turns) {
      if (t.role === "assistant" && t.incomplete && t.content.trim().length === 0) continue;
      if (t.role === "assistant" && detectToolCallShape(t.content, []).shaped) {
        if (filtered.length > 0 && filtered[filtered.length - 1]!.role === "user") filtered.pop();
        continue;
      }
      if (t.role === "user") {
        filtered.push({ role: "user", content: t.content, ts: t.ts });
      } else {
        const failed = t.trace?.outcome?.success === false ? true : undefined;
        filtered.push({
          role: "assistant",
          content: historyContentOf(t),
          ts: t.ts,
          ...(t.runId ? { runId: t.runId } : {}),
          groundedIds: t.trace?.groundedIds ? [...t.trace.groundedIds] : [],
          ...(failed ? { failed: true, ...(t.trace?.outcome?.error ? { error: t.trace.outcome.error } : {}) } : {}),
          ...(typeof t.tokensIn === "number" ? { inputTokens: Math.trunc(t.tokensIn) } : {}),
          ...(typeof t.tokensOut === "number" ? { outputTokens: Math.trunc(t.tokensOut) } : {}),
        });
      }
    }
    let parentEntryId: string | null = null;
    for (const item of filtered) {
      const entryId = generateSessionEntryId();
      const entry: TurnSessionEntry = {
        entryId, parentEntryId, sessionId,
        ...(item.runId !== undefined ? { runId: item.runId } : {}),
        timestamp: item.ts, kind: "turn", role: item.role, content: item.content,
        ...(item.role === "assistant" ? { groundedIds: item.groundedIds ?? [] } : {}),
        ...(item.failed ? { failed: true } : {}),
        ...(item.error !== undefined ? { error: item.error } : {}),
        ...(item.inputTokens !== undefined ? { inputTokens: item.inputTokens } : {}),
        ...(item.outputTokens !== undefined ? { outputTokens: item.outputTokens } : {}),
      };
      Effect.runSync(this.store.appendSessionEntry(entry));
      parentEntryId = entryId;
    }
    return Effect.runSync(this.store.getSessionChain(sessionId));
  }

  /** Resync DAG turn entries from `cortex_chat_turns` after `rewind` or `editSummary` (logical reset then reseed), preserving sticky `SessionSnapshot`. */
  resyncFromTurns(sessionId: string): void {
    const preserved = Effect.runSync(this.store.getLatestSessionSnapshot(sessionId));
    Effect.runSync(this.store.deleteSessionEntries(sessionId));
    if (preserved !== undefined) Effect.runSync(this.store.saveSessionSnapshot(preserved));
    this.ensureSeededFromTurns(sessionId);
  }

  /** Project the active DAG lineage into structured `KernelMessage[]`, resolving `"continue"` against `suspendedGoal`. */
  projectForTurn(
    sessionId: string,
    opts: { readonly input: TaskInput; readonly staticSystemPrompt?: string; readonly tools?: readonly unknown[]; readonly numCtx?: number; readonly volatileContext?: SessionVolatileTurnContext; readonly resumeSuspendedGoal?: boolean },
  ): CortexTurnProjectionResult {
    const entries = this.ensureSeededFromTurns(sessionId);
    const snapshot = this.getSnapshot(sessionId);
    const text = taskInputToText(opts.input);
    const shouldResumeSuspended = snapshot.suspendedGoal !== undefined && (isContinueMessage(text) || opts.resumeSuspendedGoal === true);
    let volatileContext: SessionVolatileTurnContext | undefined = opts.volatileContext;
    if (shouldResumeSuspended && snapshot.suspendedGoal !== undefined) {
      const reminder = formatPausedGoalReminder(snapshot.suspendedGoal);
      volatileContext = { ...volatileContext, pausedGoalReminder: volatileContext?.pausedGoalReminder ? `${volatileContext.pausedGoalReminder}\n${reminder}` : reminder };
    }
    const projection = projectSession({
      entries,
      staticSystemPrompt: opts.staticSystemPrompt ?? "",
      tools: opts.tools ?? [],
      currentTurn: { content: normalizeContent(opts.input), ...(volatileContext !== undefined ? { volatileContext } : {}) },
      ...(typeof opts.numCtx === "number" && opts.numCtx > 0 ? { policy: { numCtx: opts.numCtx } } : {}),
    });
    return { projection, snapshot, resumedSuspendedGoal: shouldResumeSuspended };
  }

  /** Append structured `turn`/`tool_call`/`tool_result` DAG entries, GH #611 `groundedIds`, and sticky `SessionSnapshot`. */
  recordCompletedTurn(sessionId: string, record: CortexDurableTurnRecord): CortexRecordedTurnResult {
    const activeChain = extractSessionEntryChain(this.ensureSeededFromTurns(sessionId));
    let headEntryId: string | null = activeChain.length > 0 ? activeChain[activeChain.length - 1]!.entryId : null;
    const append = (entry: SessionEntry): void => { Effect.runSync(this.store.appendSessionEntry(entry)); headEntryId = entry.entryId; };
    const tsBase = Date.now();
    append({
      entryId: generateSessionEntryId(), parentEntryId: headEntryId, sessionId,
      ...(record.runId !== undefined ? { runId: record.runId } : {}),
      timestamp: tsBase, kind: "turn", role: "user", content: normalizeContent(record.userContent),
    });
    const toolPairs = extractToolPairs(record);
    const perToolGroundedIds: (readonly string[])[] = [];
    for (let i = 0; i < toolPairs.length; i++) {
      const pair = toolPairs[i]!;
      const callEntry: ToolCallSessionEntry = {
        entryId: generateSessionEntryId(), parentEntryId: headEntryId, sessionId,
        ...(record.runId !== undefined ? { runId: record.runId } : {}),
        timestamp: tsBase + i * 2 + 1, kind: "tool_call", toolCallId: pair.toolCallId, toolName: pair.toolName, arguments: pair.arguments,
        ...(pair.thought !== undefined ? { thought: pair.thought } : {}),
      };
      append(callEntry);
      const obsGrounded = extractIdentifiers(contentText(pair.result));
      perToolGroundedIds.push(obsGrounded);
      const resultEntry: ToolResultSessionEntry = {
        entryId: generateSessionEntryId(), parentEntryId: headEntryId, sessionId,
        ...(record.runId !== undefined ? { runId: record.runId } : {}),
        timestamp: tsBase + i * 2 + 2, kind: "tool_result", toolCallId: pair.toolCallId, toolName: pair.toolName, content: pair.result,
        ...(pair.isError !== undefined ? { isError: pair.isError } : {}),
        ...(pair.storedKey !== undefined ? { storedKey: pair.storedKey } : {}),
        ...(pair.spilloverPath !== undefined ? { spilloverPath: pair.spilloverPath } : {}),
        ...(pair.rawChars !== undefined ? { rawChars: pair.rawChars } : {}),
        groundedIds: obsGrounded,
      };
      append(resultEntry);
    }
    const stepCorpusIds = record.reasoningSteps?.length
      ? extractIdentifiers(buildEvidenceCorpusFromSteps(record.reasoningSteps as readonly ReasoningStep[], record.scratchpad ? new Map(Object.entries(record.scratchpad)) : undefined))
      : [];
    const groundedIds = dedupeStrings([...perToolGroundedIds, stepCorpusIds], true);
    const assistantEntry: TurnSessionEntry = {
      entryId: generateSessionEntryId(), parentEntryId: headEntryId, sessionId,
      ...(record.runId !== undefined ? { runId: record.runId } : {}),
      timestamp: tsBase + toolPairs.length * 2 + 3, kind: "turn", role: "assistant", content: record.assistantContent, groundedIds,
      ...(record.failed ? { failed: true } : {}),
      ...(record.failed && record.error !== undefined ? { error: record.error } : {}),
      ...(typeof record.inputTokens === "number" ? { inputTokens: Math.trunc(record.inputTokens) } : {}),
      ...(typeof record.outputTokens === "number" ? { outputTokens: Math.trunc(record.outputTokens) } : {}),
      ...(typeof record.cacheReadTokens === "number" ? { cacheReadTokens: Math.trunc(record.cacheReadTokens) } : {}),
      ...(typeof record.cacheCreationTokens === "number" ? { cacheCreationTokens: Math.trunc(record.cacheCreationTokens) } : {}),
    };
    append(assistantEntry);
    const nowAfter = Date.now();
    const persistedSnap = Effect.runSync(this.store.getLatestSessionSnapshot(sessionId));
    const currentSnap = persistedSnap ?? emptySessionSnapshot(sessionId, nowAfter);
    const mergedPatch: SessionSnapshotPatch | undefined = record.snapshotPatch !== undefined || record.suspendedGoal !== undefined
      ? { ...(record.snapshotPatch ?? {}), ...(record.suspendedGoal !== undefined ? { suspendedGoal: record.suspendedGoal } : {}) }
      : undefined;
    let nextSnap = applySnapshotPatch(currentSnap, mergedPatch, nowAfter);
    const explicitSuspended = record.snapshotPatch?.suspendedGoal !== undefined || record.suspendedGoal !== undefined;
    if (!explicitSuspended && record.failed !== true && nextSnap.suspendedGoal !== undefined) {
      const { suspendedGoal: _cleared, ...rest } = nextSnap;
      nextSnap = { ...rest, updatedAt: nowAfter };
    }
    const changed = !snapshotsEqual(currentSnap, nextSnap);
    if (changed || persistedSnap === undefined) Effect.runSync(this.store.saveSessionSnapshot(nextSnap));
    if (changed) {
      append({
        entryId: generateSessionEntryId(), parentEntryId: headEntryId, sessionId,
        ...(record.runId !== undefined ? { runId: record.runId } : {}),
        timestamp: nowAfter, kind: "session_snapshot", snapshot: nextSnap,
      });
    }
    return { entryId: assistantEntry.entryId, groundedIds, snapshot: this.getSnapshot(sessionId), telemetry: computeSessionCacheTelemetry(this.listLogEntries(sessionId)) };
  }

  /** Apply a partial sticky `SessionSnapshot` update and record a `session_snapshot` entry when changed. */
  updateSnapshot(sessionId: string, patch: SessionSnapshotPatch): SessionSnapshot {
    this.ensureSeededFromTurns(sessionId);
    const nowMs = Date.now();
    const persisted = Effect.runSync(this.store.getLatestSessionSnapshot(sessionId));
    const current = persisted ?? emptySessionSnapshot(sessionId, nowMs);
    const next = applySnapshotPatch(current, patch, nowMs);
    const changed = !snapshotsEqual(current, next);
    if (changed || persisted === undefined) Effect.runSync(this.store.saveSessionSnapshot(next));
    if (changed) {
      const chain = Effect.runSync(this.store.getSessionChain(sessionId));
      Effect.runSync(this.store.appendSessionEntry({
        entryId: generateSessionEntryId(), parentEntryId: chain.length > 0 ? chain[chain.length - 1]!.entryId : null,
        sessionId, timestamp: nowMs, kind: "session_snapshot", snapshot: next,
      }));
    }
    return this.getSnapshot(sessionId);
  }

  /** Record a hydrated MCP server on the session's sticky `SessionSnapshot`. */
  recordHydratedMcp(sessionId: string, ref: HydratedMcpServerRef): void {
    const snap = this.getSnapshot(sessionId);
    const idx = snap.hydratedMcpServers.findIndex((s) => s.serverId === ref.serverId);
    const next = idx === -1 ? [...snap.hydratedMcpServers, ref] : snap.hydratedMcpServers.map((s, i) => (i === idx ? { ...s, ...ref } : s));
    this.updateSnapshot(sessionId, { hydratedMcpServers: next });
  }

  /** Remove evicted MCP server IDs from the session's sticky `SessionSnapshot`. */
  removeEvictedMcp(sessionId: string, evictedIds: readonly string[]): void {
    if (evictedIds.length === 0) return;
    const evicted = new Set(evictedIds);
    const snap = this.getSnapshot(sessionId);
    this.updateSnapshot(sessionId, { hydratedMcpServers: snap.hydratedMcpServers.filter((s) => !evicted.has(s.serverId)) });
  }

  /** Read the current sticky `SessionSnapshot` enriched with persisted Cortex skill state. */
  getSnapshot(sessionId: string): SessionSnapshot {
    const persisted = Effect.runSync(this.store.getLatestSessionSnapshot(sessionId));
    const base = persisted ?? emptySessionSnapshot(sessionId, Date.now());
    const storedSkills = getChatActivatedSkills(this.db, sessionId);
    if (storedSkills.length === 0) return base;
    const seen = new Set(base.activatedSkills.map((s) => s.name));
    const missing: ActivatedSkillRef[] = storedSkills.filter((n) => n.trim().length > 0 && !seen.has(n)).map((name) => ({ name }));
    return missing.length === 0 ? base : { ...base, activatedSkills: [...base.activatedSkills, ...missing] };
  }

  /** Compute deterministic prompt-cache telemetry over the session's assistant turns. */
  getCacheTelemetry(sessionId: string): SessionCacheTelemetry {
    return computeSessionCacheTelemetry(this.getEntries(sessionId));
  }

  /** Return all persisted `SessionEntry` records for `sessionId` (seeding legacy turns if needed). */
  getEntries(sessionId: string): readonly SessionEntry[] {
    return getChatSession(this.db, sessionId) !== null
      ? this.ensureSeededFromTurns(sessionId)
      : Effect.runSync(this.store.getSessionChain(sessionId));
  }

  /** Raw append-only log for `sessionId` with marker entries (`read_marker`, `branch_head`) filtered out. */
  private listLogEntries(sessionId: string): readonly SessionEntry[] {
    return Effect.runSync(this.store.listSessionEntries(sessionId)).filter((e) => e.kind !== "read_marker" && e.kind !== "branch_head");
  }

  /** Fork active DAG lineage up to `fromEntryId` (or latest leaf) onto `targetSessionId`, leaving source unmutated. */
  fork(sourceSessionId: string, targetSessionId: string, fromEntryId?: string): readonly SessionEntry[] {
    this.ensureSeededFromTurns(sourceSessionId);
    if (fromEntryId !== undefined) {
      const target = Effect.runSync(this.store.getSessionEntry(fromEntryId));
      if (target === undefined || target.sessionId !== sourceSessionId) {
        throw new CortexError({ message: `Entry ${fromEntryId} not found in session ${sourceSessionId}` });
      }
    }
    return Effect.runSync(this.store.forkSessionEntries(sourceSessionId, targetSessionId, fromEntryId));
  }

  /** Append a blob-free `compact_boundary` entry summarizing the active span while preserving sticky state. */
  compact(
    sessionId: string,
    opts: { readonly summary: string; readonly pinnedState?: CompactPinnedState; readonly keepLastTurns?: number; readonly tokensBefore?: number; readonly tokensAfter?: number; readonly runId?: string },
  ): CompactBoundarySessionEntry {
    const chain = extractSessionEntryChain(this.ensureSeededFromTurns(sessionId));
    const snapshot = this.getSnapshot(sessionId);
    let latestBoundaryIdx = -1;
    for (let i = chain.length - 1; i >= 0; i--) { if (chain[i]!.kind === "compact_boundary") { latestBoundaryIdx = i; break; } }
    const activeSpan = latestBoundaryIdx >= 0 ? chain.slice(latestBoundaryIdx + 1) : chain;
    const keepLastExchanges = Math.max(0, Math.trunc(opts.keepLastTurns ?? 0));
    let compactedSpan = activeSpan;
    let keptTrailing: readonly SessionEntry[] = [];
    if (keepLastExchanges > 0) {
      const userIndices = activeSpan.reduce<number[]>((acc, e, i) => (e.kind === "turn" && e.role === "user" ? [...acc, i] : acc), []);
      if (userIndices.length > keepLastExchanges) {
        const splitIdx = userIndices[userIndices.length - keepLastExchanges]!;
        compactedSpan = activeSpan.slice(0, splitIdx);
        keptTrailing = activeSpan.slice(splitIdx);
      }
    }
    const headEntry = chain[chain.length - 1];
    const pinnedState = buildAutoPinnedState(compactedSpan, snapshot, opts.pinnedState);
    const boundary = buildCompactBoundaryEntry({
      sessionId,
      parentEntryId: headEntry?.entryId ?? null,
      compactedUpToEntryId: compactedSpan[compactedSpan.length - 1]?.entryId ?? headEntry?.entryId ?? generateSessionEntryId(),
      compactedCount: compactedSpan.length,
      summary: opts.summary,
      ...(pinnedState !== undefined ? { pinnedState } : {}),
      ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
      tokensBefore: opts.tokensBefore ?? estimateEntriesTokens(compactedSpan),
      tokensAfter: opts.tokensAfter ?? Math.ceil(opts.summary.length / 4),
      timestamp: Date.now(),
    });
    Effect.runSync(this.store.appendSessionEntry(boundary));
    let prevId: string = boundary.entryId;
    for (const entry of keptTrailing) {
      const nextId = generateSessionEntryId();
      Effect.runSync(this.store.appendSessionEntry({ ...entry, entryId: nextId, parentEntryId: prevId }));
      prevId = nextId;
    }
    return boundary;
  }

  /** Clear `sessionId` via a logical reset (append-only log: appends a reset marker; rows are not deleted). */
  clear(sessionId: string): number { return Effect.runSync(this.store.deleteSessionEntries(sessionId)); }
  /** Delete `sessionId` via a logical reset (append-only log: appends a reset marker; rows are not deleted). */
  delete(sessionId: string): number { return Effect.runSync(this.store.deleteSessionEntries(sessionId)); }

  /** Construct a framework {@link ChatSession} facade over this session's store slice. */
  createChatSessionFacade(opts: {
    readonly sessionId: string;
    readonly staticSystemPrompt?: string;
    readonly numCtx?: number;
    readonly executor: ConstructorParameters<typeof ChatSession>[0]["executor"];
  }): ChatSession {
    return createDurableChatSession({
      sessionId: opts.sessionId,
      store: this.store,
      ...(opts.staticSystemPrompt !== undefined ? { staticSystemPrompt: opts.staticSystemPrompt } : {}),
      ...(typeof opts.numCtx === "number" && opts.numCtx > 0 ? { policy: { numCtx: opts.numCtx } } : {}),
      executor: opts.executor,
    });
  }
}

// ─── Turn-Executor Recording Helpers (keeps chat-turn-executor.ts lean) ───

export function mergeStickySkills(existing: readonly ActivatedSkillRef[], names: readonly string[], nowMs = Date.now()): readonly ActivatedSkillRef[] | undefined {
  if (names.length === 0) return undefined;
  const seen = new Set(existing.map((s) => s.name));
  const added: ActivatedSkillRef[] = [];
  for (const name of names) {
    const clean = name.trim();
    if (clean.length === 0 || seen.has(clean)) continue;
    seen.add(clean);
    added.push({ name: clean, activatedAt: nowMs });
  }
  return added.length > 0 ? [...existing, ...added] : undefined;
}

/** Record a paused turn's suspended goal (approval / interaction gate) on the sticky snapshot. */
export function recordPausedGateGoal(
  store: CortexDurableChatStore | undefined,
  sessionId: string,
  activeGoal: string,
  paused: { readonly runId?: string | undefined; readonly taskId?: string | undefined; readonly pendingApproval?: { readonly gateId?: string | undefined; readonly toolName?: string | undefined } | undefined; readonly pendingInteraction?: { readonly interactionId?: string | undefined; readonly prompt?: string | undefined } | undefined },
): void {
  if (!store) return;
  const runId = paused.runId ?? paused.taskId;
  const gateId = paused.pendingApproval?.gateId ?? paused.pendingInteraction?.interactionId;
  const pendingSummary = paused.pendingApproval?.toolName ? `Awaiting approval for tool ${paused.pendingApproval.toolName}` : paused.pendingInteraction?.prompt;
  store.updateSnapshot(sessionId, {
    suspendedGoal: {
      goal: activeGoal.trim() || "Continue prior task",
      ...(runId ? { runId } : {}),
      reason: "pending_decision_gate",
      ...(gateId ? { gateId } : {}),
      ...(pendingSummary ? { pendingSummary } : {}),
      suspendedAt: Date.now(),
    },
  });
}

/** Record a completed non-streaming turn into the durable DAG and return `groundedIds`. */
export function recordNonStreamDurableTurn(
  store: CortexDurableChatStore | undefined,
  sessionId: string,
  params: { readonly message: string; readonly activeGoal: string; readonly reply: ChatReply; readonly activatedSkills: readonly string[]; readonly busCache?: { readonly cacheReadTokens?: number; readonly cacheCreationTokens?: number } },
): CortexRecordedTurnResult | undefined {
  if (!store) return undefined;
  const nextSkills = mergeStickySkills(store.getSnapshot(sessionId).activatedSkills, params.activatedSkills);
  const suspendedGoal: SuspendedGoal | undefined = params.reply.loopStop
    ? { goal: params.activeGoal.trim() || "Continue prior task", ...(params.reply.runId ? { runId: params.reply.runId } : {}), reason: "loop_stop", pendingSummary: params.reply.loopStop.reason, suspendedAt: Date.now() }
    : undefined;
  const cacheReadTokens = params.reply.cacheReadTokens ?? params.busCache?.cacheReadTokens;
  const cacheCreationTokens = params.reply.cacheCreationTokens ?? params.busCache?.cacheCreationTokens;
  return store.recordCompletedTurn(sessionId, {
    userContent: params.message, assistantContent: params.reply.message,
    ...(params.reply.runId ? { runId: params.reply.runId } : {}),
    ...(params.reply.reasoningSteps ? { reasoningSteps: params.reply.reasoningSteps } : {}),
    ...(params.reply.scratchpad ? { scratchpad: params.reply.scratchpad } : {}),
    ...(params.reply.failed ? { failed: true, ...(params.reply.error ? { error: params.reply.error } : {}) } : {}),
    ...(params.reply.inputTokens !== undefined ? { inputTokens: params.reply.inputTokens } : {}),
    ...(params.reply.outputTokens !== undefined ? { outputTokens: params.reply.outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(nextSkills ? { snapshotPatch: { activatedSkills: nextSkills } } : {}),
    ...(suspendedGoal !== undefined ? { suspendedGoal } : {}),
  });
}

/** Record a completed streaming turn into the durable DAG and return `groundedIds`. */
export function recordStreamDurableTurn(
  store: CortexDurableChatStore | undefined,
  sessionId: string,
  params: { readonly turnInput: TaskInput; readonly activeGoal: string; readonly replyText: string; readonly trace?: StoredTurnTrace; readonly outcome?: StoredTurnOutcome; readonly runId?: string; readonly terminatedBy?: string; readonly toolCalls: readonly ChatSessionTurnToolCall[]; readonly inputTokens?: number; readonly outputTokens?: number; readonly cacheReadTokens?: number; readonly cacheCreationTokens?: number; readonly activatedSkills: readonly string[] },
): CortexRecordedTurnResult | undefined {
  if (!store) return undefined;
  const nextSkills = mergeStickySkills(store.getSnapshot(sessionId).activatedSkills, params.activatedSkills);
  const suspendedGoal: SuspendedGoal | undefined = isInterruptedOutcome(params.outcome)
    ? { goal: params.activeGoal.trim() || "Continue prior task", ...(params.runId ? { runId: params.runId } : {}), reason: params.outcome?.userInterrupt === "pause" ? "paused" : "stop_requested", suspendedAt: Date.now() }
    : params.terminatedBy === "max_iterations"
      ? { goal: params.activeGoal.trim() || "Continue prior task", ...(params.runId ? { runId: params.runId } : {}), reason: "max_iterations", suspendedAt: Date.now() }
      : undefined;
  return store.recordCompletedTurn(sessionId, {
    userContent: params.turnInput,
    assistantContent: historyContentOf({ content: params.replyText, ...(params.trace !== undefined ? { trace: params.trace } : {}) }),
    ...(params.runId ? { runId: params.runId } : {}),
    toolCalls: params.toolCalls,
    ...(params.outcome?.success === false ? { failed: true, ...(params.outcome.error ? { error: params.outcome.error } : {}) } : {}),
    ...(params.inputTokens !== undefined ? { inputTokens: params.inputTokens } : {}),
    ...(params.outputTokens !== undefined ? { outputTokens: params.outputTokens } : {}),
    ...(params.cacheReadTokens !== undefined ? { cacheReadTokens: params.cacheReadTokens } : {}),
    ...(params.cacheCreationTokens !== undefined ? { cacheCreationTokens: params.cacheCreationTokens } : {}),
    ...(nextSkills ? { snapshotPatch: { activatedSkills: nextSkills } } : {}),
    ...(suspendedGoal !== undefined ? { suspendedGoal } : {}),
  });
}

// ─── Agent Binding & Stream Collector ──────────────────────────────────────

interface BindableAgentLike {
  run: (input: TaskInput, options?: Record<string, unknown>) => Promise<unknown>;
  runStream: (input: TaskInput, options?: Record<string, unknown>) => unknown;
  subscribe?: (handler: (event: AgentEvent) => void) => Promise<() => void>;
}

/** Per-session durable binding attached to each cached Cortex agent. */
export interface CortexDurableSessionBinding {
  readonly sessionId: string;
  readonly durableSession: ChatSession;
  readonly setActiveProjection: (projection: SessionProjection | undefined) => void;
  readonly beginCacheTelemetry: () => void;
  readonly drainCacheTelemetry: () => { readonly cacheReadTokens?: number; readonly cacheCreationTokens?: number };
  readonly detach: () => void;
}

/** Bind a cached Cortex agent 1:1 to its durable store slice so turns run via `sessionMessages` (never `withHistoryBlock`). */
export async function bindAgentToDurableSession(
  durableStore: CortexDurableChatStore,
  sessionId: string,
  agent: BindableAgentLike,
  opts?: { readonly staticSystemPrompt?: string; readonly numCtx?: number },
): Promise<CortexDurableSessionBinding> {
  let activeProjection: SessionProjection | undefined;
  let cacheRead = 0;
  let cacheCreation = 0;
  let sawCacheRead = false;
  let sawCacheCreation = false;
  const origRun = agent.run.bind(agent);
  const origRunStream = agent.runStream.bind(agent);
  const inject = (options?: Record<string, unknown>): Record<string, unknown> | undefined => {
    if (!activeProjection) return options;
    const { history: _droppedHistory, ...rest } = options ?? {};
    return { ...rest, sessionMessages: activeProjection.kernelMessages as readonly KernelMessage[] };
  };
  agent.run = (input: TaskInput, options?: Record<string, unknown>) => origRun(input, inject(options));
  agent.runStream = (input: TaskInput, options?: Record<string, unknown>) => origRunStream(input, inject(options));
  const unsub = typeof agent.subscribe === "function"
    ? await agent.subscribe((event) => {
        if (event._tag !== "LLMRequestCompleted") return;
        if (typeof event.cacheReadTokensIn === "number") { cacheRead += event.cacheReadTokensIn; sawCacheRead = true; }
        if (typeof event.cacheCreationTokensIn === "number") { cacheCreation += event.cacheCreationTokensIn; sawCacheCreation = true; }
      })
    : undefined;
  const durableSession = durableStore.createChatSessionFacade({
    sessionId,
    ...(opts?.staticSystemPrompt !== undefined ? { staticSystemPrompt: opts.staticSystemPrompt } : {}),
    ...(opts?.numCtx !== undefined ? { numCtx: opts.numCtx } : {}),
    executor: async (ctx) => {
      const prev = activeProjection;
      activeProjection = ctx.projection;
      try {
        const res = (await origRun(ctx.input, {
          sessionMessages: ctx.sessionMessages, sessionId: ctx.sessionId,
          ...(ctx.options?.posture !== undefined ? { posture: ctx.options.posture } : {}),
          ...(ctx.options?.origin !== undefined ? { origin: ctx.options.origin } : {}),
          ...(ctx.options?.toolPosture !== undefined ? { toolPosture: ctx.options.toolPosture } : {}),
          ...(ctx.options?.signal !== undefined ? { signal: ctx.options.signal } : {}),
        })) as { readonly output: string; readonly success?: boolean; readonly runId?: string; readonly taskId?: string; readonly error?: string };
        return {
          output: res.output,
          ...(res.success !== undefined ? { success: res.success } : {}),
          ...(res.runId !== undefined ? { runId: res.runId } : {}),
          ...(res.taskId !== undefined ? { taskId: res.taskId } : {}),
          ...(res.error !== undefined ? { error: res.error } : {}),
        };
      } finally { activeProjection = prev; }
    },
  });
  return {
    sessionId, durableSession,
    setActiveProjection: (projection) => { activeProjection = projection; },
    beginCacheTelemetry: () => { cacheRead = 0; cacheCreation = 0; sawCacheRead = false; sawCacheCreation = false; },
    drainCacheTelemetry: () => ({ ...(sawCacheRead ? { cacheReadTokens: cacheRead } : {}), ...(sawCacheCreation ? { cacheCreationTokens: cacheCreation } : {}) }),
    detach: () => { activeProjection = undefined; unsub?.(); },
  };
}

/** Collect structured `ChatSessionTurnToolCall[]` and prompt-cache token counts from a streamed turn. */
export class StreamDurableTurnCollector {
  private readonly pending = new Map<string, { readonly toolName: string; readonly args: Record<string, unknown>; readonly thought?: string }>();
  private readonly completed: ChatSessionTurnToolCall[] = [];
  private lastThought: string | undefined;
  private cacheReadTokens = 0;
  private cacheCreationTokens = 0;
  private sawCacheRead = false;
  private sawCacheCreation = false;

  observe(event: ChatStreamEvent): void {
    if (event._tag === "ThoughtEmitted") { if (event.content.trim()) this.lastThought = event.content; return; }
    if (event._tag === "TokenUsage") {
      if (typeof event.cacheReadTokensIn === "number") { this.cacheReadTokens += event.cacheReadTokensIn; this.sawCacheRead = true; }
      if (typeof event.cacheCreationTokensIn === "number") { this.cacheCreationTokens += event.cacheCreationTokensIn; this.sawCacheCreation = true; }
      return;
    }
    if (event._tag === "ToolCallStarted") {
      this.pending.set(event.callId, { toolName: event.toolName, args: parseArgsObject(event.args), ...(this.lastThought !== undefined ? { thought: this.lastThought } : {}) });
      this.lastThought = undefined;
      return;
    }
    if (event._tag === "ToolCallCompleted") {
      const started = this.pending.get(event.callId);
      this.pending.delete(event.callId);
      this.completed.push({
        toolCallId: event.callId,
        toolName: event.toolName,
        arguments: event.args !== undefined ? parseArgsObject(event.args) : (started?.args ?? {}),
        ...(started?.thought !== undefined ? { thought: started.thought } : {}),
        result: event.success ? (event.result ?? "") : (event.error ?? event.result ?? "Tool execution failed"),
        ...(!event.success ? { isError: true } : {}),
      });
    }
  }

  toolCalls(): readonly ChatSessionTurnToolCall[] { return this.completed; }
  cacheTokens(): { readonly cacheReadTokens?: number; readonly cacheCreationTokens?: number } {
    return { ...(this.sawCacheRead ? { cacheReadTokens: this.cacheReadTokens } : {}), ...(this.sawCacheCreation ? { cacheCreationTokens: this.cacheCreationTokens } : {}) };
  }
}

export type {
  ActivatedSkillRef, ActiveChildRef, ActiveGrantRef, CompactBoundarySessionEntry, CompactPinnedState,
  HydratedMcpServerRef, SessionCacheTelemetry, SessionEntry, SessionSnapshot, SessionSnapshotPatch, SuspendedGoal,
};
