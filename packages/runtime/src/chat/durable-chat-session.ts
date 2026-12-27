/**
 * durable-chat-session.ts — Framework-level durable multi-turn ChatSession
 * persisted onto the existing {@link RunStore} / RunLedger with zero second
 * database (Wave 2: Item 349 + GH #611).
 *
 * Enforces single-state-owner mutual exclusion (rejecting flattened history
 * blobs or legacy `history` arrays with {@link SessionStateConflictError}),
 * cache-aware projection via `projectSession`, sticky {@link SessionSnapshot}
 * persistence across restarts, fork/resume/compact, cache telemetry, and
 * GH #611 tool-grounded `groundedIds`.
 *
 * @module
 */
import { Data, Effect } from "effect";
import {
  computeSessionCacheTelemetry,
  contentText,
  emptySessionSnapshot,
  extractSessionEntryChain,
  generateSessionEntryId,
  normalizeContent,
  type ActivatedSkillRef,
  type ActiveChildRef,
  type ActiveGrantRef,
  type CompactBoundarySessionEntry,
  type CompactPinnedState,
  type HydratedMcpServerRef,
  type MessageContent,
  type RunOrigin,
  type RunPosture,
  type SessionCacheTelemetry,
  type SessionEntry,
  type SessionSnapshot,
  type SuspendedGoal,
  type ToolCallSessionEntry,
  type ToolResultSessionEntry,
  type TurnSessionEntry,
} from "@reactive-agents/core";
import {
  CURRENT_MESSAGE_MARKER,
  HISTORY_BLOCK_MARKER,
  buildCompactBoundaryEntry,
  buildEvidenceCorpusFromSteps,
  extractIdentifiers,
  projectSession,
  type KernelMessage,
  type ReasoningStep,
  type SessionProjection,
  type SessionProjectionPolicy,
  type SessionVolatileTurnContext,
} from "@reactive-agents/reasoning";
import type { AgentResult } from "../builder/agent-result.js";
import type { ChatMessage } from "../chat.js";
import { taskInputText, type TaskInput } from "../agent/task-input.js";
import type { SessionEntryStore } from "../services/session-entry-store.js";
import { nextSessionId } from "./session-id.js";
import type { ToolPosture } from "./todo-seed.js";
import { TurnGate } from "./turn-gate.js";

// ─── Error & Public Types ──────────────────────────────────────────────────

/**
 * Raised when a caller violates the single-state-owner invariant on a durable
 * {@link ChatSession} (e.g. passing a flattened `--- Conversation history ---`
 * blob or legacy `history` array alongside structured session state).
 */
export class SessionStateConflictError extends Data.TaggedError(
  "SessionStateConflictError",
)<{
  readonly sessionId: string;
  readonly reason: string;
  readonly message: string;
}> {}

/** Explicit tool call + observation pair reported by a {@link ChatSessionTurnExecutor}. */
export interface ChatSessionTurnToolCall {
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly thought?: string;
  readonly result: MessageContent;
  readonly isError?: boolean;
  readonly storedKey?: string;
  readonly spilloverPath?: string;
  readonly rawChars?: number;
}

/** Partial sticky-state update applied to a session's {@link SessionSnapshot}. */
export interface SessionSnapshotPatch {
  readonly activatedSkills?: readonly ActivatedSkillRef[];
  readonly hydratedMcpServers?: readonly HydratedMcpServerRef[];
  readonly activeGrants?: readonly ActiveGrantRef[];
  readonly activeChildren?: readonly ActiveChildRef[];
  /** Set a new suspended goal, or `null` to explicitly clear any existing one. */
  readonly suspendedGoal?: SuspendedGoal | null;
}

/** Per-turn options for {@link ChatSession.send}. */
export interface ChatSessionSendOptions {
  readonly maxIterations?: number;
  readonly workspace?: string;
  readonly posture?: RunPosture;
  readonly origin?: RunOrigin;
  readonly toolPosture?: ToolPosture;
  readonly volatileContext?: SessionVolatileTurnContext;
  readonly resumeSuspendedGoal?: boolean;
  readonly signal?: AbortSignal;
  readonly snapshotPatch?: SessionSnapshotPatch;
}

/** Context delivered to a {@link ChatSessionTurnExecutor} for one turn. */
export interface ChatSessionExecutorContext {
  readonly sessionId: string;
  readonly input: TaskInput;
  readonly projection: SessionProjection;
  readonly snapshot: SessionSnapshot;
  readonly stableMessageCount: number;
  readonly sessionMessages: readonly KernelMessage[];
  readonly options?: ChatSessionSendOptions;
}

