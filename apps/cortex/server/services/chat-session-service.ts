import { ChatEnvironment, chatEnvironmentSnapshot, type TodoSource } from "./chat-environment.js";
import { applyChatMode, modeSwitchNeedsRebuild } from "./chat-session-mode.js";
import { ChatSessionPlans, persistSessionPlan } from "./chat-session-plan.js";
import { clearSessionState, copySessionState, persistCarriedTools, sessionStateSeedOf } from "./chat-session-state.js";
import { chatMetaTools } from "./chat-meta-tools.js";
import { SessionDocumentCache, type DocumentFetcher, type DocumentIngestFailure } from "./chat-document-cache.js";
import type { Database } from "bun:sqlite";
import { EMPTY_COST_SUM, generateTaskId, type RunPosture } from "@reactive-agents/core";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { AgentSession, getCapabilityManifest, type AgentResult, type ChatMessage, type ChatOptions, type AgentStreamEvent, type GoalRunEventSlice, type TaskInput } from "@reactive-agents/runtime";
import {
  createChatSession,
  getChatSession,
  listChatSessions,
  deleteChatSession,
  appendChatTurn,
  type StoredContext,
  getChatSessionTotals,
  type ChatSessionTotals,
  getChatTurns,
  updateSessionLastUsed,
  renameSession as renameChatSessionInDb,
  updateSessionAgentConfig,
  type ChatSessionRow,
  type ChatTurnRow,
  rewindChatTurns,
  editCompactionSummary,
  clearChatTurns,
  copyChatTurns,
  compactableTurns,
  compactChatTurns,
  compactedTranscript,
  latestWindowedContext,
  rotateStableAgentId,
  getChatTodo,
  setChatTodo,
  type StoredTodoItem,
} from "../db/chat-queries.js";
import { clearProposals, deleteProposalsAfter, deleteSettledProposals } from "../db/chat-proposal-queries.js";
import {
  mergeCortexAllowedTools,
  coerceTaskContextRecord,
  normalizeCortexAgentConfig,
  parseCortexSkillsConfig,
  parseDocumentSpecs,
  producedBy, CORTEX_DEFAULT_MAX_ITERATIONS,
} from "./cortex-agent-config.js";
import { chatToolLayerParams } from "./chat-tool-layer.js";
import { parseCortexJudgmentConfig } from "./cortex-judgment.js";
import { parseCortexPersona, personaToConfig } from "./cortex-persona.js";
import { migrateChatSkillsConfig, skillRootOf } from "./workspace-skills.js";
import { withTurnRecall, type RecallActivityLog } from "./chat-turn-recall.js";
import { attachTurnRecorders } from "./chat-turn-recorders.js";
import type { StrategyStepLog } from "./strategy-steps.js";
import type { ChatStreamEvent } from "./chat-detached-turn.js";
import { turnSkillPinsOf, turnSkillsOption, withTurnSkills, type SkillActivityLog } from "./chat-turn-skills.js";
import { detectToolCallShape } from "@reactive-agents/tools";
import type { AttachmentMeta } from "@reactive-agents/ui-core";
import { withTurnAttachments, type StoredCompaction } from "./chat-turn-trace.js";
import { Effect, type Layer } from "effect";
import { traceDirs } from "./run-trace-file.js";
import { cortexLog } from "../cortex-log.js";
import { turnEvidenceOf, type TurnEvidence } from "./chat-turn-evidence.js";
import { buildCortexAgent, type BuildCortexAgentParams } from "./build-cortex-agent.js";
import { waitsLive, durableApprovals } from "./durable-approvals.js";
import { UTILITY_AGENT_PARAMS, utilityOutput, utilityPrompt } from "./utility-agent.js";
import { compactionContextEstimate, compactionPrompt, manualCompactionRecord, structureCompactionSummary } from "./compaction-summary.js";
import { attachChatIngest, withStartedArgs, type ChatIngestHandle, type ChatIngestSink } from "./chat-ingest.js";
import type { TurnAssessmentRecorder } from "./turn-assessments.js";
import { CortexIngestService } from "./ingest-service.js";
import { buildRunTaskContext } from "./chat-run-context.js";
import { storedContextOfPressure, withDerivedContext } from "./chat-context-fallback.js";
import { applyDefaultChatPosture, chatPostureParams, chatToolParams, resolveEnableTools, templateChatParams } from "./chat-tool-params.js";
import { DEFAULT_CHAT_NAME, cleanChatTitle, fallbackChatTitle } from "./chat-title.js";
import { addUsageCost, completedTurnCostOf, directReplyMetadata, reportedTurnCostOf, type TurnCost } from "./chat-turn-cost.js";
import {
  TurnTraceRecorder,
  failedCompletion,
  failedOutcome,
  historyContentOf,
  interruptedOutcome,
  isInterruptedOutcome,
  turnDeliverablesOf,
  turnOutcomeOf,
  withRunError,
  withTurnOutcome,
  type StoredTurnOutcome,
  type StoredTurnTrace,
} from "./chat-turn-trace.js";
import { ChatTurnStops, cancelReasonOf } from "./chat-turn-stop.js";
import type { RunErrorLog } from "./chat-run-errors.js";
import { AutonomicsTurnState, composeChatControlExtensions, resolveChatOrchestrationSkills, type AutonomicsChatToolsDeps } from "./autonomics-chat-tools.js"; import { syncChatSubAgentStreamEvent } from "./bot-worker-runtime-bridge.js";
import { McpLazyTurnState } from "./mcp-lazy-loader.js";
import { composeAutonomicsTurnSkills } from "./cortex-orchestration-skill.js";
import type { SessionControlPort } from "./chat-proposal-service.js";
import { ChatApprovals, type ApprovableAgent, type ChatPendingApproval, type ChatPendingInteraction } from "./chat-approvals.js";
import { effectiveDurableRuns } from "./durable-default.js";
import { ChatResume, chatDurableSource, type ResumableAgent } from "./chat-resume.js";
import { ChatPlanRun, todoWithStatuses, type PlanRunnableAgent } from "./chat-plan-run.js";
import { validateTodo } from "./chat-todo-validation.js";

/**
 * Strategy names + aliases the framework registers (capability manifest), so a new strategy
 * or alias (e.g. `rewoo`) is accepted in chat without a Cortex edit. An unknown name falls
 * back to the default rather than failing the build.
 */
const VALID_REASONING_STRATEGIES: ReadonlySet<string> = new Set(
  getCapabilityManifest().strategies.flatMap((s) => [s.name, ...(s.aliases ?? [])]),
);

/** Iteration cap for a tool-using chat turn when the session sets none (mirrors CORTEX_DEFAULT_MAX_ITERATIONS). */
export const CHAT_DEFAULT_MAX_ITERATIONS = CORTEX_DEFAULT_MAX_ITERATIONS;

const DEFAULT_TOOL_CHAT_PERSONA: NonNullable<BuildCortexAgentParams["persona"]> = {
  enabled: true,
  role: "Tool-first problem solver",
  tone: "technical",
  instructions:
    "Think step-by-step, then call tools immediately when needed. Avoid repeating the same thought without acting. Prefer clear tool calls with exact schema parameter names.",
  responseStyle: "structured",
};

/**
 * True when an assistant reply is a failed tool call emitted as text (raw call JSON / dialect
 * markers). Structural check only (no tool catalog): such text must never become history.
 */
function isShapedAssistantReply(content: string): boolean {
  return detectToolCallShape(content, []).shaped;
}

/**
 * Model-visible history from stored rows. A shaped assistant row is excluded together with the
 * user row it answered, so user/assistant alternation stays intact. Stored rows are untouched
 * (the UI may still show them); this heals already-contaminated DBs on the next agent rebuild.
 */
export function turnsToChatMessages(turns: ChatTurnRow[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const t of turns) {
    // An incomplete turn that streamed no text carries spend only; never send an
    // empty assistant message to the model (the user row above it stays).
    if (t.role === "assistant" && t.incomplete && t.content.trim().length === 0) continue;
    if (t.role === "assistant" && isShapedAssistantReply(t.content)) {
      if (out.length > 0 && out[out.length - 1]!.role === "user") out.pop();
      continue;
    }
    out.push({ role: t.role, content: t.role === "assistant" ? historyContentOf(t) : t.content, timestamp: t.ts });
  }
  return out;
}

export type CortexChatResult = {
  reply: string;
  tokensUsed: number;
  toolsUsed?: string[];
  steps?: number;
  cost?: number;
  /** Tool-result and checklist evidence this turn produced; absent on paths that cannot observe it. */
  evidence?: TurnEvidence;
  /**
   * The turn's root-run `AssessmentEmitted` events (kernel `evidenceDelta`), for `goalRunOf()`.
   * Empty when the turn ran no kernel (tools-off direct reply).
   */
  turnEvents?: GoalRunEventSlice[];
  /**
   * The run's exit-gate verdict (`AgentResult.goalAchieved`) and outstanding RunContract
   * requirements, when the turn path exposes them. `session.chat()` does not today
   * (runtime `assembleToolReply` drops both), so the non-stream path leaves them unset.
   */
  goalAchieved?: boolean | null;
  outstandingCriteria?: readonly string[];
};

