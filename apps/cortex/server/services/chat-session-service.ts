import { ChatEnvironment, chatEnvironmentSnapshot, type TodoSource } from "./chat-environment.js";
import { applyChatMode, modeSwitchNeedsRebuild } from "./chat-session-mode.js";
import { ChatSessionPlans } from "./chat-session-plan.js";
import { sessionStateSeedOf } from "./chat-session-state.js";
import { SessionDocumentCache, type DocumentFetcher, type DocumentIngestFailure } from "./chat-document-cache.js";
import type { Database } from "bun:sqlite";
import { ToolService } from "@reactive-agents/tools";
import { emitErrorSwallowed, errorTag, generateTaskId, type RunPosture } from "@reactive-agents/core";
import type { AgentResult, GoalRunEventSlice, TaskInput } from "@reactive-agents/runtime";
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
  renameSession as renameChatSessionInDb,
  updateSessionAgentConfig,
  type ChatSessionRow,
  type ChatTurnRow,
  getChatTodo,
  setChatTodo,
  type StoredTodoItem,
} from "../db/chat-queries.js";
import { normalizeCortexAgentConfig, producedBy } from "./cortex-agent-config.js";
import { attachTurnRecorders } from "./chat-turn-recorders.js";
import type { ChatStreamEvent } from "./chat-detached-turn.js";
import type { AttachmentMeta } from "@reactive-agents/ui-core";
import type { StoredCompaction, StoredTurnTrace } from "./chat-turn-trace.js";
import { Effect, type Layer } from "effect";
import { cortexLog } from "../cortex-log.js";
import { buildCortexAgent, type BuildCortexAgentParams } from "./build-cortex-agent.js";
import { durableApprovals } from "./durable-approvals.js";
import { attachChatIngest, type ChatIngestSink } from "./chat-ingest.js";
import { CortexIngestService } from "./ingest-service.js";
import { applyDefaultChatPosture, resolveToolPosture, templateChatParams } from "./chat-tool-params.js";
import { savedRunDefaults } from "./run-defaults.js";
import { shellLeaseForBuild,type RunShellCredentials } from "./run-shell-lease.js";
import { completedTurnCostOf } from "./chat-turn-cost.js";
import { ChatTurnStops } from "./chat-turn-stop.js";
import { CortexTurnPinState } from "./cortex-chat-extensions.js";
import type { CortexOpDeps } from "../ops/types.js";
import {
  McpLazyTurnState,
  hydrateMcpServerLive,
  makeLazyMcpLiveTracker,
  registerLazyMcpServersLive,
  type HydrateMcpServerResult,
  type LazyMcpLiveStatus,
} from "./mcp-lazy-loader.js";
import { McpSchemaLruTracker, evictIdleMcpServersLive } from "./mcp-schema-lru.js";
import { maybeAutoCompactBeforeTurn } from "./auto-compact.js";
import { preHydrateMatchedMcpServers } from "./mcp-pre-hydrate.js";
import type { SessionControlPort } from "./chat-proposal-service.js";
import { ChatApprovals, type ApprovableAgent, type ChatPendingApproval, type ChatPendingInteraction } from "./chat-approvals.js";
import { ChatResume, chatDurableSource, type ResumableAgent } from "./chat-resume.js";
import { endTurnBeforeDispose } from "./chat-run-control.js";
import { ChatPlanRun, todoWithStatuses, type PlanRunnableAgent } from "./chat-plan-run.js";
import { validateTodo } from "./chat-todo-validation.js";
import { buildChatAgentParams, CHAT_DEFAULT_MAX_ITERATIONS } from "./chat-agent-params.js";
import {
  ChatApprovalPendingError,
  ChatSessionBusyError,
  disposeCachedSession,
  executeChatStream,
  executeChatTurn,
  runUtilitySummarizeAgent,
  runUtilityTitleAgent,
  turnsToChatMessages,
  type CachedChatSession,
  type ChatTurnExecutorDeps,
  type CortexChatResult,
  type PersistTurnFn,
} from "./chat-turn-executor.js";
import {
  ensureSessionScratchDir,
  removeSessionScratchDir,
  resolveScratchBaseDir,
  withSessionScratchWorkspace,
} from "./session-scratch-dir.js";
import {
  clearChatSession,
  compactChatSession,
  editChatSummary,
  forkChatSession,
  persistChatTurn,
  rewindChatSession,
  type ChatSessionLifecycleDeps,
} from "./chat-session-lifecycle.js";
import {
  CortexDurableChatStore, bindAgentToDurableSession,
  type SessionCacheTelemetry, type SessionEntry, type SessionSnapshot, type SessionSnapshotPatch,
} from "./chat-durable-session.js";