/** Result returned by a {@link ChatSessionTurnExecutor}. */
export interface ChatSessionExecutionResult {
  readonly output: string;
  readonly success?: boolean;
  readonly runId?: string;
  readonly taskId?: string;
  readonly status?: AgentResult["status"] | "paused";
  readonly error?: string;
  readonly toolsUsed?: readonly string[];
  readonly toolCalls?: readonly ChatSessionTurnToolCall[];
  readonly reasoningSteps?: readonly {
    readonly id?: string;
    readonly type: string;
    readonly content: string;
    readonly metadata?: Record<string, unknown>;
  }[];
  readonly scratchpad?: Readonly<Record<string, string>>;
  readonly tokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly cost?: number;
  readonly pendingApproval?: AgentResult["pendingApproval"];
  readonly pendingInteraction?: AgentResult["pendingInteraction"];
  readonly loopStop?: AgentResult["loopStop"];
  readonly terminatedBy?: string;
  readonly snapshotPatch?: SessionSnapshotPatch;
}

/** Turn execution port injected by `ReactiveAgent.chatSession()` or test harnesses. */
export type ChatSessionTurnExecutor = (
  ctx: ChatSessionExecutorContext,
) => Promise<ChatSessionExecutionResult>;

/** Configuration options for {@link ChatSession} and {@link createDurableChatSession}. */
export interface ChatSessionOptions {
  readonly sessionId?: string;
  readonly store: SessionEntryStore;
  readonly staticSystemPrompt?: string;
  readonly tools?: readonly unknown[];
  readonly policy?: SessionProjectionPolicy;
  readonly executor: ChatSessionTurnExecutor;
  readonly initialSnapshot?: Partial<Omit<SessionSnapshot, "sessionId" | "updatedAt">>;
  readonly now?: () => number;
}

/** Structured result returned by {@link ChatSession.send}. */
export interface ChatSessionTurnResult {
  readonly sessionId: string;
  readonly entryId: string;
  readonly runId?: string;
  readonly reply: string;
  readonly message: string;
  readonly projection: SessionProjection;
  readonly snapshot: SessionSnapshot;
  readonly telemetry: SessionCacheTelemetry;
  readonly toolsUsed: readonly string[];
  readonly groundedIds: readonly string[];
  readonly tokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly cost?: number;
  readonly status?: AgentResult["status"] | "paused";
  readonly pendingApproval?: AgentResult["pendingApproval"];
  readonly pendingInteraction?: AgentResult["pendingInteraction"];
  readonly failed?: boolean;
  readonly error?: string;
}

/** Options for {@link ChatSession.resume}. */
export interface ChatSessionResumeOptions extends ChatSessionSendOptions {
  readonly message?: TaskInput;
  readonly hydrateOnly?: boolean;
}

/** Result returned by {@link ChatSession.resume}. */
export interface ChatSessionResumeResult {
  readonly resumed: boolean;
  readonly sessionId: string;
  readonly entries: readonly SessionEntry[];
  readonly snapshot: SessionSnapshot;
  readonly telemetry: SessionCacheTelemetry;
  readonly turn?: ChatSessionTurnResult;
}

/** Options for {@link ChatSession.compact}. */
export interface ChatSessionCompactOptions {
  readonly summary?: string;
  readonly summarizer?: (
    entries: readonly SessionEntry[],
    snapshot: SessionSnapshot,
  ) => string | Promise<string>;
  readonly pinnedState?: CompactPinnedState;
  readonly runId?: string;
}

// ─── Pure Helpers ──────────────────────────────────────────────────────────

const CONTINUE_MESSAGE_RE = /^\s*(?:continue|resume|keep going|carry on|go on)\s*[.!?]?\s*$/i;

/** True when `text` is a short continuation prompt ("continue", "resume", "keep going", etc.). */
export function isContinueMessage(text: string): boolean {
  return CONTINUE_MESSAGE_RE.test(text);
}

function dedupe(lists: readonly (readonly string[] | undefined)[], caseInsensitive: boolean): string[] {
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
  const details: string[] = [`reason=${sg.reason}`];
  if (sg.runId !== undefined) details.push(`runId=${sg.runId}`);
  if (sg.gateId !== undefined) details.push(`gateId=${sg.gateId}`);
  if (sg.pendingSummary?.trim()) details.push(`pending=${sg.pendingSummary.trim()}`);
  return `Resume suspended goal: ${sg.goal} (${details.join(", ")})`;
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

function parseArgsObject(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw };
    }
  }
  return {};
}