export interface CachedChatSession {
  readonly session: AgentSession;
  readonly agent: { dispose: () => Promise<void> };
  /** Detaches the in-process ingest subscription (see `chat-ingest.ts`). */
  readonly unsubscribe?: () => void;
  /** The ingest subscription: closes the runs an aborted or broken turn left `live`. */
  readonly ingest?: ChatIngestHandle;
  /** Root-run assessments per turn (see `turn-assessments.ts`). */
  readonly assessments?: TurnAssessmentRecorder;
  /** Failed runs' causes, for the failed turn (see `chat-run-errors.ts`). */
  readonly runErrors?: RunErrorLog;
  /** Skills each run had active and why (see `chat-turn-skills.ts`). */
  readonly skillActivity?: SkillActivityLog;
  /** Memories each run recalled (see `chat-turn-recall.ts`). */
  readonly recallActivity?: RecallActivityLog;
  readonly strategySteps?: StrategyStepLog; // the turn's live phases, streamed as `StepEvent`s (`strategy-steps.ts`)
  /** The same agent's durable approve/deny surface (see `chat-approvals.ts`). */
  readonly approvable?: ApprovableAgent & PlanRunnableAgent & ResumableAgent;
  readonly variableWarnings?: readonly string[]; // unresolved {{tokens}} in the prompt or persona (chat-variables.ts)
}

/** Dispose a cached chat agent (tears down MCP containers); never throws. */
export async function disposeCachedSession(entry: CachedChatSession): Promise<void> {
  try {
    entry.unsubscribe?.();
    await entry.agent.dispose();
  } catch {
    /* best-effort: a dispose failure must not block config update / delete */
  }
}

/** Thrown when a turn is submitted while another turn on the same session is still running. */
export class ChatSessionBusyError extends Error {
  constructor(sessionId: string, message = `Chat session ${sessionId} is busy: a turn is already in flight`) {
    super(message);
    this.name = "ChatSessionBusyError";
  }
}

/** Thrown when a turn is submitted while an earlier turn waits on a durable approval (409, like busy). */
export class ChatApprovalPendingError extends ChatSessionBusyError {
  constructor(sessionId: string) {
    super(sessionId, `Chat session ${sessionId} has a turn awaiting approval or your reply: answer it first`);
    this.name = "ChatApprovalPendingError";
  }
}

/** Default cap on live cached chat agents (each can hold MCP containers + a memory DB). */
const DEFAULT_MAX_CACHED_SESSIONS = 8;