export {
  CHAT_DEFAULT_MAX_ITERATIONS,
  ChatApprovalPendingError,
  ChatSessionBusyError,
  disposeCachedSession,
  turnsToChatMessages,
  type CachedChatSession,
  type CortexChatResult,
};

/** Default cap on live cached chat agents (each can hold MCP containers + a memory DB). */
const DEFAULT_MAX_CACHED_SESSIONS = 8;

function resolveMaxCachedSessions(): number {
  const n = Number(process.env.CORTEX_CHAT_MAX_SESSIONS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_CACHED_SESSIONS;
}

export class ChatSessionService {
  private readonly db: Database;
  private readonly scratchBaseDir: string;
  /** Tracks sessions that were assigned a per-session scratch workspace, for lazy re-creation on resumed turns. */
  private readonly scratchSessions = new Set<string>();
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
  /** Sessions with a turn in flight (concurrent turns would interleave engine history), and when each releases. */
  private readonly inFlight = new Map<string, Promise<void>>();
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

  /** Runs the session's plan in a framework strategy (see `chat-plan-run.ts`). */
  readonly planRun: ChatPlanRun;
  /** Turns paused on a durable approval gate: listing, approve / deny / dismiss (see `chat-approvals.ts`). */
  readonly approvals: ChatApprovals;
  /** Loop-stopped runs of a session: listing and Continue (see `chat-resume.ts`). */
  readonly resume: ChatResume;
  /** The session's plan: read, and edit through `session.setPlan` (chat-session-plan.ts). */
  readonly plans: ChatSessionPlans;

  /** Environment baseline + user to-do edit counters; survives engine eviction so a rebuild still diffs. */
  private readonly env = new ChatEnvironment();
  /** Attachment metadata of the turn in flight per session, stored on its user row (chat-attachments.ts). */
  private readonly turnAttachments = new Map<string, readonly AttachmentMeta[]>();
  private goalSource: ((sessionId: string) => { status: string; objective?: string } | null) | undefined;
  /** Proposal port behind the `session-control` tool; set once at startup (the proposal service needs this service, so it cannot be a constructor arg). */
  private sessionControl: SessionControlPort | undefined;
  private cortexOps: CortexOpDeps | undefined;
  private shellCredentials: RunShellCredentials | undefined;
  private readonly cortexTurnPins = new CortexTurnPinState();
  private readonly mcpLazy = new McpLazyTurnState();
  private readonly mcpLru = new McpSchemaLruTracker();
  /** Durable ChatSession DAG & sticky SessionSnapshot store on the existing Cortex DB (zero second DB). */
  readonly durable: CortexDurableChatStore;

  constructor(
    db: Database,
    opts?: {
      readonly maxCachedSessions?: number;
      /** Same ingest layer Lab and gateway runs use; chat agents (and their sub-agents) feed it in-process. */
      readonly ingestLayer?: Layer.Layer<CortexIngestService>;
      /** Deprecated: retained for caller compatibility (scratch workspaces default to `<realTmpdir>/rax-scratch`). */
      readonly dataDir?: string;
      /** Optional override for the per-session scratch workspace root (defaults to `<realTmpdir>/rax-scratch`). */
      readonly scratchBaseDir?: string;
      /** Document fetch seam for tests; defaults to the runtime's SSRF-guarded fetch. */
      readonly fetchDocument?: DocumentFetcher;
      readonly title?: (userMessage: string, reply: string, cfg: Record<string, unknown>) => Promise<string>;
      readonly summarize?: (turns: ReadonlyArray<{ role: string; content: string }>, cfg: Record<string, unknown>) => Promise<string>;
    },
  ) {
    this.db = db;
    this.durable = new CortexDurableChatStore(db);
    this.scratchBaseDir = resolveScratchBaseDir(opts?.scratchBaseDir);
    this.ingestLayer = opts?.ingestLayer;
    this.documents = new SessionDocumentCache(opts?.fetchDocument);
    this.titler = opts?.title ?? runUtilityTitleAgent;
    this.summarizer = opts?.summarize ?? runUtilitySummarizeAgent;
    this.maxCachedSessions = opts?.maxCachedSessions ?? resolveMaxCachedSessions();
    // One exchange writer for both durable rails: an approved / answered run (chat-approvals.ts) and a
    // Continued loop-stopped run (chat-resume.ts), with the run's tokens, cost, run id and failed outcome.
    const persistExchange = (
      id: string,
      userMessage: string,
      reply: string,
      result: AgentResult | undefined,
      toolsUsed: readonly string[],
      trace?: StoredTurnTrace,
    ): void => {
      const row = getChatSession(this.db, id);
      const by = row ? producedBy(normalizeCortexAgentConfig(row.agentConfig)) : undefined;
      const split = result ? { inputTokens: result.metadata.inputTokens, outputTokens: result.metadata.outputTokens } : undefined;
      this.sessions.get(id)?.ingest?.storeReceipt(result); // a resumed run's receipt (run-receipt.ts)
      this.persistTurn(
        id,
        userMessage,
        reply,
        result?.metadata.tokensUsed ?? 0,
        toolsUsed,
        trace,
        by,
        result ? completedTurnCostOf(result.metadata, undefined) : undefined,
        result?.taskId,
        undefined,
        split,
      );
    };
    // What every durable rail takes the same way: the turn guard, the session's agent, the exchange writer, eviction.
    const rail = {
      acquireTurn: (id: string) => this.acquireTurn(id),
      agentFor: (id: string) => this.approvableAgentFor(id),
      persistExchange,
      evict: (id: string) => this.evictSession(id),
      strategyStepsOf: (id: string) => this.sessions.get(id)?.strategySteps,
    };
    this.approvals = new ChatApprovals(db, { ...rail, agentIdFor: (id) => getChatSession(this.db, id)?.stableAgentId });
    // Continue lists loop-stopped runs from the durable store (the builder's Durable runs setting).
    this.resume = new ChatResume({
      ...rail,
      durableSourceOf: (id) => chatDurableSource(getChatSession(this.db, id)),
      liveAgentOf: (id) => this.sessions.get(id)?.approvable,
    });
    this.plans = new ChatSessionPlans(db, {
      live: this.sessions,
      acquireTurn: (id) => this.acquireTurn(id),
      build: (id, cfg, stable) => this.getOrBuildSession(id, normalizeCortexAgentConfig(cfg), stable),
    });
    // Run the saved plan in a framework strategy (chat-plan-run.ts); the statuses it ends with go back onto the stored rows.
    this.planRun = new ChatPlanRun({
      ...rail,
      planOf: (id) => this.plans.read(id),
      historyOf: (id) => turnsToChatMessages(getChatTurns(this.db, id)),
      recordStatuses: (id, plan) => setChatTodo(this.db, id, todoWithStatuses(getChatTodo(this.db, id), plan)),
    });
  }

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
    await Promise.all([...this.inFlight].map(([id, turn]) => endTurnBeforeDispose(this, id, turn)));
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(entries.map(disposeCachedSession));
  }

  /** Goal-status port for environment notices; set once at startup (the goal service needs this service). */
  attachGoalSource(source: (sessionId: string) => { status: string; objective?: string } | null): void {
    this.goalSource = source;
  }

  attachSessionControl(port: SessionControlPort): void { this.sessionControl = port; }
  attachCortexOps(deps: CortexOpDeps): void { this.cortexOps = deps; }
  /** Run-token source for the chat shell (`run-shell-lease.ts`); set once at startup, after the ops API exists. */
  attachRunShellCredentials(credentials: RunShellCredentials): void { this.shellCredentials = credentials; }
  connectedMcpSummary(): { readonly servers: number; readonly tools: number } { return this.mcpLazy.connectedSummary(this.db); }

  private prepareCortexPins(id: string, cfg: Record<string, unknown>, pins?: readonly string[]): Promise<boolean> {
    return this.cortexTurnPins.prepare(id, cfg, {
      pins,
      attached: this.cortexOps !== undefined,
      evict: () => this.evictSession(id),
    });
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
    let released: () => void = () => {};
    this.inFlight.set(sessionId, new Promise((resolve) => (released = resolve)));
    return () => {
      this.inFlight.delete(sessionId);
      released();
      // A config PATCH during the turn deferred its eviction (updateSessionConfig): rebuild now.
      if (this.evictAfterTurn.delete(sessionId)) {
        void this.evictSession(sessionId).catch((e: unknown) =>
          cortexLog("warn", "chat", "deferred session eviction failed", { sessionId, error: String(e) }),
        );
      }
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
      if (this.scratchSessions.has(sessionId)) {
        ensureSessionScratchDir(this.scratchBaseDir, sessionId);
      }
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
    const normalizedAgentConfig = applyDefaultChatPosture(normalizeCortexAgentConfig(opts.agentConfig), savedRunDefaults(this.db).toolPosture);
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
    /** Sticky durable session state (activated skills, hydrated MCP servers, grants, children, suspended goal). */
    sessionSnapshot: SessionSnapshot;
    /** Aggregated prompt-cache telemetry across this session's assistant turns. */
    cacheTelemetry: SessionCacheTelemetry;
  }) | null {
    const session = getChatSession(this.db, sessionId);
    if (!session) return null;
    const turns = getChatTurns(this.db, sessionId);
    return {
      ...session,
      turns,
      totals: getChatSessionTotals(this.db, sessionId),
      todo: getChatTodo(this.db, sessionId),
      documentFailures: this.documents.failures(sessionId),
      variableWarnings: this.sessions.get(sessionId)?.variableWarnings ?? [],
      pendingApprovals: this.approvals.list(sessionId),
      pendingInteractions: this.approvals.listInteractions(sessionId),
      sessionSnapshot: this.durable.getSnapshot(sessionId),
      cacheTelemetry: this.durable.getCacheTelemetry(sessionId),
    };
  }

  /** Durable DAG entries, sticky snapshot, and prompt-cache telemetry delegates. */
  getSessionEntries(sessionId: string): readonly SessionEntry[] { return this.durable.getEntries(sessionId); }
  getSessionSnapshot(sessionId: string): SessionSnapshot { return this.durable.getSnapshot(sessionId); }
  updateSessionSnapshot(sessionId: string, patch: SessionSnapshotPatch): SessionSnapshot { return this.durable.updateSnapshot(sessionId, patch); }
  getCacheTelemetry(sessionId: string): SessionCacheTelemetry { return this.durable.getCacheTelemetry(sessionId); }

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

  private lifecycleDeps(): ChatSessionLifecycleDeps {
    return {
      db: this.db,
      env: this.env,
      approvals: this.approvals,
      sessions: this.sessions,
      turnAttachments: this.turnAttachments,
      summarizer: this.summarizer,
      titler: this.titler,
      mutateHistory: (id, fn) => this.mutateHistory(id, fn),
      durableStore: this.durable,
    };
  }

  private executorDeps(): ChatTurnExecutorDeps {
    return {
      db: this.db,
      approvals: this.approvals,
      turnStops: this.turnStops,
      turnAttachments: this.turnAttachments,
      acquireTurn: (id) => this.acquireTurn(id),
      prepareCortexPins: (id, cfg, pins) => this.prepareCortexPins(id, cfg, pins),
      getOrBuildSession: (id, cfg, stable) => this.getOrBuildSession(id, cfg, stable),
      persistTurn: (...args) => this.persistTurn(...args),
      durableStore: this.durable,
      maybeAutoCompact: (id, cfg) =>
        maybeAutoCompactBeforeTurn({
          db: this.db,
          sessionId: id,
          cfg,
          runCompact: () => compactChatSession(this.lifecycleDeps(), id, { keepLast: 0 }),
        }),
    };
  }

  /** Replace a compaction summary with the user's own wording. */
  editSummary(sessionId: string, turnId: number, content: string): Promise<void> {
    return editChatSummary(this.lifecycleDeps(), sessionId, turnId, content);
  }

  /** Delete the exchange containing `turnId` and everything after it. Returns the removed user message (for edit / rerun). */
  rewind(sessionId: string, turnId: number): Promise<{ removed: number; userMessage: string }> {
    return rewindChatSession(this.lifecycleDeps(), sessionId, turnId);
  }

  /** Clear the conversation (keeps the session + config) and rotate the agent identity. */
  clear(sessionId: string): Promise<{ removed: number }> {
    return clearChatSession(this.lifecycleDeps(), sessionId);
  }

  /** Fork into a NEW session (same config, fresh agent identity) carrying history up to `fromEntryId` or `atTurnId`. */
  fork(sessionId: string, opts: { atTurnId?: number; fromEntryId?: string; name?: string } = {}): Promise<string> {
    return forkChatSession(this.db, sessionId, opts, this.durable);
  }

  /** Compact: summarise everything before the last `keepLast` exchanges (default 0) into one summary exchange. */
  compact(
    sessionId: string,
    opts: { keepLast?: number } = {},
  ): Promise<{ collapsed: number; compacted: number; summary: string; context?: StoredContext; compaction?: StoredCompaction }> {
    return compactChatSession(this.lifecycleDeps(), sessionId, opts);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const turn = this.inFlight.get(sessionId);
    if (turn) await endTurnBeforeDispose(this, sessionId, turn);
    await this.approvals.forgetSession(sessionId);
    const evicted = this.sessions.get(sessionId);
    if (evicted) {
      await disposeCachedSession(evicted);
      this.sessions.delete(sessionId);
    }
    this.documents.clear(sessionId);
    this.env.forget(sessionId);
    this.cortexTurnPins.forget(sessionId);
    this.mcpLru.forget(sessionId);
    this.mcpLazy.forget(sessionId);
    this.durable.delete(sessionId);
    this.scratchSessions.delete(sessionId);
    const deleted = deleteChatSession(this.db, sessionId);
    removeSessionScratchDir(this.scratchBaseDir, sessionId);
    return deleted;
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
    // During a turn (or an in-progress build) the running agent must survive (the change applies to the NEXT turn):
    // mark it and evict when the turn releases.
    if (this.inFlight.has(sessionId) || this.building.has(sessionId)) {
      this.evictAfterTurn.add(sessionId);
      return;
    }
    await this.evictSession(sessionId);
  }

  async chat(sessionId: string, message: string, opts: { readonly posture?: RunPosture } = {}): Promise<CortexChatResult> {
    const row = getChatSession(this.db, sessionId);
    if (!row) throw new Error(`Chat session ${sessionId} not found`);
    return executeChatTurn(this.executorDeps(), sessionId, normalizeCortexAgentConfig(row.agentConfig), row.stableAgentId, message, opts);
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
    yield* executeChatStream(
      this.executorDeps(),
      sessionId,
      normalizeCortexAgentConfig(row.agentConfig),
      row.stableAgentId,
      message,
      signal,
      posture,
      opts,
    );
  }

  /** Return currently connected MCP server names across active chat sessions. */
  connectedMcpServerNames(): ReadonlySet<string> {
    return this.mcpLazy.connectedServerNames(this.db);
  }

  /** Stop the session's streamed turn as the user. `false` when no turn is in flight. */
  stopTurn(sessionId: string, kind?: "pause" | "stop"): boolean {
    return this.turnStops.stop(sessionId, kind);
  }

  /** Persist one completed user/assistant exchange and bump the session's last-used stamp. */
  private persistTurn(...args: Parameters<PersistTurnFn>): void {
    persistChatTurn(this.lifecycleDeps(), ...args);
  }

  private async buildSession(
    sessionId: string,
    agentConfig: Record<string, unknown>,
    stableAgentId?: string,
  ): Promise<CachedChatSession> {
    const liveMcp = makeLazyMcpLiveTracker(this.mcpLazy.loadedIds(sessionId, this.db));
    const hydrateRef: { current?: (serverId: string) => Promise<HydrateMcpServerResult> } = {};
    const { params: built, warnings } = templateChatParams(
      this.buildChatAgentParams(sessionId, agentConfig, stableAgentId, {
        hydrateMcpServer: (serverId) =>
          hydrateRef.current
            ? hydrateRef.current(serverId)
            : Promise.resolve({ ok: false, error: "agent runtime not ready yet" }),
        onMcpHydrationStatus: liveMcp.onStatus,
        mcpLiveStatus: liveMcp.status,
      }),
      sessionId,
      agentConfig,
    );
    // URL docs are fetched once per session and reused across rebuilds; failures are recorded for the UI.
    const resolved = built.documents ? await this.documents.resolve(sessionId, built.documents) : undefined;
    const { documents: _unresolved, ...rest } = built;
    const baseParams = resolved && resolved.length > 0 ? { ...rest, documents: resolved } : rest;
    // Unattached tool sessions share one isolated scratch root across file-*, code-execute, and shell-execute.
    // Never persisted into chat_sessions.agent_config so the UI stays honest.
    const { params, scratchDir } = withSessionScratchWorkspace(baseParams, this.scratchBaseDir, sessionId);
    if (scratchDir !== undefined) this.scratchSessions.add(sessionId);
    else this.scratchSessions.delete(sessionId);
    // The shell's run token: minted per turn (chat-turn-executor), revoked when the turn ends or the session is disposed.
    const shellLease = shellLeaseForBuild(this.shellCredentials, params, {
      runKey: `chat:${sessionId}`,
      posture: resolveToolPosture(agentConfig),
    });
    const agent = await buildCortexAgent({
      ...params,
      processOwner: { sessionId, ...(stableAgentId ? { botId: stableAgentId } : {}) },
      ...(shellLease ? { terminalShellEnv: shellLease.env } : {}),
    });
    hydrateRef.current = async (serverId) => {
      const res = await hydrateMcpServerLive(this.db, serverId, (eff) =>
        agent.runtime.runPromise(eff as Effect.Effect<never, never, never>),
      );
      if (res.ok) {
        liveMcp.connectedNames.add(res.serverName);
        this.mcpLru.touch(sessionId, serverId);
        this.durable.recordHydratedMcp(sessionId, { serverId, serverName: res.serverName, hydratedAt: Date.now(), toolCount: res.tools.length });
      }
      return res;
    };
    // Cold `<server>/<tool>` calls connect in one hop (framework lazy hydrator). Servers already
    // connected at build (explicit ids, restored loads) are skipped; everything registered here is
    // tracked in `connectedNames`, so `unsubscribe` disconnects any that auto-connected.
    const explicitIds = Array.isArray(agentConfig.mcpServerIds)
      ? agentConfig.mcpServerIds.filter((id): id is string => typeof id === "string")
      : [];
    const lazyRegistered = await registerLazyMcpServersLive(
      this.db,
      resolveToolPosture(agentConfig),
      new Set([...liveMcp.mounted, ...explicitIds]),
      (eff) => agent.runtime.runPromise(eff as Effect.Effect<never, never, never>),
    );
    const lazyRegisteredNames = new Set(lazyRegistered);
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
    const durable = await bindAgentToDurableSession(this.durable, sessionId, agent, {
      staticSystemPrompt: typeof agentConfig.systemPrompt === "string" ? agentConfig.systemPrompt : "",
      ...(typeof agentConfig.numCtx === "number" ? { numCtx: agentConfig.numCtx } : {}),
    });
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
    // A `detach` gate or a `request_user_input` question without durable runs, and a sub-agent's
    // gate always, waits live mid-turn: list and answer it (durable-approvals.ts).
    const unLive = durableApprovals.watchLiveWaits(params, { agentId: stableAgentId ?? sessionId, agent, chatSessionId: sessionId });
    const unsubscribe = () => {
      durable.detach();
      shellLease?.end();
      unLive();
      ingest?.detach();
      unRecorders();
      const disconnectNames = new Set([...liveMcp.connectedNames, ...lazyRegisteredNames]);
      if (disconnectNames.size > 0) {
        const names = [...disconnectNames];
        liveMcp.connectedNames.clear();
        lazyRegisteredNames.clear();
        void agent.runtime.runPromise(
          Effect.flatMap(ToolService, (ts) =>
            Effect.forEach(names, (name) =>
              ts.disconnectMCPServer(name).pipe(
                Effect.catchAll((err) =>
                  emitErrorSwallowed({ site: "cortex/server/services/chat-session-service.ts:mcp-disconnect", tag: errorTag(err) }),
                ),
              ),
            ),
          ),
        ).catch(() => {});
      }
    };
    const explicitDiscover =
      (agentConfig.rawConfig as { tools?: { disclosure?: unknown } } | undefined)?.tools?.disclosure === "discover";
    const preHydrateMcpForTurn = async (message: string): Promise<readonly string[]> => {
      if (!hydrateRef.current || explicitDiscover) return [];
      const res = await preHydrateMatchedMcpServers({
        db: this.db,
        sessionId,
        task: message,
        state: this.mcpLazy,
        loadedServerIds: liveMcp.mounted,
        hydrateServer: hydrateRef.current,
        onHydrationStatus: liveMcp.onStatus,
      });
      return res.tools;
    };
    const pinnedMcpIds = new Set(explicitIds);
    const evictIdleMcpAfterTurn = async (toolsUsed: readonly string[] | undefined): Promise<readonly string[]> => {
      const loaded = this.mcpLazy.loadedIds(sessionId, this.db);
      this.mcpLru.recordTurn(sessionId, toolsUsed, this.db, loaded);
      const idleIds = this.mcpLru.selectIdleEvictions(sessionId, loaded, { pinnedServerIds: pinnedMcpIds });
      if (idleIds.length === 0) return [];
      const evicted = await evictIdleMcpServersLive({
        db: this.db, sessionId, serverIds: idleIds, lazyState: this.mcpLazy, lru: this.mcpLru,
        mountedServerIds: liveMcp.mounted, runOnRuntime: (eff) => agent.runtime.runPromise(eff as Effect.Effect<never, never, never>),
      });
      this.durable.removeEvictedMcp(sessionId, evicted);
      return evicted;
    };
    return { session, agent, durable, unsubscribe, ...(shellLease ? { shellLease } : {}), ...(ingest ? { ingest } : {}), ...logs, approvable: agent, variableWarnings: warnings, preHydrateMcpForTurn, evictIdleMcpAfterTurn };
  }

  private resolveIngestSink(): Promise<ChatIngestSink | undefined> {
    const layer = this.ingestLayer;
    if (!layer) return Promise.resolve(undefined);
    this.ingestSink ??= Effect.runPromise(CortexIngestService.pipe(Effect.provide(layer)));
    return this.ingestSink;
  }

  private summarizeWithAgent(turns: ReadonlyArray<{ role: string; content: string }>, cfg: Record<string, unknown>): Promise<string> {
    return runUtilitySummarizeAgent(turns, cfg);
  }

  private titleWithAgent(userMessage: string, reply: string, cfg: Record<string, unknown>): Promise<string> {
    return runUtilityTitleAgent(userMessage, reply, cfg);
  }

  private buildChatAgentParams(
    sessionId: string,
    agentConfig: Record<string, unknown>,
    stableAgentId: string | undefined,
    liveMcp?: {
      readonly hydrateMcpServer: (serverId: string) => Promise<HydrateMcpServerResult>;
      readonly onMcpHydrationStatus: (serverId: string, status: "pending" | "mounted" | "failed", error?: string) => void;
      readonly mcpLiveStatus: LazyMcpLiveStatus;
    },
  ): BuildCortexAgentParams {
    return buildChatAgentParams({
      db: this.db,
      sessionId,
      agentConfig,
      stableAgentId,
      cortexTurnPins: this.cortexTurnPins,
      mcpLazy: this.mcpLazy,
      sessionControl: this.sessionControl,
      cortexOps: this.cortexOps,
      onLazyMcpLoaded: () => { this.evictAfterTurn.add(sessionId); },
      ...(liveMcp ?? {}),
    });
  }
}