function extractToolPairs(execResult: ChatSessionExecutionResult): readonly ExtractedToolPair[] {
  if (execResult.toolCalls && execResult.toolCalls.length > 0) {
    return execResult.toolCalls.map((tc, idx) => ({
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

  const steps = execResult.reasoningSteps;
  if (!steps || steps.length === 0) return [];

  const pending: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly thought?: string;
  }[] = [];
  const pairs: ExtractedToolPair[] = [];
  let lastThought: string | undefined;
  let seq = 0;

  for (const step of steps) {
    if (step.type === "thought") {
      if (step.content.trim().length > 0) lastThought = step.content;
      continue;
    }
    const meta = step.metadata ?? {};
    if (step.type === "action") {
      seq += 1;
      const tcMeta = meta.toolCall as { readonly id?: string; readonly name?: string; readonly arguments?: unknown } | undefined;
      const toolName = tcMeta?.name ?? (typeof meta.toolUsed === "string" ? meta.toolUsed : typeof meta.toolName === "string" ? meta.toolName : typeof meta.tool === "string" ? meta.tool : "tool");
      if (toolName === "system" || toolName === "final-answer") continue;
      const toolCallId = tcMeta?.id ?? (typeof meta.toolCallId === "string" ? meta.toolCallId : typeof meta.callId === "string" ? meta.callId : `tc_${seq}`);
      pending.push({
        toolCallId,
        toolName,
        arguments: parseArgsObject(tcMeta?.arguments ?? meta.arguments ?? meta.input),
        ...(lastThought !== undefined ? { thought: lastThought } : {}),
      });
      lastThought = undefined;
      continue;
    }
    if (step.type === "observation") {
      const obsResult = meta.observationResult as { readonly toolName?: string; readonly success?: boolean } | undefined;
      const obsTool = obsResult?.toolName ?? (typeof meta.toolName === "string" ? meta.toolName : typeof meta.tool === "string" ? meta.tool : undefined);
      if (obsTool === "system" || obsTool === "final-answer") continue;
      const obsCallId = typeof meta.toolCallId === "string" ? meta.toolCallId : typeof meta.callId === "string" ? meta.callId : undefined;
      const idx = obsCallId !== undefined
        ? pending.findIndex((a) => a.toolCallId === obsCallId)
        : obsTool !== undefined
          ? pending.findIndex((a) => a.toolName === obsTool)
          : pending.length > 0 ? 0 : -1;
      const matched = idx >= 0 ? pending.splice(idx, 1)[0] : undefined;
      const storedKey = typeof meta.storedKey === "string" ? meta.storedKey : undefined;
      const fullContent = storedKey && execResult.scratchpad?.[storedKey] !== undefined ? execResult.scratchpad[storedKey]! : step.content;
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

function deriveSuspendedGoal(
  res: ChatSessionExecutionResult,
  activeGoal: string,
  nowMs: number,
): { readonly action: "set"; readonly goal: SuspendedGoal } | { readonly action: "clear" } | { readonly action: "keep" } {
  const goal = activeGoal.trim() || "Continue prior task";
  const base = { goal, ...(res.runId !== undefined ? { runId: res.runId } : {}), suspendedAt: nowMs };
  if (res.status === "awaiting-approval") {
    return {
      action: "set",
      goal: {
        ...base,
        reason: "pending_decision_gate",
        ...(res.pendingApproval?.gateId !== undefined ? { gateId: res.pendingApproval.gateId } : {}),
        ...(res.pendingApproval?.toolName !== undefined ? { pendingSummary: `Awaiting approval for tool ${res.pendingApproval.toolName}` } : {}),
      },
    };
  }
  if (res.status === "awaiting-interaction") {
    return {
      action: "set",
      goal: {
        ...base,
        reason: "pending_decision_gate",
        ...(res.pendingInteraction?.interactionId !== undefined ? { gateId: res.pendingInteraction.interactionId } : {}),
        ...(res.pendingInteraction?.prompt !== undefined ? { pendingSummary: res.pendingInteraction.prompt } : {}),
      },
    };
  }
  if (res.status === "paused") return { action: "set", goal: { ...base, reason: "paused" } };
  if (res.loopStop !== undefined) return { action: "set", goal: { ...base, reason: "loop_stop", pendingSummary: res.loopStop.reason } };
  if (res.terminatedBy === "max_iterations") return { action: "set", goal: { ...base, reason: "max_iterations" } };
  if (res.terminatedBy === "stop_requested") return { action: "set", goal: { ...base, reason: "stop_requested" } };
  return res.success !== false ? { action: "clear" } : { action: "keep" };
}

function snapshotsEqual(a: SessionSnapshot, b: SessionSnapshot): boolean {
  const { updatedAt: _a, ...ra } = a;
  const { updatedAt: _b, ...rb } = b;
  return JSON.stringify(ra) === JSON.stringify(rb);
}

function buildAutoPinnedState(
  entries: readonly SessionEntry[],
  snapshot: SessionSnapshot,
  extra?: CompactPinnedState,
): CompactPinnedState | undefined {
  const firstUser = entries.find((e): e is TurnSessionEntry => e.kind === "turn" && e.role === "user");
  const goal = extra?.goal ?? snapshot.suspendedGoal?.goal ?? (firstUser ? contentText(firstUser.content).slice(0, 240) : undefined);
  const pathKeys = ["path", "filePath", "file_path", "targetPath", "filename"] as const;
  const rawPaths: string[] = [];
  const idLists: (readonly string[] | undefined)[] = [];
  const errors: string[] = [];

  for (const entry of entries) {
    if (entry.kind === "tool_call") {
      for (const k of pathKeys) {
        const v = entry.arguments[k];
        if (typeof v === "string" && v.trim().length > 0) rawPaths.push(v.trim());
      }
    } else if (entry.kind === "tool_result") {
      idLists.push(entry.groundedIds);
      if (entry.isError) {
        const preview = contentText(entry.content).trim().slice(0, 160);
        if (preview) errors.push(`${entry.toolName}: ${preview}`);
      }
    } else if (entry.kind === "turn" && entry.role === "assistant") {
      idLists.push(entry.groundedIds);
      if (entry.failed && entry.error) errors.push(entry.error);
    }
  }

  const touchedPaths = dedupe([rawPaths, extra?.touchedPaths], false);
  const pinnedIds = dedupe([...idLists, extra?.pinnedIds], true);
  const unresolvedApprovals = dedupe([
    snapshot.suspendedGoal?.reason === "pending_decision_gate" && snapshot.suspendedGoal.gateId
      ? [snapshot.suspendedGoal.gateId]
      : undefined,
    extra?.unresolvedApprovals,
  ], false);
  const unresolvedErrors = dedupe([errors, extra?.unresolvedErrors], false);

  const out: {
    goal?: string;
    touchedPaths?: readonly string[];
    pinnedIds?: readonly string[];
    unresolvedApprovals?: readonly string[];
    unresolvedErrors?: readonly string[];
  } = {};
  if (goal?.trim()) out.goal = goal;
  if (touchedPaths.length > 0) out.touchedPaths = touchedPaths;
  if (pinnedIds.length > 0) out.pinnedIds = pinnedIds;
  if (unresolvedApprovals.length > 0) out.unresolvedApprovals = unresolvedApprovals;
  if (unresolvedErrors.length > 0) out.unresolvedErrors = unresolvedErrors;
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildDeterministicSummary(entries: readonly SessionEntry[], snapshot: SessionSnapshot): string {
  const turns = entries.filter((e): e is TurnSessionEntry => e.kind === "turn");
  const userCount = turns.filter((t) => t.role === "user").length;
  const assistantTurns = turns.filter((t) => t.role === "assistant");
  const tools = dedupe([entries.filter((e): e is ToolCallSessionEntry => e.kind === "tool_call").map((tc) => tc.toolName)], false);
  const lines = [`Summarized ${userCount} user turn(s) and ${assistantTurns.length} assistant turn(s).`];
  if (tools.length > 0) lines.push(`Tools used: ${tools.join(", ")}.`);
  const last = assistantTurns[assistantTurns.length - 1];
  if (last) {
    const snippet = contentText(last.content).trim().replace(/\s+/g, " ").slice(0, 200);
    if (snippet) lines.push(`Latest outcome: ${snippet}`);
  }
  if (snapshot.suspendedGoal) {
    lines.push(`Suspended goal: ${snapshot.suspendedGoal.goal} (${snapshot.suspendedGoal.reason}).`);
  }
  return lines.join(" ");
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

// ─── ChatSession ───────────────────────────────────────────────────────────

/**
 * Durable multi-turn conversational session persisted onto the existing
 * {@link RunStore} (`session_entries` + `session_snapshots` in `runs.db`, zero
 * second database).
 */
export class ChatSession {
  readonly #sessionId: string;
  readonly #store: SessionEntryStore;
  readonly #staticSystemPrompt: string;
  readonly #tools: readonly unknown[];
  readonly #policy: SessionProjectionPolicy | undefined;
  readonly #executor: ChatSessionTurnExecutor;
  readonly #initialSnapshot: Partial<Omit<SessionSnapshot, "sessionId" | "updatedAt">> | undefined;
  readonly #now: () => number;
  readonly #gate = new TurnGate();

  constructor(options: ChatSessionOptions) {
    this.#sessionId = options.sessionId ?? nextSessionId("session", []);
    this.#store = options.store;
    this.#staticSystemPrompt = options.staticSystemPrompt ?? "";
    this.#tools = options.tools ?? [];
    this.#policy = options.policy;
    this.#executor = options.executor;
    this.#initialSnapshot = options.initialSnapshot;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Stable session identifier owning this DAG in {@link RunStore}. */
  get id(): string { return this.#sessionId; }
  /** Stable session identifier alias matching `SessionSnapshot.sessionId`. */
  get sessionId(): string { return this.#sessionId; }

  async #loadOrInitSnapshot(): Promise<{ readonly snapshot: SessionSnapshot; readonly persisted: boolean }> {
    const existing = await Effect.runPromise(this.#store.getLatestSessionSnapshot(this.#sessionId));
    if (existing !== undefined) return { snapshot: existing, persisted: true };
    const init = this.#initialSnapshot;
    const base = emptySessionSnapshot(this.#sessionId, this.#now());
    const seeded: SessionSnapshot = init
      ? {
          sessionId: this.#sessionId,
          activatedSkills: init.activatedSkills ? [...init.activatedSkills] : [],
          hydratedMcpServers: init.hydratedMcpServers ? [...init.hydratedMcpServers] : [],
          activeGrants: init.activeGrants ? [...init.activeGrants] : [],
          activeChildren: init.activeChildren ? [...init.activeChildren] : [],
          ...(init.suspendedGoal !== undefined ? { suspendedGoal: init.suspendedGoal } : {}),
          updatedAt: this.#now(),
        }
      : base;
    return { snapshot: seeded, persisted: false };
  }

  /** Send a conversational turn through the durable session. */
  send(input: TaskInput, options?: ChatSessionSendOptions): Promise<ChatSessionTurnResult> {
    return this.#gate.run(() => this.#send(input, options));
  }

  async #send(input: TaskInput, options?: ChatSessionSendOptions): Promise<ChatSessionTurnResult> {
    const text = taskInputText(input);
    if (text.includes(HISTORY_BLOCK_MARKER) || text.includes(CURRENT_MESSAGE_MARKER)) {
      throw new SessionStateConflictError({
        sessionId: this.#sessionId,
        reason: "flattened-history-blob",
        message: "ChatSession.send() rejected input containing flattened history markers (`--- Conversation history ---` / `--- Current message ---`). ChatSession owns conversation state via structured SessionEntry records.",
      });
    }
    if (options !== undefined && Reflect.get(options as object, "history") !== undefined) {
      throw new SessionStateConflictError({
        sessionId: this.#sessionId,
        reason: "legacy-history-option",
        message: "ChatSession.send() rejected legacy `history` option. ChatSession is the sole owner of conversation history.",
      });
    }

    const persistedEntries = await Effect.runPromise(this.#store.listSessionEntries(this.#sessionId));
    const { snapshot: currentSnapshot, persisted: snapshotExisted } = await this.#loadOrInitSnapshot();

    const shouldResumeSuspended =
      currentSnapshot.suspendedGoal !== undefined &&
      (isContinueMessage(text) || options?.resumeSuspendedGoal === true);

    let volatileContext: SessionVolatileTurnContext | undefined = options?.volatileContext;
    if (shouldResumeSuspended && currentSnapshot.suspendedGoal !== undefined) {
      const reminder = formatPausedGoalReminder(currentSnapshot.suspendedGoal);
      volatileContext = {
        ...volatileContext,
        pausedGoalReminder: volatileContext?.pausedGoalReminder
          ? `${volatileContext.pausedGoalReminder}\n${reminder}`
          : reminder,
      };
    }

    const inputContent = normalizeContent(input);
    const projection = projectSession({
      entries: persistedEntries,
      staticSystemPrompt: this.#staticSystemPrompt,
      tools: this.#tools,
      currentTurn: { content: inputContent, ...(volatileContext !== undefined ? { volatileContext } : {}) },
      ...(this.#policy !== undefined ? { policy: this.#policy } : {}),
    });

    const execResult = await this.#executor({
      sessionId: this.#sessionId,
      input,
      projection,
      snapshot: currentSnapshot,
      stableMessageCount: projection.stableMessageCount,
      sessionMessages: projection.kernelMessages,
      options,
    });

    const activeChain = extractSessionEntryChain(persistedEntries);
    let headEntryId: string | null = activeChain.length > 0 ? activeChain[activeChain.length - 1]!.entryId : null;
    const append = async (entry: SessionEntry): Promise<void> => {
      await Effect.runPromise(this.#store.appendSessionEntry(entry));
      headEntryId = entry.entryId;
    };

    const tsBase = this.#now();
    await append({
      entryId: generateSessionEntryId(),
      parentEntryId: headEntryId,
      sessionId: this.#sessionId,
      ...(execResult.runId !== undefined ? { runId: execResult.runId } : {}),
      timestamp: tsBase,
      kind: "turn",
      role: "user",
      content: inputContent,
    });

    const toolPairs = extractToolPairs(execResult);
    const perToolGroundedIds: (readonly string[])[] = [];
    const observedToolNames: string[] = [];

    for (let i = 0; i < toolPairs.length; i++) {
      const pair = toolPairs[i]!;
      observedToolNames.push(pair.toolName);
      await append({
        entryId: generateSessionEntryId(),
        parentEntryId: headEntryId,
        sessionId: this.#sessionId,
        ...(execResult.runId !== undefined ? { runId: execResult.runId } : {}),
        timestamp: tsBase + i * 2 + 1,
        kind: "tool_call",
        toolCallId: pair.toolCallId,
        toolName: pair.toolName,
        arguments: pair.arguments,
        ...(pair.thought !== undefined ? { thought: pair.thought } : {}),
      });
      const obsGrounded = extractIdentifiers(contentText(pair.result));
      perToolGroundedIds.push(obsGrounded);
      const resultEntry: ToolResultSessionEntry = {
        entryId: generateSessionEntryId(),
        parentEntryId: headEntryId,
        sessionId: this.#sessionId,
        ...(execResult.runId !== undefined ? { runId: execResult.runId } : {}),
        timestamp: tsBase + i * 2 + 2,
        kind: "tool_result",
        toolCallId: pair.toolCallId,
        toolName: pair.toolName,
        content: pair.result,
        ...(pair.isError !== undefined ? { isError: pair.isError } : {}),
        ...(pair.storedKey !== undefined ? { storedKey: pair.storedKey } : {}),
        ...(pair.spilloverPath !== undefined ? { spilloverPath: pair.spilloverPath } : {}),
        ...(pair.rawChars !== undefined ? { rawChars: pair.rawChars } : {}),
        groundedIds: obsGrounded,
      };
      await append(resultEntry);
    }

    const stepCorpusIds = execResult.reasoningSteps?.length
      ? extractIdentifiers(
          buildEvidenceCorpusFromSteps(
            execResult.reasoningSteps as readonly ReasoningStep[],
            execResult.scratchpad ? new Map(Object.entries(execResult.scratchpad)) : undefined,
          ),
        )
      : [];
    const groundedIds = dedupe([...perToolGroundedIds, stepCorpusIds], true);
    const failed = execResult.success === false && execResult.status === undefined ? true : undefined;

    const assistantEntry: TurnSessionEntry = {
      entryId: generateSessionEntryId(),
      parentEntryId: headEntryId,
      sessionId: this.#sessionId,
      ...(execResult.runId !== undefined ? { runId: execResult.runId } : {}),
      timestamp: tsBase + toolPairs.length * 2 + 3,
      kind: "turn",
      role: "assistant",
      content: execResult.output,
      groundedIds,
      ...(failed !== undefined ? { failed } : {}),
      ...(failed !== undefined && execResult.error !== undefined ? { error: execResult.error } : {}),
      ...(typeof execResult.inputTokens === "number" ? { inputTokens: Math.trunc(execResult.inputTokens) } : {}),
      ...(typeof execResult.outputTokens === "number" ? { outputTokens: Math.trunc(execResult.outputTokens) } : {}),
      ...(typeof execResult.cacheReadTokens === "number" ? { cacheReadTokens: Math.trunc(execResult.cacheReadTokens) } : {}),
      ...(typeof execResult.cacheCreationTokens === "number" ? { cacheCreationTokens: Math.trunc(execResult.cacheCreationTokens) } : {}),
    };
    await append(assistantEntry);

    const nowAfter = this.#now();
    let nextSnapshot = applySnapshotPatch(currentSnapshot, options?.snapshotPatch, nowAfter);
    nextSnapshot = applySnapshotPatch(nextSnapshot, execResult.snapshotPatch, nowAfter);
    const explicitSuspended = options?.snapshotPatch?.suspendedGoal !== undefined || execResult.snapshotPatch?.suspendedGoal !== undefined;
    if (!explicitSuspended) {
      const activeGoal = shouldResumeSuspended && currentSnapshot.suspendedGoal ? currentSnapshot.suspendedGoal.goal : text;
      const derived = deriveSuspendedGoal(execResult, activeGoal, nowAfter);
      if (derived.action === "set") {
        nextSnapshot = { ...nextSnapshot, suspendedGoal: derived.goal, updatedAt: nowAfter };
      } else if (derived.action === "clear" && nextSnapshot.suspendedGoal !== undefined) {
        const { suspendedGoal: _cleared, ...rest } = nextSnapshot;
        nextSnapshot = { ...rest, updatedAt: nowAfter };
      }
    }

    const snapshotChanged = !snapshotsEqual(currentSnapshot, nextSnapshot);
    if (snapshotChanged || !snapshotExisted) {
      await Effect.runPromise(this.#store.saveSessionSnapshot(nextSnapshot));
    }
    if (snapshotChanged) {
      await append({
        entryId: generateSessionEntryId(),
        parentEntryId: headEntryId,
        sessionId: this.#sessionId,
        ...(execResult.runId !== undefined ? { runId: execResult.runId } : {}),
        timestamp: nowAfter,
        kind: "session_snapshot",
        snapshot: nextSnapshot,
      });
    }

    const allEntries = await Effect.runPromise(this.#store.listSessionEntries(this.#sessionId));
    return {
      sessionId: this.#sessionId,
      entryId: assistantEntry.entryId,
      ...(execResult.runId !== undefined ? { runId: execResult.runId } : {}),
      reply: execResult.output,
      message: execResult.output,
      projection,
      snapshot: nextSnapshot,
      telemetry: computeSessionCacheTelemetry(allEntries),
      toolsUsed: dedupe([execResult.toolsUsed, observedToolNames], false),
      groundedIds,
      ...(execResult.tokens !== undefined ? { tokens: execResult.tokens } : {}),
      ...(execResult.inputTokens !== undefined ? { inputTokens: execResult.inputTokens } : {}),
      ...(execResult.outputTokens !== undefined ? { outputTokens: execResult.outputTokens } : {}),
      ...(execResult.cacheReadTokens !== undefined ? { cacheReadTokens: execResult.cacheReadTokens } : {}),
      ...(execResult.cacheCreationTokens !== undefined ? { cacheCreationTokens: execResult.cacheCreationTokens } : {}),
      ...(execResult.cost !== undefined ? { cost: execResult.cost } : {}),
      ...(execResult.status !== undefined ? { status: execResult.status } : {}),
      ...(execResult.pendingApproval !== undefined ? { pendingApproval: execResult.pendingApproval } : {}),
      ...(execResult.pendingInteraction !== undefined ? { pendingInteraction: execResult.pendingInteraction } : {}),
      ...(failed !== undefined ? { failed } : {}),
      ...(failed !== undefined && execResult.error !== undefined ? { error: execResult.error } : {}),
    };
  }

  /** Rehydrate persisted DAG entries + sticky {@link SessionSnapshot}, optionally resuming a suspended goal. */
  async resume(options?: ChatSessionResumeOptions): Promise<ChatSessionResumeResult> {
    const entries = await this.entries();
    const snapshot = await this.snapshot();
    if (options?.message !== undefined) {
      const { message, hydrateOnly: _h, ...sendOpts } = options;
      const turn = await this.send(message, { ...sendOpts, resumeSuspendedGoal: true });
      return { resumed: true, sessionId: this.#sessionId, entries: await this.entries(), snapshot: turn.snapshot, telemetry: turn.telemetry, turn };
    }
    if (snapshot.suspendedGoal !== undefined && options?.hydrateOnly !== true) {
      const { message: _m, hydrateOnly: _h, ...sendOpts } = options ?? {};
      const turn = await this.send("continue", { ...sendOpts, resumeSuspendedGoal: true });
      return { resumed: true, sessionId: this.#sessionId, entries: await this.entries(), snapshot: turn.snapshot, telemetry: turn.telemetry, turn };
    }
    return { resumed: false, sessionId: this.#sessionId, entries, snapshot, telemetry: computeSessionCacheTelemetry(entries) };
  }

  /** Fork this session at `fromEntryId` (or latest leaf) into a new independent {@link ChatSession} on the same {@link RunStore}. */
  async fork(fromEntryId?: string, options?: { readonly newSessionId?: string }): Promise<ChatSession> {
    const newSessionId = options?.newSessionId ?? nextSessionId("session", []);
    await Effect.runPromise(this.#store.forkSessionEntries(this.#sessionId, newSessionId, fromEntryId));
    return new ChatSession({
      sessionId: newSessionId,
      store: this.#store,
      staticSystemPrompt: this.#staticSystemPrompt,
      tools: this.#tools,
      policy: this.#policy,
      executor: this.#executor,
      now: this.#now,
    });
  }

  /** Append a lossless, blob-free `compact_boundary` entry summarizing the active post-boundary span. */
  compact(options?: ChatSessionCompactOptions): Promise<CompactBoundarySessionEntry> {
    return this.#gate.run(async () => {
      const persistedEntries = await Effect.runPromise(this.#store.listSessionEntries(this.#sessionId));
      const chain = extractSessionEntryChain(persistedEntries);
      const snapshot = await this.snapshot();
      let latestBoundaryIdx = -1;
      for (let i = chain.length - 1; i >= 0; i--) {
        if (chain[i]!.kind === "compact_boundary") {
          latestBoundaryIdx = i;
          break;
        }
      }
      const activeSpan = latestBoundaryIdx >= 0 ? chain.slice(latestBoundaryIdx + 1) : chain;
      const headEntry = chain[chain.length - 1];
      const parentEntryId = headEntry?.entryId ?? null;
      const compactedUpToEntryId = headEntry?.entryId ?? generateSessionEntryId();
      const pinnedState = buildAutoPinnedState(activeSpan, snapshot, options?.pinnedState);
      const summary = options?.summary ?? (options?.summarizer ? await options.summarizer(activeSpan, snapshot) : buildDeterministicSummary(activeSpan, snapshot));
      const boundary = buildCompactBoundaryEntry({
        sessionId: this.#sessionId,
        parentEntryId,
        compactedUpToEntryId,
        compactedCount: activeSpan.length,
        summary,
        ...(pinnedState !== undefined ? { pinnedState } : {}),
        ...(options?.runId !== undefined ? { runId: options.runId } : {}),
        tokensBefore: estimateEntriesTokens(activeSpan),
        tokensAfter: Math.ceil(summary.length / 4),
        timestamp: this.#now(),
      });
      await Effect.runPromise(this.#store.appendSessionEntry(boundary));
      return boundary;
    });
  }

  /** List all persisted {@link SessionEntry} records for this session in chronological order. */
  entries(): Promise<readonly SessionEntry[]> {
    return Effect.runPromise(this.#store.listSessionEntries(this.#sessionId));
  }

  /** Read the current sticky {@link SessionSnapshot} for this session. */
  async snapshot(): Promise<SessionSnapshot> {
    return (await this.#loadOrInitSnapshot()).snapshot;
  }

  /** Apply a partial update to the sticky {@link SessionSnapshot} and persist a `session_snapshot` entry. */
  updateSnapshot(patch: SessionSnapshotPatch): Promise<SessionSnapshot> {
    return this.#gate.run(async () => {
      const { snapshot: current } = await this.#loadOrInitSnapshot();
      const nowMs = this.#now();
      const next = applySnapshotPatch(current, patch, nowMs);
      await Effect.runPromise(this.#store.saveSessionSnapshot(next));
      const chain = await Effect.runPromise(this.#store.getSessionChain(this.#sessionId));
      await Effect.runPromise(
        this.#store.appendSessionEntry({
          entryId: generateSessionEntryId(),
          parentEntryId: chain.length > 0 ? chain[chain.length - 1]!.entryId : null,
          sessionId: this.#sessionId,
          timestamp: nowMs,
          kind: "session_snapshot",
          snapshot: next,
        }),
      );
      return next;
    });
  }

  /** Compute deterministic prompt-cache telemetry over this session's assistant turns. */
  async telemetry(): Promise<SessionCacheTelemetry> {
    return computeSessionCacheTelemetry(await this.entries());
  }

  /** Project the active lineage's conversational turns into a {@link ChatMessage} view (preserving `groundedIds`). */
  async history(): Promise<ChatMessage[]> {
    const chain = await Effect.runPromise(this.#store.getSessionChain(this.#sessionId));
    const out: ChatMessage[] = [];
    for (const entry of chain) {
      if (entry.kind !== "turn") continue;
      out.push({
        role: entry.role,
        content: contentText(entry.content),
        timestamp: entry.timestamp,
        ...(entry.groundedIds !== undefined ? { groundedIds: entry.groundedIds } : {}),
        ...(entry.failed ? { failed: true } : {}),
        ...(entry.error !== undefined ? { error: entry.error } : {}),
        ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
      });
    }
    return out;
  }
}

/** Factory creating a durable {@link ChatSession} backed by the given {@link SessionEntryStore}. */
export function createDurableChatSession(options: ChatSessionOptions): ChatSession {
  return new ChatSession(options);
}