function resolveMaxCachedSessions(): number {
  const n = Number(process.env.CORTEX_CHAT_MAX_SESSIONS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_CACHED_SESSIONS;
}

export class ChatSessionService {
  private readonly db: Database;
  private readonly maxCachedSessions: number;
  /** In-process ingest sink; chat agents report here when the server wires an `ingestLayer`. */
  private readonly ingestLayer: Layer.Layer<CortexIngestService> | undefined;
  private ingestSink: Promise<ChatIngestSink> | undefined;
  /**
   * In-memory LRU cache of live agent sessions keyed by Cortex session ID.
   * Map insertion order is recency order: `getOrBuildSession` re-inserts on use.
   */
  private readonly sessions = new Map<string, CachedChatSession>();
  /** Single-flight builds so two concurrent first turns never build (and leak) two agents. */
  private readonly building = new Map<string, Promise<CachedChatSession>>();
  /** Session ids with a turn in flight — concurrent turns would interleave engine history. */
  private readonly inFlight = new Set<string>();
  /** Sessions whose config changed mid-turn: evict the cached agent when the turn ends. */
  private readonly evictAfterTurn = new Set<string>();
  /** In-flight streamed turns: Stop vs disconnect, and `settleIfStopping` for the stop route (`chat-turn-stop.ts`). */
  readonly turnStops = new ChatTurnStops();
  /** Per-session `/docs` URL cache + ingest-failure record (D-2026-10-28-DOC-FETCH). */
  private readonly documents: SessionDocumentCache;
  /** Summarises old turns for `compact`. Injectable so tests need no live model. */
  private readonly summarizer: (turns: ReadonlyArray<{ role: string; content: string }>, cfg: Record<string, unknown>) => Promise<string>;
  /** Writes a short title from the first exchange. Injectable so tests need no live model. */
  private readonly titler: (userMessage: string, reply: string, cfg: Record<string, unknown>) => Promise<string>;

  constructor(
    db: Database,
    opts?: {
      readonly maxCachedSessions?: number;
      /** Same ingest layer Lab and gateway runs use; chat agents (and their sub-agents) feed it in-process. */
      readonly ingestLayer?: Layer.Layer<CortexIngestService>;
      /** Document fetch seam for tests; defaults to the runtime's SSRF-guarded fetch. */
      readonly fetchDocument?: DocumentFetcher;
      readonly title?: (userMessage: string, reply: string, cfg: Record<string, unknown>) => Promise<string>;
      readonly summarize?: (turns: ReadonlyArray<{ role: string; content: string }>, cfg: Record<string, unknown>) => Promise<string>;
    },
  ) {
    this.db = db;
    this.ingestLayer = opts?.ingestLayer;
    this.documents = new SessionDocumentCache(opts?.fetchDocument);
    this.titler = opts?.title ?? ((u, r, cfg) => this.titleWithAgent(u, r, cfg));
    this.summarizer = opts?.summarize ?? ((turns, cfg) => this.summarizeWithAgent(turns, cfg));
    this.maxCachedSessions = opts?.maxCachedSessions ?? resolveMaxCachedSessions();
    // One exchange writer for both durable rails: an approved / answered run (chat-approvals.ts) and a
    // Continued loop-stopped run (chat-resume.ts), with the run's tokens, cost, run id and failed outcome.
    const persistExchange = (id: string, userMessage: string, reply: string, result: AgentResult | undefined, toolsUsed: readonly string[], trace?: StoredTurnTrace): void => {
      const row = getChatSession(this.db, id);
      const by = row ? producedBy(normalizeCortexAgentConfig(row.agentConfig)) : undefined;
      const split = result ? { inputTokens: result.metadata.inputTokens, outputTokens: result.metadata.outputTokens } : undefined;
      this.sessions.get(id)?.ingest?.storeReceipt(result); // a resumed run's receipt (run-receipt.ts)
      this.persistTurn(id, userMessage, reply, result?.metadata.tokensUsed ?? 0, toolsUsed, trace, by, result ? completedTurnCostOf(result.metadata, undefined) : undefined, result?.taskId, undefined, split);
    };
    // What every durable rail takes the same way: the turn guard, the session's agent, the exchange writer, eviction.
    const rail = { acquireTurn: (id: string) => this.acquireTurn(id), agentFor: (id: string) => this.approvableAgentFor(id), persistExchange, evict: (id: string) => this.evictSession(id), strategyStepsOf: (id: string) => this.sessions.get(id)?.strategySteps };
    this.approvals = new ChatApprovals(db, { ...rail, agentIdFor: (id) => getChatSession(this.db, id)?.stableAgentId });
    // Continue lists loop-stopped runs from the durable store (the builder's Durable runs setting).
    this.resume = new ChatResume({ ...rail, durableSourceOf: (id) => chatDurableSource(getChatSession(this.db, id)), liveAgentOf: (id) => this.sessions.get(id)?.approvable });
    this.plans = new ChatSessionPlans(db, { live: this.sessions, acquireTurn: (id) => this.acquireTurn(id), build: (id, cfg, stable) => this.getOrBuildSession(id, normalizeCortexAgentConfig(cfg), stable) });
    // Run the saved plan in a framework strategy (chat-plan-run.ts); the statuses it ends with go back onto the stored rows.
    this.planRun = new ChatPlanRun({ ...rail, planOf: (id) => this.plans.read(id), historyOf: (id) => turnsToChatMessages(getChatTurns(this.db, id)), recordStatuses: (id, plan) => setChatTodo(this.db, id, todoWithStatuses(getChatTodo(this.db, id), plan)) });
  }

  /** Runs the session's plan in a framework strategy (see `chat-plan-run.ts`). */
  readonly planRun: ChatPlanRun;

  /** Turns paused on a durable approval gate: listing, approve / deny / dismiss (see `chat-approvals.ts`). */
  readonly approvals: ChatApprovals;

  /** Loop-stopped runs of a session: listing and Continue (see `chat-resume.ts`). */
  readonly resume: ChatResume;

  /** The session's agent for approve/deny: the cached one, or rebuilt from the stored config. */
  private async approvableAgentFor(sessionId: string): Promise<ApprovableAgent & PlanRunnableAgent & ResumableAgent> {
    const row = getChatSession(this.db, sessionId);
    if (!row) throw new Error(`Chat session ${sessionId} not found`);
    const entry = await this.getOrBuildSession(sessionId, normalizeCortexAgentConfig(row.agentConfig), row.stableAgentId);
    if (!entry.approvable) throw new Error(`Chat session ${sessionId} has no durable agent`);
    return entry.approvable;
  }

  /** Dispose every cached agent (server shutdown). Never throws. */
  async disposeAll(): Promise<void> {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(entries.map(disposeCachedSession));
  }

  /** Environment baseline + user to-do edit counters; survives engine eviction so a rebuild still diffs. */
  private readonly env = new ChatEnvironment();
  /** Attachment metadata of the turn in flight per session, stored on its user row (chat-attachments.ts). */
  private readonly turnAttachments = new Map<string, readonly AttachmentMeta[]>();
  private goalSource: ((sessionId: string) => { status: string; objective?: string } | null) | undefined;

  /** Goal-status port for environment notices; set once at startup (the goal service needs this service). */
  attachGoalSource(source: (sessionId: string) => { status: string; objective?: string } | null): void {
    this.goalSource = source;
  }

  /** Proposal port behind the `session-control` tool; set once at startup (the proposal service needs this service, so it cannot be a constructor arg). */
  private sessionControl: SessionControlPort | undefined;
  private autonomicsControl: AutonomicsChatToolsDeps | undefined;
  private readonly autonomicsTurn = new AutonomicsTurnState(); private readonly mcpLazy = new McpLazyTurnState();
  attachSessionControl(port: SessionControlPort): void { this.sessionControl = port; }
  attachAutonomicsControl(deps: AutonomicsChatToolsDeps): void { this.autonomicsControl = deps; }
  connectedMcpSummary(): { readonly servers: number; readonly tools: number } { return this.mcpLazy.connectedSummary(this.db); }
  private prepareAutonomics(id: string, cfg: Record<string, unknown>, msg: string, pins?: readonly string[]): Promise<boolean> {
    return this.autonomicsTurn.prepare(id, cfg, msg, { pins, attached: this.autonomicsControl !== undefined, db: this.db, evict: () => this.evictSession(id) });
  }

  /** True while a turn is in flight for the session. */
  isBusy(sessionId: string): boolean { return this.inFlight.has(sessionId); }

  /** Start collecting the cached agent's root-run assessments for one turn (no-op before the agent is built). */
  beginTurnAssessments(sessionId: string): void {
    this.sessions.get(sessionId)?.assessments?.begin();
  }

  /** The root-run assessments recorded since `beginTurnAssessments` (a goal segment's progress evidence). */
  drainTurnAssessments(sessionId: string): GoalRunEventSlice[] {
    return this.sessions.get(sessionId)?.assessments?.drain() ?? [];
  }

  /** True while a built agent is cached for the session (the next turn reuses it). */
  hasCachedAgent(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  private acquireTurn(sessionId: string): () => void {
    if (this.inFlight.has(sessionId)) throw new ChatSessionBusyError(sessionId);
    this.inFlight.add(sessionId);
    return () => {
      this.inFlight.delete(sessionId);
      // A config PATCH during the turn deferred its eviction (updateSessionConfig): rebuild now.
      if (this.evictAfterTurn.delete(sessionId)) void this.evictSession(sessionId).catch((e: unknown) => cortexLog("warn", "chat", "deferred session eviction failed", { sessionId, error: String(e) }));
    };
  }

  private async getOrBuildSession(
    sessionId: string,
    cfg: Record<string, unknown>,
    stableAgentId: string | undefined,
  ): Promise<CachedChatSession> {
    const cached = this.sessions.get(sessionId);
    if (cached) {
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, cached);
      return cached;
    }
    let pending = this.building.get(sessionId);
    if (!pending) {
      pending = this.buildSession(sessionId, cfg, stableAgentId)
        .then(async (built) => {
          this.sessions.set(sessionId, built);
          await this.evictOverflow(sessionId);
          return built;
        })
        .finally(() => this.building.delete(sessionId));
      this.building.set(sessionId, pending);
    }
    return pending;
  }

  /** Evict least-recently-used idle sessions beyond the cap (never the one just used). */
  private async evictOverflow(keep: string): Promise<void> {
    for (const [id, entry] of this.sessions) {
      if (this.sessions.size <= this.maxCachedSessions) return;
      if (id === keep || this.inFlight.has(id)) continue;
      this.sessions.delete(id);
      await disposeCachedSession(entry);
    }
  }

  async createSession(opts: {
    name?: string;
    agentConfig: Record<string, unknown>;
    seedTurns?: Array<{ role: "user" | "assistant"; content: string }>;
  }): Promise<string> {
    const stableAgentId = generateTaskId();
    const normalizedAgentConfig = applyDefaultChatPosture(normalizeCortexAgentConfig(opts.agentConfig));
    const sessionId = await createChatSession(this.db, { ...opts, agentConfig: normalizedAgentConfig, stableAgentId });
    if (opts.seedTurns?.length) {
      for (const turn of opts.seedTurns) {
        appendChatTurn(this.db, { sessionId, role: turn.role, content: turn.content, tokensUsed: 0 });
      }
    }
    return sessionId;
  }

  listSessions(): ChatSessionRow[] {
    return listChatSessions(this.db);
  }

  /** The stored agent config of a session without reading its turns; `null` for an unknown id. */
  sessionConfig(sessionId: string): Record<string, unknown> | null {
    return getChatSession(this.db, sessionId)?.agentConfig ?? null;
  }

  getSession(
    sessionId: string,
  ): (ChatSessionRow & {
    turns: ChatTurnRow[];
    totals: ChatSessionTotals;
    todo: StoredTodoItem[];
    /** Document sources that failed to load on the latest agent build. */
    documentFailures: DocumentIngestFailure[];
    variableWarnings: readonly string[]; // `{{tokens}}` in the prompt or persona that nothing satisfied (chat-variables.ts)
    /** Turns paused on a durable approval gate; their user message is not in `turns` yet. */
    pendingApprovals: ChatPendingApproval[];
    /** Turns paused on `request_user_input`, waiting for the user's reply. */
    pendingInteractions: ChatPendingInteraction[];
  }) | null {
    const session = getChatSession(this.db, sessionId);
    if (!session) return null;
    const turns = getChatTurns(this.db, sessionId);
    return { ...session, turns, totals: getChatSessionTotals(this.db, sessionId), todo: getChatTodo(this.db, sessionId), documentFailures: this.documents.failures(sessionId), variableWarnings: this.sessions.get(sessionId)?.variableWarnings ?? [], pendingApprovals: this.approvals.list(sessionId), pendingInteractions: this.approvals.listInteractions(sessionId) };
  }

  /** The session's plan: read, and edit through `session.setPlan` (chat-session-plan.ts). */
  readonly plans: ChatSessionPlans;

  /** Switch the session mode (persisted, applied to the live session; chat-session-mode.ts). Entering Plan rebuilds an agent lacking the `todo` tool (after a running turn). */
  async setMode(sessionId: string, mode: RunPosture): Promise<void> {
    const before = getChatSession(this.db, sessionId);
    applyChatMode(this.db, this.sessions, sessionId, mode);
    if (!modeSwitchNeedsRebuild(before, mode, this.sessions.has(sessionId))) return;
    if (this.inFlight.has(sessionId)) this.evictAfterTurn.add(sessionId);
    else await this.evictSession(sessionId);
  }

  /**
   * Replace the conversation's to-do list (user edit). Runs under the turn guard and evicts
   * the cached engine so the next turn is rebuilt and seeded from the edited list.
   * `source` "agent" (a session-control proposal) is not reported as a user edit.
   */
  async setTodo(sessionId: string, items: readonly StoredTodoItem[], source: TodoSource = "user"): Promise<StoredTodoItem[]> {
    const clean = validateTodo(items);
    await this.mutateHistory(sessionId, () => {
      this.env.recordTodoEdit(sessionId, getChatTodo(this.db, sessionId), clean, source);
      setChatTodo(this.db, sessionId, clean);
    });
    return clean;
  }

  // ─── Chat utilities: rewind / clear / fork / compact ───────────────────────
  // Every history mutation runs under the turn guard (no mutation mid-stream) and
  // evicts the cached engine session so it rebuilds from the DB — the DB is the
  // single source of truth for history.

  private async evictSession(sessionId: string): Promise<void> {
    const cached = this.sessions.get(sessionId);
    if (!cached) return;
    this.sessions.delete(sessionId);
    await disposeCachedSession(cached);
  }

  private async mutateHistory<T>(sessionId: string, fn: () => T): Promise<T> {
    if (!getChatSession(this.db, sessionId)) throw new Error(`Chat session ${sessionId} not found`);
    await this.turnStops.settleIfStopping(sessionId); // an edit right after Stop waits for the aborted turn to release
    const release = this.acquireTurn(sessionId);
    try {
      const out = fn();
      await this.evictSession(sessionId);
      return out;
    } finally {
      release();
    }
  }

  /**
   * Replace a compaction summary with the user's own wording. The agent is rebuilt
   * from history, so the next turn carries the edited text forward.
   */
  async editSummary(sessionId: string, turnId: number, content: string): Promise<void> {
    const text = content.trim();
    if (text.length === 0) throw new Error("Summary cannot be empty");
    const ok = await this.mutateHistory(sessionId, () => editCompactionSummary(this.db, sessionId, turnId, text));
    if (!ok) throw new Error(`Summary ${turnId} not found in session ${sessionId}`);
  }

  /** Delete the exchange containing `turnId` and everything after it. Returns the removed user message (for edit / rerun). */
  async rewind(sessionId: string, turnId: number): Promise<{ removed: number; userMessage: string }> {
    const out = await this.mutateHistory(sessionId, () => {
      const r = rewindChatTurns(this.db, sessionId, turnId);
      // Proposals belong to the thread: the ones the removed turns made go with them.
      if (r) deleteProposalsAfter(this.db, sessionId, r.afterTs);
      return r;
    });
    if (!out) throw new Error(`Turn ${turnId} not found in session ${sessionId}`);
    updateSessionLastUsed(this.db, sessionId);
    return out;
  }

  /**
   * Clear the conversation (keeps the session + config). Also rotates the agent
   * identity: memory is keyed on it, so a cleared chat must not recall the
   * conversation it just dropped.
   */
  async clear(sessionId: string): Promise<{ removed: number }> {
    await this.approvals.forgetSession(sessionId);
    const removed = await this.mutateHistory(sessionId, () => {
      rotateStableAgentId(this.db, sessionId, generateTaskId());
      clearSessionState(this.db, sessionId); // the to-do list and the carried tools
      // A cleared chat keeps no banners of the conversation it dropped (pending ones included).
      clearProposals(this.db, sessionId);
      return clearChatTurns(this.db, sessionId);
    });
    return { removed };
  }

  /**
   * Fork into a NEW session (same config, fresh agent identity) carrying the
   * history up to and including `atTurnId` (whole conversation when omitted).
   */
  async fork(sessionId: string, opts: { atTurnId?: number; name?: string } = {}): Promise<string> {
    const source = getChatSession(this.db, sessionId);
    if (!source) throw new Error(`Chat session ${sessionId} not found`);
    const forkId = createChatSession(this.db, {
      name: opts.name ?? `${source.name} (fork)`,
      agentConfig: source.agentConfig,
      stableAgentId: generateTaskId(),
    });
    const copied = copyChatTurns(this.db, sessionId, forkId, opts.atTurnId);
    copySessionState(this.db, sessionId, forkId);
    if (opts.atTurnId !== undefined && copied === 0) {
      deleteChatSession(this.db, forkId);
      throw new Error(`Turn ${opts.atTurnId} not found in session ${sessionId}`);
    }
    return forkId;
  }

  /**
   * Compact: summarise everything before the last `keepLast` exchanges (default 0: all of it) into one
   * summary exchange, shrinking the context every later turn carries.
   */
  async compact(
    sessionId: string,
    opts: { keepLast?: number } = {},
  ): Promise<{ collapsed: number; compacted: number; summary: string; context?: StoredContext; compaction?: StoredCompaction }> {
    const row = getChatSession(this.db, sessionId);
    if (!row) throw new Error(`Chat session ${sessionId} not found`);
    // Default compacts everything, so the divider and summary are the final rows; an explicit keepLast keeps that many exchanges.
    const keepLast = Math.max(0, opts.keepLast ?? 0);
    const old = compactableTurns(this.db, sessionId, keepLast);
    if (old.length === 0) return { collapsed: 0, compacted: 0, summary: "" };
    // Summarise outside the guard (slow, no history change), then apply under it.
    const raw = (await this.summarizer(old, normalizeCortexAgentConfig(row.agentConfig))).trim();
    if (raw.length === 0) throw new Error("Compaction failed: the summary run produced no summary. History is unchanged.");
    const summary = structureCompactionSummary(raw);
    // The estimate is read under the guard too: the kept rows must be the ones compacted.
    const { collapsed, context, compaction } = await this.mutateHistory(sessionId, () => {
      const window = latestWindowedContext(this.db, sessionId);
      const context = compactionContextEstimate(compactedTranscript(this.db, sessionId, keepLast, summary), window?.windowTokens, window?.windowEstimated === true);
      const compaction = manualCompactionRecord({ beforeTurns: getChatTurns(this.db, sessionId), afterTokens: context.tokensUsed, count: old.length });
      deleteSettledProposals(this.db, sessionId);
      return { collapsed: compactChatTurns(this.db, sessionId, keepLast, summary, context, compaction), context, compaction };
    });
    return { collapsed, compacted: old.length, summary, context, compaction };
  }

  /** Default summariser: a tool-less one-shot agent on the session's own provider/model. */
  private async summarizeWithAgent(
    turns: ReadonlyArray<{ role: string; content: string }>,
    cfg: Record<string, unknown>,
  ): Promise<string> {
    const agent = await buildCortexAgent({
      agentName: "chat-compactor",
      ...UTILITY_AGENT_PARAMS,
      provider: typeof cfg.provider === "string" ? cfg.provider : "anthropic",
      ...(typeof cfg.model === "string" && cfg.model.trim() ? { model: cfg.model.trim() } : {}),
      ...(typeof cfg.numCtx === "number" && cfg.numCtx > 0 ? { numCtx: cfg.numCtx } : {}),
      temperature: 0.2,
    });
    try {
      // The transcript is bounded (head + tail) and the reply must follow the section contract.
      const result = await agent.run(compactionPrompt(turns), { origin: "cortex-utility" });
      // A failed run yields "" so compact() refuses instead of replacing history with a draft or nothing.
      return utilityOutput(result);
    } finally {
      await agent.dispose();
    }
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    await this.approvals.forgetSession(sessionId);
    const evicted = this.sessions.get(sessionId);
    if (evicted) {
      await disposeCachedSession(evicted);
      this.sessions.delete(sessionId);
    }
    this.documents.clear(sessionId);
    this.env.forget(sessionId);
    this.autonomicsTurn.forget(sessionId);
    return deleteChatSession(this.db, sessionId);
  }

  renameSession(sessionId: string, name: string): void {
    renameChatSessionInDb(this.db, sessionId, name);
  }

  async updateSessionConfig(sessionId: string, configPatch: Record<string, unknown>): Promise<void> {
    const row = getChatSession(this.db, sessionId);
    if (!row) throw new Error(`Chat session ${sessionId} not found`);

    const merged = { ...row.agentConfig, ...configPatch };
    const normalized = normalizeCortexAgentConfig(merged);
    const updated = updateSessionAgentConfig(this.db, sessionId, normalized);
    if (!updated) throw new Error(`Chat session ${sessionId} not found`);

    // Force next turn to rebuild AgentSession with updated config.
    // During a turn the running agent must survive (the change applies to the NEXT turn):
    // mark it and evict when the turn releases.
    if (this.inFlight.has(sessionId)) {
      this.evictAfterTurn.add(sessionId);
      return;
    }
    // Dispose the evicted agent first so its MCP docker containers are torn down.
    const evicted = this.sessions.get(sessionId);
    if (evicted) {
      await disposeCachedSession(evicted);
      this.sessions.delete(sessionId);
    }
  }

  async chat(sessionId: string, message: string, opts: { readonly posture?: RunPosture } = {}): Promise<CortexChatResult> {
    const row = getChatSession(this.db, sessionId);
    if (!row) throw new Error(`Chat session ${sessionId} not found`);

    const cfg = normalizeCortexAgentConfig(row.agentConfig);
    if (this.approvals.hasPending(sessionId)) throw new ChatApprovalPendingError(sessionId);

    const release = this.acquireTurn(sessionId);
    try {
      const enableTools = (await this.prepareAutonomics(sessionId, cfg, message)) || resolveEnableTools(cfg);
      const entry = await this.getOrBuildSession(sessionId, cfg, row.stableAgentId);

      /**
       * Only the user's "tools off" switch is Cortex's own call (`useTools: false`, so the turn
       * never reaches a tool). When tools are on, the framework decides from the agent's
       * capability (tool loop iff it has built-in tools), whatever the message wording.
       */
      const chatOpts: ChatOptions = {
        ...(enableTools ? {} : { useTools: false }),
        ...(opts.posture !== undefined ? { posture: opts.posture } : {}),
      };

      const todoBefore = entry.session.todo();
      entry.assessments?.begin();
      const chatReply = await entry.session.chat(message, chatOpts);
      const turnEvents = entry.assessments?.drain() ?? [];
      const reply = chatReply.message;
      const tokensUsed = chatReply.tokens ?? 0;
      const toolsUsed = chatReply.toolsUsed;
      const evidence = turnEvidenceOf(chatReply.reasoningSteps, todoBefore, entry.session.todo());

      // Persist the pair only after the engine recorded it: a failed turn leaves no
      // orphan user row, so DB-seeded engine history stays symmetric after eviction.
      // A paused durable run is held for approval / a reply instead (chat-approvals.ts).
      if (!this.approvals.holdIfPaused(sessionId, message, chatReply)) {
        this.persistTurn(
          sessionId,
          message,
          reply,
          tokensUsed,
          toolsUsed,
          undefined,
          producedBy(cfg),
          completedTurnCostOf(chatReply, undefined),
          undefined,
          undefined,
          { inputTokens: chatReply.inputTokens, outputTokens: chatReply.outputTokens },
        );
      }

      return {
        reply,
        tokensUsed,
        ...(toolsUsed && toolsUsed.length > 0 ? { toolsUsed } : {}),
        ...(chatReply.steps != null ? { steps: chatReply.steps } : {}),
        ...(chatReply.cost != null ? { cost: chatReply.cost } : {}),
        evidence,
        turnEvents,
      };
    } finally {
      release();
    }
  }

  async *chatStream(
    sessionId: string,
    message: string,
    signal?: AbortSignal,
    posture?: RunPosture,
    opts: { readonly skills?: readonly string[]; readonly input?: TaskInput; readonly attachments?: readonly AttachmentMeta[] } = {},
  ): AsyncGenerator<ChatStreamEvent> {
    const row = getChatSession(this.db, sessionId);
    if (!row) throw new Error(`Chat session ${sessionId} not found`);

    const cfg = normalizeCortexAgentConfig(row.agentConfig);
    const rawPins = turnSkillPinsOf(opts.skills);
    const streamReasoningSteps = cfg.streamReasoningSteps === true;
    if (this.approvals.hasPending(sessionId)) throw new ChatApprovalPendingError(sessionId);
    await this.turnStops.settleIfStopping(sessionId); // a send right after Stop waits for the aborted turn to release
    const release = this.acquireTurn(sessionId);
    if (opts.attachments && opts.attachments.length > 0) this.turnAttachments.set(sessionId, opts.attachments);
    const turnInput = opts.input ?? message;
    const stop = this.turnStops.begin(sessionId, signal);
    const failTurn = (e: unknown, entry?: CachedChatSession): AgentStreamEvent => {
      const outcome = failedOutcome(e);
      this.persistTurn(sessionId, message, "", 0, [], withTurnOutcome(undefined, outcome), producedBy(cfg));
      if (outcome.error) entry?.ingest?.closeOpenRuns({ kind: "failed", error: outcome.error });
      return failedCompletion(outcome);
    };
    let onDemand = false, turnPins = rawPins, enableTools = resolveEnableTools(cfg);
    try {
      let entry: CachedChatSession;
      try {
        onDemand = await this.prepareAutonomics(sessionId, cfg, message, rawPins);
        turnPins = composeAutonomicsTurnSkills(rawPins, this.autonomicsTurn.isAutonomicsActive(sessionId, this.db), this.autonomicsTurn.deskPacks(sessionId, this.db));
        enableTools = onDemand || enableTools;
        entry = await this.getOrBuildSession(sessionId, cfg, row.stableAgentId);
      } catch (e) {
        yield failTurn(e);
        return;
      }
      entry.ingest?.beginTurn();
      entry.strategySteps?.beginTurn();

      // Direct conversational path: full session history + run grounding even when tools are off,
      // wrapped in the SSE event shape so Run Chat and the main Chat panel behave consistently.
      if (!enableTools && !streamReasoningSteps) {
        try {
          const chatReply = await entry.session.chat(turnInput, {
            useTools: false,
            ...(posture !== undefined ? { posture } : {}),
            ...turnSkillsOption(turnPins),
          });
          const replyText = chatReply.message;
          const tokensUsed = chatReply.tokens ?? 0;
          const toolsUsed = chatReply.toolsUsed ?? [];

          this.persistTurn(sessionId, message, replyText, tokensUsed, toolsUsed, undefined, producedBy(cfg), completedTurnCostOf(chatReply, undefined), undefined, undefined, {
            inputTokens: chatReply.inputTokens,
            outputTokens: chatReply.outputTokens,
          });

          if (replyText.length > 0) {
            yield { _tag: "TextDelta", text: replyText };
          }
          yield {
            _tag: "StreamCompleted",
            output: replyText,
            metadata: directReplyMetadata(chatReply),
            ...(toolsUsed.length > 0
              ? { toolSummary: toolsUsed.map((name) => ({ name, calls: 1, avgMs: 0 })) }
              : {}),
          };
        } catch (e) {
          yield failTurn(e, entry);
        }
        return;
      }

      // Tools / reasoning-steps path: stream through the cached engine session so
      // the same agent (and its history) backs non-stream chat and SSE chat.
let tokensUsed = 0;
      let streamRunId: string | undefined;
      let toolsUsed: string[] = [];
      let replyText = "";
      let iterationsCompleted = 0;
      let completed = false;
      let context: StoredContext | undefined;
      let outcome: StoredTurnOutcome | undefined;
      let producedFiles = false;
      let streamInputTokens: number | undefined;
      let streamOutputTokens: number | undefined;
      // Spend already incurred by calls that reported before the stream ended.
      // Used when the turn is cancelled or errors: those never reach
      // StreamCompleted, so without this the money spent would vanish.
      let reportedTokens = 0;
      let reportedIn = 0;
      let reportedOut = 0;
      let reportedCost = EMPTY_COST_SUM;
      let reportedInSeen = false, reportedOutSeen = false;
      let done: Extract<AgentStreamEvent, { _tag: "StreamCompleted" }> | undefined;
      const recorder = new TurnTraceRecorder((id) => this.turnStops.steering.textOf(sessionId, id));
      try {
        for await (const streamed of withDerivedContext(this.turnStops.steering.track(sessionId, entry.session.runStream(turnInput, {
          density: "full",
          signal: stop.signal,
          ...(posture !== undefined ? { posture } : {}),
          ...turnSkillsOption(turnPins),
        })))) {
          // A started call shows its arguments while it runs (bus args when the stream has none).
          const event = withStartedArgs(streamed, entry.ingest?.startedArgsOf);
          yield* this.turnStops.steering.announce(sessionId, entry.ingest?.liveRootRunId()); // the page names this run when it steers
          recorder.record(event); syncChatSubAgentStreamEvent(this.db, cfg, event as { readonly _tag: string } & Readonly<Record<string, unknown>>);
          if (event._tag === "ContextPressure") {
            // A guessed window is stored marked (windowEstimated) so a reload still reads it as unconfirmed.
            context = storedContextOfPressure(event);
          } else if (event._tag === "TextDelta") {
            replyText += event.text;
          } else if (event._tag === "IterationProgress") {
            iterationsCompleted = event.iteration ?? iterationsCompleted;
          } else if (event._tag === "TokenUsage") {
            reportedTokens += event.tokensTotal;
            if (typeof event.tokensIn === "number") {
              reportedIn += event.tokensIn;
              reportedInSeen = true;
            }
            if (typeof event.tokensOut === "number") {
              reportedOut += event.tokensOut;
              reportedOutSeen = true;
            }
            reportedCost = addUsageCost(reportedCost, event);
          } else if (event._tag === "StreamCompleted") {
            completed = true;
            done = event;
            tokensUsed = event.metadata?.tokensUsed ?? 0;
            streamInputTokens = event.metadata?.inputTokens;
            streamOutputTokens = event.metadata?.outputTokens;
            streamRunId = event.taskId;
            outcome = turnOutcomeOf(event, entry.runErrors?.errorOf(event.taskId));
            entry.ingest?.storeReceipt(event); // the receipt is on no bus event: keep it with the run (run-receipt.ts)
            if (event.toolSummary && event.toolSummary.length > 0) {
              toolsUsed = event.toolSummary.map((t) => t.name);
            }
            const out = typeof event.output === "string" ? event.output.trim() : "";
            producedFiles = (turnDeliverablesOf(event) ?? []).some((d) => d.produced);
            // Non-success/file runs drop narration, except stop/pause/interrupt with empty output.
            if (out.length > 0) replyText = out;
            else if ((outcome !== undefined && !isInterruptedOutcome(outcome)) || producedFiles) replyText = "";
          }
          yield* recorder.recordSteps(entry.strategySteps?.drain() ?? []); // phases so far go out (and into the stored card) before the event, the terminal one included
          yield withRunError(event, outcome);
        }
      } catch (e) {
        if (stop.signal.aborted) {
          // B2/B3: the turn is stored as interrupted and its runs close as stopped.
          outcome = interruptedOutcome(stop.stoppedBy(), stop.stoppedHow());
          entry.ingest?.closeOpenRuns({ kind: "stopped" });
          yield { _tag: "StreamCancelled", reason: cancelReasonOf(stop.stoppedBy(), stop.stoppedHow()), iterationsCompleted };
        } else {
          outcome = failedOutcome(e);
          entry.ingest?.closeOpenRuns({ kind: "failed", error: outcome.error ?? "The run broke before it finished" });
          yield { _tag: "StreamError", cause: outcome.error ?? "The run broke before it finished" };
        }
      } finally {
        // A turn paused on an approval gate or a question has no reply yet: hold it (chat-approvals.ts).
        if (done && this.approvals.holdIfPaused(sessionId, message, done, recorder)) {
          // held: nothing lands in the thread until the user decides / answers
        } else if (completed && (replyText.length > 0 || outcome !== undefined || producedFiles)) {
          // Failed / abstained turns (empty output) and file-only answers are kept too.
          const trace = withTurnRecall(
            withTurnSkills(withTurnOutcome(recorder.finish(), outcome), entry.skillActivity?.skillsOf(streamRunId)),
            entry.recallActivity?.recalledOf(streamRunId), entry.recallActivity?.claimsFilteredOf(streamRunId),
          );
          this.persistTurn(sessionId, message, replyText, tokensUsed, toolsUsed, trace, producedBy(cfg), completedTurnCostOf(done?.metadata, trace), streamRunId, context, {
            inputTokens: streamInputTokens,
            outputTokens: streamOutputTokens,
          }, isInterruptedOutcome(outcome));
          // The to-do list belongs to the conversation: keep the engine's latest list for the next turn / restart.
          persistSessionPlan(this.db, sessionId, entry.session);
        } else if (!completed) {
          // Cancelled or errored: the engine recorded nothing, but the calls that
          // already reported did spend tokens. Keep the user message, whatever
          // partial reply streamed, and that spend, marked incomplete so no
          // reader mistakes it for a finished answer. The outcome says how it
          // ended (interrupted by whom, or failed with the cause).
          if (outcome === undefined) {
            // The consumer left while this generator waited on a yield, so nothing threw here:
            // stop the run and record the interruption.
            stop.abort();
            outcome = interruptedOutcome(stop.stoppedBy(), stop.stoppedHow());
            entry.ingest?.closeOpenRuns({ kind: "stopped" });
          }
          const trace = withTurnOutcome(recorder.finish(), outcome);
          this.persistTurn(
            sessionId,
            message,
            replyText,
            reportedTokens,
            toolsUsed,
            trace,
            producedBy(cfg),
            reportedTurnCostOf(reportedCost, trace),
            streamRunId,
            context,
            {
              ...(reportedInSeen ? { inputTokens: reportedIn } : {}),
              ...(reportedOutSeen ? { outputTokens: reportedOut } : {}),
            },
            true,
          );
        }
      }
    } finally {
      this.turnAttachments.delete(sessionId);
      stop.end();
      release();
    }
  }

  /** Stop the session's streamed turn as the user. `false` when no turn is in flight. */
  stopTurn(sessionId: string, kind?: "pause" | "stop"): boolean {
    return this.turnStops.stop(sessionId, kind);
  }

  /** Persist one completed user/assistant exchange and bump the session's last-used stamp. */
  private persistTurn(
    sessionId: string,
    userMessage: string,
    reply: string,
    tokensUsed: number,
    toolsUsed: readonly string[] | undefined,
    trace?: StoredTurnTrace,
    by?: { provider: string; model: string },
    cost?: TurnCost,
    runId?: string,
    context?: StoredContext,
    split?: { inputTokens?: number | undefined; outputTokens?: number | undefined },
    incomplete?: boolean,
  ): void {
    this.env.settle(sessionId); // the turn consumed its environment notice
    persistCarriedTools(this.db, sessionId, this.sessions.get(sessionId)?.session); // the run reported them before its reply, on every turn path
    // A failed tool call emitted as text is not a conversation turn: persisting it would
    // re-poison the rebuilt history. Skip the whole exchange so alternation stays sane.
    if (isShapedAssistantReply(reply)) return;
    const attached = this.turnAttachments.get(sessionId);
    appendChatTurn(this.db, { sessionId, role: "user", content: userMessage, tokensUsed: 0, ...(attached ? { trace: withTurnAttachments(attached) } : {}) });
    appendChatTurn(this.db, {
      sessionId,
      role: "assistant",
      content: reply,
      tokensUsed,
      ...(toolsUsed && toolsUsed.length > 0 ? { toolsUsed: [...toolsUsed] } : {}),
      ...(trace ? { trace } : {}),
      ...(by ? { provider: by.provider, model: by.model } : {}),
      ...(cost ? { costUsd: cost.usd, costKnown: cost.known } : {}),
      ...(runId ? { runId } : {}),
      ...(context ? { context } : {}),
      ...(split ? { inputTokens: split.inputTokens, outputTokens: split.outputTokens } : {}),
      ...(incomplete === true ? { incomplete: true } : {}),
    });
    updateSessionLastUsed(this.db, sessionId);
    // A failed run's text is not a reply: title from the user's message alone.
    this.maybeAutoName(sessionId, userMessage, trace?.outcome?.success === false ? "" : reply);
  }

  /**
   * Auto-name: a session still called "New Chat" gets an instant title from the
   * first message, then (best-effort, in the background) a model-written one.
   * On by default; `autoName: false` in the session config opts out. A name the
   * user set or edited is never touched.
   */
  private maybeAutoName(sessionId: string, userMessage: string, reply: string): void {
    const row = getChatSession(this.db, sessionId);
    if (!row || row.name !== DEFAULT_CHAT_NAME || row.agentConfig.autoName === false) return;
    const provisional = fallbackChatTitle(userMessage);
    if (provisional === DEFAULT_CHAT_NAME) return;
    renameChatSessionInDb(this.db, sessionId, provisional);
    void this.titler(userMessage, reply, normalizeCortexAgentConfig(row.agentConfig))
      .then((raw) => {
        const title = cleanChatTitle(raw);
        const current = getChatSession(this.db, sessionId);
        // Only upgrade our own provisional title — never overwrite a rename the user made meanwhile.
        if (title && current && current.name === provisional) renameChatSessionInDb(this.db, sessionId, title);
      })
      .catch(() => undefined);
  }

  /** Default titler: a tool-less one-shot agent on the session's own provider/model. */
  private async titleWithAgent(userMessage: string, reply: string, cfg: Record<string, unknown>): Promise<string> {
    const agent = await buildCortexAgent({
      agentName: "chat-titler",
      ...UTILITY_AGENT_PARAMS,
      provider: typeof cfg.provider === "string" ? cfg.provider : "anthropic",
      ...(typeof cfg.model === "string" && cfg.model.trim() ? { model: cfg.model.trim() } : {}),
      ...(typeof cfg.numCtx === "number" && cfg.numCtx > 0 ? { numCtx: cfg.numCtx } : {}),
      temperature: 0.2,
    });
    try {
      const result = await agent.run(
        utilityPrompt(
          reply.trim()
            ? `User: ${userMessage.slice(0, 600)}\n\nAssistant: ${reply.slice(0, 600)}`
            : `User: ${userMessage.slice(0, 600)}`,
          "Write a title of 3 to 6 words for the conversation above. Reply with the title only — no quotes, no punctuation at the end.",
        ),
        { origin: "cortex-utility" },
      );
      // A failed run yields "" so the provisional title stays.
      return utilityOutput(result);
    } finally {
      await agent.dispose();
    }
  }

  private async buildSession(
    sessionId: string,
    agentConfig: Record<string, unknown>,
    stableAgentId?: string,
  ): Promise<CachedChatSession> {
    const { params: built, warnings } = templateChatParams(this.buildChatAgentParams(sessionId, agentConfig, stableAgentId), sessionId, agentConfig);
    // URL docs are fetched once per session and reused across rebuilds; failures are recorded for the UI.
    const resolved = built.documents ? await this.documents.resolve(sessionId, built.documents) : undefined;
    const { documents: _unresolved, ...rest } = built;
    const params = resolved && resolved.length > 0 ? { ...rest, documents: resolved } : rest;
    const agent = await buildCortexAgent(params);
    // A pure read: the baseline advances only when a turn settles (`persistTurn`).
    const readEnv = () =>
      chatEnvironmentSnapshot(built, {
        agentControl: agentConfig.agentControl === true,
        goal: this.goalSource?.(sessionId) ?? null,
        todoUserEdits: this.env.userEdits(sessionId),
      });
    this.env.attach(sessionId, readEnv);
    const baseline = this.env.baselineOf(sessionId);
    const initialHistory = turnsToChatMessages(getChatTurns(this.db, sessionId));
    const session = agent.session({
      // Session default: every chat turn (chat/runStream) records run-started.origin = "cortex-chat".
      origin: "cortex-chat",
      persist: false,
      id: sessionId,
      mode: getChatSession(this.db, sessionId)?.mode ?? "execute", // stored with the session; a per-turn posture only overrides it
      environment: readEnv,
      environmentUpdates: agentConfig.environmentUpdates !== false,
      ...(baseline ? { initialEnvironment: baseline } : {}),
      ...(initialHistory.length > 0 ? { initialHistory } : {}),
      ...sessionStateSeedOf(this.db, sessionId), // a rebuilt session resumes the stored to-do list, plan findings and carried tools
    });
    const sink = await this.resolveIngestSink();
    const ingest = sink
      ? await attachChatIngest(agent, sink, { sessionId, ...(stableAgentId ? { stableAgentId } : {}) })
      : undefined;
    const { logs, unsubscribe: unRecorders } = await attachTurnRecorders(agent);
    // A `detach` gate or a `request_user_input` question without durable runs waits live
    // mid-turn: list and answer it (durable-approvals.ts).
    const unLive = waitsLive(params)
      ? durableApprovals.watchLive({ agentId: stableAgentId ?? sessionId, agent, chatSessionId: sessionId })
      : undefined;
    const unsubscribe = () => {
      unLive?.();
      ingest?.detach();
      unRecorders();
    };
    return { session, agent, unsubscribe, ...(ingest ? { ingest } : {}), ...logs, approvable: agent, variableWarnings: warnings };
  }

  private resolveIngestSink(): Promise<ChatIngestSink | undefined> {
    const layer = this.ingestLayer;
    if (!layer) return Promise.resolve(undefined);
    this.ingestSink ??= Effect.runPromise(CortexIngestService.pipe(Effect.provide(layer)));
    return this.ingestSink;
  }

  /**
   * Single source of truth for desk chat agent wiring (non-stream and SSE).
   * Keeps run-linked `taskContext` (`buildRunTaskContext`) aligned with `chatStream`.
   */
  private buildChatAgentParams(
    sessionId: string,
    agentConfig: Record<string, unknown>,
    stableAgentId: string | undefined,
  ): BuildCortexAgentParams {
    const provider = (agentConfig.provider as string | undefined) ?? "test";
    const autonomicsOnDemand = this.autonomicsTurn.has(sessionId, this.db);
    const control = composeChatControlExtensions({ sessionId, agentControl: agentConfig.agentControl === true, autonomicsOnDemand, turnState: this.autonomicsTurn, sessionControl: this.sessionControl, autonomicsControl: this.autonomicsControl, ...(typeof agentConfig.provider === "string" && agentConfig.provider.trim() ? { defaultProvider: agentConfig.provider.trim() } : {}), ...(typeof agentConfig.model === "string" && agentConfig.model.trim() ? { defaultModel: agentConfig.model.trim() } : {}), lazyMcp: { db: this.db, state: this.mcpLazy, agentConfig, onLoaded: () => { this.evictAfterTurn.add(sessionId); } } });
    const enableTools = autonomicsOnDemand || resolveEnableTools(agentConfig);

    const rawStrategy = typeof agentConfig.strategy === "string" ? agentConfig.strategy.trim() : "";
    const configuredStrategy =
      rawStrategy.length > 0 && VALID_REASONING_STRATEGIES.has(rawStrategy)
        ? rawStrategy
        : undefined;
    // Defaults mirror the UI's `defaultConfig()` (reactive, no verification pass,
    // no strategy switching): a chat turn must run what the config panel shows,
    // not a heavier stack. plan-execute-reflect + reflect + semantic verification
    // turned a one-tool question into a plan call, a judge pass and a verifier.
    const effectiveStrategy = enableTools ? configuredStrategy ?? "reactive" : configuredStrategy;

    const strategySwitchingExplicit =
      typeof agentConfig.strategySwitching === "boolean" ? agentConfig.strategySwitching : undefined;
    const runtimeVerificationExplicit =
      typeof agentConfig.runtimeVerification === "boolean" ? agentConfig.runtimeVerification : undefined;
    const verificationStepRaw =
      agentConfig.verificationStep === "reflect" || agentConfig.verificationStep === "none"
        ? (agentConfig.verificationStep as "reflect" | "none")
        : undefined;
    const effectiveVerificationStep = verificationStepRaw;

    // A configured persona is used when on and non-empty; none configured gets the tool-chat default.
    const chatPersona = parseCortexPersona(agentConfig.persona);
    const persona = chatPersona
      ? (personaToConfig(chatPersona) ? chatPersona : undefined)
      : enableTools ? { ...DEFAULT_TOOL_CHAT_PERSONA } : undefined;

    const contextSynthesisRaw = typeof agentConfig.contextSynthesis === "string"
      ? agentConfig.contextSynthesis.trim()
      : "";
    const contextSynthesis =
      contextSynthesisRaw === "auto" ||
      contextSynthesisRaw === "template" ||
      contextSynthesisRaw === "llm" ||
      contextSynthesisRaw === "none"
        ? contextSynthesisRaw
        : undefined;

    const guardrailsRaw =
      agentConfig.guardrails && typeof agentConfig.guardrails === "object" && !Array.isArray(agentConfig.guardrails)
        ? (agentConfig.guardrails as Record<string, unknown>)
        : undefined;
    const guardrails =
      guardrailsRaw && guardrailsRaw.enabled === true
        ? {
            enabled: true,
            ...(typeof guardrailsRaw.injection === "boolean" ? { injection: guardrailsRaw.injection } : {}),
            ...(typeof guardrailsRaw.pii === "boolean" ? { pii: guardrailsRaw.pii } : {}),
            ...(typeof guardrailsRaw.toxicity === "boolean" ? { toxicity: guardrailsRaw.toxicity } : {}),
            ...(Array.isArray(guardrailsRaw.customBlocklist) && guardrailsRaw.customBlocklist.length > 0
              ? { customBlocklist: guardrailsRaw.customBlocklist.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(typeof guardrailsRaw.injectionThreshold === "number"
              ? { injectionThreshold: guardrailsRaw.injectionThreshold }
              : {}),
            ...(typeof guardrailsRaw.piiThreshold === "number"
              ? { piiThreshold: guardrailsRaw.piiThreshold }
              : {}),
            ...(typeof guardrailsRaw.toxicityThreshold === "number"
              ? { toxicityThreshold: guardrailsRaw.toxicityThreshold }
              : {}),
          }
        : undefined;

    const runId =
      typeof agentConfig.runId === "string" && agentConfig.runId.trim().length > 0
        ? agentConfig.runId.trim()
        : undefined;

    const taskContext: Record<string, string> = {};
    if (runId) {
      const runCtx = buildRunTaskContext(this.db, runId);
      if (runCtx) Object.assign(taskContext, runCtx);
    }
    const userCtx = coerceTaskContextRecord(agentConfig.taskContext);
    if (userCtx) Object.assign(taskContext, userCtx);

    const posture = chatPostureParams(agentConfig, this.db, { activeMcpServerIds: this.mcpLazy.loadedIds(sessionId, this.db) });
    const mergedTools = enableTools ? mergeCortexAllowedTools(posture.mergedTools, undefined, {}) : [];

    const addl =
      typeof agentConfig.terminalShellAdditionalCommands === "string"
        ? agentConfig.terminalShellAdditionalCommands.trim()
        : "";
    const allowOnly =
      typeof agentConfig.terminalShellAllowedCommands === "string"
        ? agentConfig.terminalShellAllowedCommands.trim()
        : "";

    const rawScenario = agentConfig.testScenario;
    const customTestScenario =
      Array.isArray(rawScenario) && rawScenario.length > 0 ? (rawScenario as TestTurn[]) : undefined;

    const toolParams = chatToolParams(agentConfig, enableTools, posture.mcpConfigs);

    // Chat history already carries the conversation, and recalled cross-run memory
    // can override fresh tool use with stale conclusions — so memory is opt-in per chat.
    const memoryRaw =
      agentConfig.memory && typeof agentConfig.memory === "object" && !Array.isArray(agentConfig.memory)
        ? (agentConfig.memory as { working?: boolean; episodic?: boolean; semantic?: boolean })
        : undefined;
    const memory = memoryRaw
      ? {
          working: memoryRaw.working === true,
          episodic: memoryRaw.episodic === true,
          semantic: memoryRaw.semantic === true,
        }
      : { working: false, episodic: false, semantic: false };

    // Plan mode adds the `todo` meta-tool so the model records its plan (chat-meta-tools.ts).
    const metaTools = chatMetaTools(agentConfig.metaTools, getChatSession(this.db, sessionId)?.mode ?? "execute", enableTools);
    const observability =
      agentConfig.observability && typeof agentConfig.observability === "object" && !Array.isArray(agentConfig.observability)
        ? (agentConfig.observability as BuildCortexAgentParams["observability"])
        : undefined;
    const fallbacks =
      agentConfig.fallbacks && typeof agentConfig.fallbacks === "object" && !Array.isArray(agentConfig.fallbacks)
        ? (agentConfig.fallbacks as BuildCortexAgentParams["fallbacks"])
        : undefined;
    const retryPolicy =
      agentConfig.retryPolicy && typeof agentConfig.retryPolicy === "object" && !Array.isArray(agentConfig.retryPolicy)
        ? (agentConfig.retryPolicy as BuildCortexAgentParams["retryPolicy"])
        : undefined;
    const observabilityVerbosity =
      agentConfig.observabilityVerbosity === "off" ||
      agentConfig.observabilityVerbosity === "minimal" ||
      agentConfig.observabilityVerbosity === "normal" ||
      agentConfig.observabilityVerbosity === "verbose"
        ? agentConfig.observabilityVerbosity
        : undefined;

    const skills = resolveChatOrchestrationSkills(
      migrateChatSkillsConfig(parseCortexSkillsConfig(agentConfig.skills), { root: skillRootOf(agentConfig) }),
      { agentControl: agentConfig.agentControl === true, autonomicsOnDemand: this.autonomicsTurn.isAutonomicsActive(sessionId, this.db), attached: this.autonomicsControl !== undefined, deskPacks: this.autonomicsTurn.deskPacks(sessionId, this.db) },
    );

    const budgetRaw =
      agentConfig.budget && typeof agentConfig.budget === "object" && !Array.isArray(agentConfig.budget)
        ? (agentConfig.budget as { tokenLimit?: unknown; costLimit?: unknown })
        : undefined;
    const budgetTokenLimit =
      typeof budgetRaw?.tokenLimit === "number" && (budgetRaw.tokenLimit as number) > 0
        ? (budgetRaw.tokenLimit as number)
        : undefined;
    const budgetCostLimit =
      typeof budgetRaw?.costLimit === "number" && (budgetRaw.costLimit as number) > 0
        ? (budgetRaw.costLimit as number)
        : undefined;
    const budget = budgetTokenLimit !== undefined || budgetCostLimit !== undefined
      ? { ...(budgetTokenLimit !== undefined ? { tokenLimit: budgetTokenLimit } : {}), ...(budgetCostLimit !== undefined ? { costLimit: budgetCostLimit } : {}) }
      : undefined;

    const groundingRaw =
      agentConfig.grounding && typeof agentConfig.grounding === "object" && !Array.isArray(agentConfig.grounding)
        ? (agentConfig.grounding as { mode?: unknown; tolerance?: unknown })
        : undefined;
    const groundingMode = groundingRaw?.mode === "warn" || groundingRaw?.mode === "block" ? groundingRaw.mode : undefined;
    const grounding = groundingMode
      ? { mode: groundingMode, ...(typeof groundingRaw?.tolerance === "number" ? { tolerance: groundingRaw.tolerance as number } : {}) }
      : undefined;

    const fabricationGuard =
      agentConfig.fabricationGuard === "off" || agentConfig.fabricationGuard === "warn" || agentConfig.fabricationGuard === "block"
        ? (agentConfig.fabricationGuard as "off" | "warn" | "block")
        : undefined;

    const modelRoutingRaw =
      agentConfig.modelRouting && typeof agentConfig.modelRouting === "object" && !Array.isArray(agentConfig.modelRouting)
        ? (agentConfig.modelRouting as { enabled?: unknown; minTier?: unknown; tierModels?: unknown })
        : undefined;
    const modelRouting = modelRoutingRaw?.enabled === true
      ? {
          enabled: true,
          ...(typeof modelRoutingRaw.minTier === "string" ? { minTier: modelRoutingRaw.minTier as "haiku" | "sonnet" | "opus" } : {}),
          ...(modelRoutingRaw.tierModels && typeof modelRoutingRaw.tierModels === "object"
            ? { tierModels: modelRoutingRaw.tierModels as Partial<Record<"haiku" | "sonnet" | "opus", string>> }
            : {}),
        }
      : undefined;

    const outputSchema =
      agentConfig.outputSchema && typeof agentConfig.outputSchema === "object" && !Array.isArray(agentConfig.outputSchema)
        ? (agentConfig.outputSchema as Record<string, unknown>)
        : undefined;

    const harness =
      agentConfig.harness && typeof agentConfig.harness === "object" && !Array.isArray(agentConfig.harness)
        ? (agentConfig.harness as Record<string, unknown>)
        : undefined;

    const documents = parseDocumentSpecs(agentConfig.documents);

    const auditRationale = agentConfig.auditRationale === true ? true : undefined;
    const judgment = parseCortexJudgmentConfig(agentConfig.judgment);

    // Same keys the Lab run path forwards (runner-service): generic framework overrides and
    // durable execution / approval gate. Both arrive already normalised (normalizeCortexAgentConfig).
    const rawConfig =
      agentConfig.rawConfig && typeof agentConfig.rawConfig === "object" && !Array.isArray(agentConfig.rawConfig)
        ? (agentConfig.rawConfig as Record<string, unknown>)
        : undefined;
    // Durable runs are on unless the person turned them off (durable-default.ts), so Stop / Pause / a crash
    // leave a run Continue can resume. A tools-off chat has no tool calls to resume, so it builds none.
    const durableRuns = effectiveDurableRuns(agentConfig, { eligible: enableTools });
    // The approval gate guards tool calls: a tools-off chat calls none, so it gets none.
    const approvalPolicy = posture.approvalPolicy;
    const toolPolicy = posture.toolPolicy;
    // Workspace, extra directories and shell options are tool-layer settings: none for a tools-off chat.
    const toolLayer = chatToolLayerParams(agentConfig, enableTools);

    return {
      agentName: `chat-${sessionId.slice(0, 8)}`,
      provider,
      ...(stableAgentId ? { agentId: stableAgentId } : {}),
      memory,
      streaming: true,
      // Framework JSONL tracer so every chat turn has a real run trace (opt out: `traceRuns: false`).
      tracing: agentConfig.traceRuns === false ? false : { dir: traceDirs()[0]! },
      ...(typeof agentConfig.model === "string" && agentConfig.model.trim()
        ? { model: agentConfig.model.trim() }
        : {}),
      ...(() => {
        const base = typeof agentConfig.systemPrompt === "string" ? agentConfig.systemPrompt.trim() : "";
        const sp = control.systemLines.length > 0 ? [base, ...control.systemLines].filter(Boolean).join("\n\n") : base;
        return sp ? { systemPrompt: sp } : {};
      })(),
      ...(control.extraTools.length > 0 ? { extraTools: control.extraTools } : {}), ...(control.availableLazyServers ? { availableLazyServers: control.availableLazyServers } : {}),
      ...(typeof agentConfig.temperature === "number" ? { temperature: agentConfig.temperature } : {}),
      ...(typeof agentConfig.maxTokens === "number" && agentConfig.maxTokens > 0
        ? { maxTokens: agentConfig.maxTokens }
        : {}),
      ...(typeof agentConfig.numCtx === "number" && agentConfig.numCtx > 0
        ? { numCtx: agentConfig.numCtx }
        : {}),
      ...(typeof agentConfig.thinking === "boolean" ? { thinking: agentConfig.thinking } : {}),
      ...(enableTools ? { tools: mergedTools } : {}),
      // Strategy and iteration cap are reasoning settings, not tool settings: a tools-off
      // chat honours a configured value like the Lab and gateway paths do.
      ...(effectiveStrategy ? { strategy: effectiveStrategy } : {}),
      // Unified default when unset on a tool chat; explicit values (and rawConfig.execution.maxIterations)
      // always win. A tools-off chat with no value defers to cortexParamsToAgentConfig (which also applies
      // CORTEX_DEFAULT_MAX_ITERATIONS unless rawConfig sets one).
      ...(typeof agentConfig.maxIterations === "number" && agentConfig.maxIterations > 0
        ? { maxIterations: agentConfig.maxIterations }
        : enableTools
          ? { maxIterations: CHAT_DEFAULT_MAX_ITERATIONS }
          : {}),
      ...toolParams,
      ...(effectiveVerificationStep ? { verificationStep: effectiveVerificationStep } : {}),
      ...(strategySwitchingExplicit === true ? { strategySwitching: true } : {}),
      ...(runtimeVerificationExplicit === true ? { runtimeVerification: true } : {}),
      ...(contextSynthesis ? { contextSynthesis } : {}),
      ...(guardrails ? { guardrails } : {}),
      ...(persona ? { persona } : {}),
      ...(metaTools ? { metaTools } : {}),
      ...(observability ? { observability } : {}),
      ...(fallbacks ? { fallbacks } : {}),
      ...(retryPolicy ? { retryPolicy } : {}),
      ...(observabilityVerbosity ? { observabilityVerbosity } : {}),
      skills,
      ...(budget ? { budget } : {}),
      ...(grounding ? { grounding } : {}),
      ...(fabricationGuard ? { fabricationGuard } : {}),
      ...(modelRouting ? { modelRouting } : {}),
      ...(outputSchema ? { outputSchema } : {}),
      ...(outputSchema && (agentConfig.outputSchemaOnParseFail === "degrade" || agentConfig.outputSchemaOnParseFail === "throw")
        ? { outputSchemaOnParseFail: agentConfig.outputSchemaOnParseFail }
        : {}),
      ...(harness ? { harness } : {}),
      ...(documents ? { documents } : {}),
      ...(auditRationale ? { auditRationale: true } : {}),
      ...(judgment ? { judgment } : {}),
      // A chat is interactive: the agent may ask a question mid-turn and the turn waits for the
      // answer inline (live `request_user_input`). Cortex default; `rawConfig.userInteraction: false`
      // (Lab Execution · "Ask me questions") turns it off, `{ timeoutMs }` bounds the wait.
      rawConfig: {
        userInteraction: true,
        ...rawConfig,
        ...(posture.disclosure
          ? { tools: { ...(rawConfig?.tools && typeof rawConfig.tools === "object" ? (rawConfig.tools as Record<string, unknown>) : {}), disclosure: posture.disclosure } }
          : {}),
      },
      ...(durableRuns ? { durableRuns } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}),
      ...(toolPolicy ? { toolPolicy } : {}),
      ...toolLayer,
      ...(typeof agentConfig.minIterations === "number" && agentConfig.minIterations > 0
        ? { minIterations: agentConfig.minIterations }
        : {}),
      ...(agentConfig.healthCheck === true ? { healthCheck: true as const } : {}),
      ...(typeof agentConfig.timeout === "number" && agentConfig.timeout > 0
        ? { timeout: agentConfig.timeout }
        : {}),
      // Host shell is a tool: a tools-off chat must never get shell-execute (or a tool layer).
      ...(enableTools && agentConfig.terminalTools === true ? { terminalTools: true as const } : {}),
      // Forward shell CLI config whenever tools are on and the session stored values — do not
      // gate on `shellInToolPick` alone so `buildCortexAgent` can still apply `terminalShell*`
      // when `hasShellTerminalConfig` forces `shellRequested` (see build-cortex-agent).
      ...(enableTools && addl.length > 0 ? { terminalShellAdditionalCommands: addl } : {}),
      ...(enableTools && allowOnly.length > 0 ? { terminalShellAllowedCommands: allowOnly } : {}),
      ...(Object.keys(taskContext).length > 0 ? { taskContext } : {}),
      ...(customTestScenario && provider === "test"
        ? { testScenario: customTestScenario }
        : provider === "test"
          ? { testScenario: [{ text: "Cortex chat test reply." }] }
          : {}),
    } as BuildCortexAgentParams;
  }
}
