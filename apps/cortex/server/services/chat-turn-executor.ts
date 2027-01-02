/**
 * Chat turn execution (non-stream and SSE streaming), cached session types,
 * history conversion, and one-shot utility agents (titler / compactor).
 */
import { Effect, Option } from "effect";
import { EMPTY_COST_SUM, type RunPosture } from "@reactive-agents/core";
import { LLMService, type CompletionRequest } from "@reactive-agents/llm-provider";
import type {
  AgentSession,
  AgentStreamEvent,
  ChatMessage,
  ChatOptions,
  GoalRunEventSlice,
  TaskInput,
} from "@reactive-agents/runtime";
import { detectToolCallShape } from "@reactive-agents/tools";
import type { AttachmentMeta } from "@reactive-agents/ui-core";
import type { CortexDb } from "../db/toolset-queries.js";
import type { ChatTurnRow, StoredContext } from "../db/chat-queries.js";
import { durableApprovals } from "./durable-approvals.js";
import { producedBy } from "./cortex-agent-config.js";
import { buildCortexAgent } from "./build-cortex-agent.js";
import { UTILITY_AGENT_PARAMS, UTILITY_TITLE_MAX_TOKENS, utilityOutput, utilityPrompt } from "./utility-agent.js";
import { compactionPrompt } from "./compaction-summary.js";
import { withStartedArgs, type ChatIngestHandle } from "./chat-ingest.js";
import type { TurnAssessmentRecorder } from "./turn-assessments.js";
import type { RunErrorLog } from "./chat-run-errors.js";
import { withTurnRecall, type RecallActivityLog } from "./chat-turn-recall.js";
import { turnSkillPinsOf, turnSkillsOption, withTurnSkills, type SkillActivityLog } from "./chat-turn-skills.js";
import type { StrategyStepLog } from "./strategy-steps.js";
import type { ChatStreamEvent } from "./chat-detached-turn.js";
import { turnEvidenceOf, type TurnEvidence } from "./chat-turn-evidence.js";
import { mergeTurnContext, storedContextOfPressure, withDerivedContext } from "./chat-context-fallback.js";
import { resolveEnableTools, resolveToolPosture } from "./chat-tool-params.js";
import { toolPostureRunOption } from "./tool-posture.js";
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
  withTurnGroundedIds,
  withTurnOutcome,
  type StoredTurnOutcome,
  type StoredTurnTrace,
} from "./chat-turn-trace.js";
import {
  StreamDurableTurnCollector,
  recordNonStreamDurableTurn,
  recordPausedGateGoal,
  recordStreamDurableTurn,
  type CortexDurableChatStore,
  type CortexDurableSessionBinding,
} from "./chat-durable-session.js";
import type { ChatTurnStops } from "./chat-turn-stop.js";
import { cancelReasonOf } from "./chat-turn-stop.js";
import { syncChatSubAgentStreamEvent } from "./bot-worker-runtime-bridge.js";
import { CORTEX_SKILL_NAME } from "../ops/cortex-chat-tool.js";
import type { ApprovableAgent, ChatApprovals } from "./chat-approvals.js";
import type { ResumableAgent } from "./chat-resume.js";
import type { PlanRunnableAgent } from "./chat-plan-run.js";
import { persistSessionPlan } from "./chat-session-plan.js";
import type { ShellLease } from "./run-shell-lease.js";
import type { AutoCompactResult } from "./auto-compact.js";

/**
 * True when an assistant reply is a failed tool call emitted as text (raw call JSON / dialect
 * markers). Structural check only (no tool catalog): such text must never become history.
 */
export function isShapedAssistantReply(content: string): boolean {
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
    out.push({
      role: t.role,
      content: t.role === "assistant" ? historyContentOf(t) : t.content,
      timestamp: t.ts,
      ...(t.role === "assistant" && t.trace?.groundedIds !== undefined
        ? { groundedIds: t.trace.groundedIds }
        : {}),
    });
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
  /** The run / task id behind this turn when it ran through the traced engine path. */
  runId?: string;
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
  /** The shell's run token, minted when a turn starts and revoked when it ends (see `run-shell-lease.ts`). */
  readonly shellLease?: ShellLease;
  /** C2 deterministic pre-loop high-confidence lazy MCP auto-hydration (runs before iter 1). */
  readonly preHydrateMcpForTurn?: (message: string) => Promise<readonly string[]>;
  /** Wave B2 idle MCP schema LRU eviction after a turn settles. */
  readonly evictIdleMcpAfterTurn?: (toolsUsed: readonly string[] | undefined) => Promise<readonly string[]>;
  /** Set when the agent was built without `manage-processes`: true once the chat owns a process to manage. */
  readonly gainedProcessTool?: () => boolean;
  /** Wave 2 durable ChatSession binding (injects structured `sessionMessages`, captures prompt-cache telemetry). */
  readonly durable?: CortexDurableSessionBinding;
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

/** Callback signature for persisting a completed or partial turn exchange. */
export type PersistTurnFn = (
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
) => void;

/** Dependencies supplied by `ChatSessionService` to the turn executors. */
export interface ChatTurnExecutorDeps {
  readonly db: CortexDb;
  readonly approvals: ChatApprovals;
  readonly turnStops: ChatTurnStops;
  readonly turnAttachments: Map<string, readonly AttachmentMeta[]>;
  readonly acquireTurn: (sessionId: string) => () => void;
  readonly prepareCortexPins: (
    sessionId: string,
    cfg: Record<string, unknown>,
    pins?: readonly string[],
  ) => Promise<boolean>;
  readonly getOrBuildSession: (
    sessionId: string,
    cfg: Record<string, unknown>,
    stableAgentId: string | undefined,
  ) => Promise<CachedChatSession>;
  readonly persistTurn: PersistTurnFn;
  /** Optional pre-turn auto-compact hook when input utilization reaches ~78%. */
  readonly maybeAutoCompact?: (
    sessionId: string,
    cfg: Record<string, unknown>,
  ) => Promise<AutoCompactResult | undefined>;
  /** Durable ChatSession DAG + sticky SessionSnapshot store on the existing Cortex SQLite DB. */
  readonly durableStore?: CortexDurableChatStore;
}

/** Execute a single non-streaming chat turn on a normalized session config. */
export async function executeChatTurn(
  deps: ChatTurnExecutorDeps,
  sessionId: string,
  cfg: Record<string, unknown>,
  stableAgentId: string | undefined,
  message: string,
  opts: { readonly posture?: RunPosture } = {},
): Promise<CortexChatResult> {
  if (deps.approvals.hasPending(sessionId)) throw new ChatApprovalPendingError(sessionId);

  const release = deps.acquireTurn(sessionId);
  let lease: ShellLease | undefined;
  try {
    await deps.maybeAutoCompact?.(sessionId, cfg);
    const enableTools = (await deps.prepareCortexPins(sessionId, cfg)) || resolveEnableTools(cfg);
    const entry = await deps.getOrBuildSession(sessionId, cfg, stableAgentId);
    lease = entry.shellLease;
    lease?.begin();
    entry.ingest?.beginTurn();
    if (enableTools) await entry.preHydrateMcpForTurn?.(message);

    /**
     * Match `executeChatStream`: when `enableTools` is true, pass `useTools: true` so the turn
     * always runs the traced engine path and flushes `.jsonl` traces + receipts; when false,
     * `useTools: false` keeps the direct conversational path.
     */
    const chatOpts: ChatOptions = {
      useTools: enableTools,
      ...(opts.posture !== undefined ? { posture: opts.posture } : {}),
      ...toolPostureRunOption(resolveToolPosture(cfg)),
    };

    const todoBefore = entry.session.todo();
    entry.assessments?.begin();
    const turnProjection = deps.durableStore?.projectForTurn(sessionId, {
      input: message,
      staticSystemPrompt: typeof cfg.systemPrompt === "string" ? cfg.systemPrompt : "",
      ...(typeof cfg.numCtx === "number" ? { numCtx: cfg.numCtx } : {}),
    });
    if (enableTools && turnProjection) {
      entry.durable?.setActiveProjection(turnProjection.projection);
    }
    entry.durable?.beginCacheTelemetry();
    let chatReply;
    try {
      chatReply = await entry.session.chat(message, chatOpts);
    } finally {
      entry.durable?.setActiveProjection(undefined);
    }
    const busCache = entry.durable?.drainCacheTelemetry();
    const turnEvents = entry.assessments?.drain() ?? [];
    const reply = chatReply.message;
    const tokensUsed = chatReply.tokens ?? 0;
    const toolsUsed = chatReply.toolsUsed;
    const runId = chatReply.taskId ?? chatReply.runId;
    const evidence = turnEvidenceOf(chatReply.reasoningSteps, todoBefore, entry.session.todo());
    entry.ingest?.storeReceipt(chatReply);

    // Persist the pair only after the engine recorded it: a failed turn leaves no
    // orphan user row, so DB-seeded engine history stays symmetric after eviction.
    // A paused durable run is held for approval / a reply instead (chat-approvals.ts).
    const activeGoal =
      turnProjection?.resumedSuspendedGoal && turnProjection.snapshot.suspendedGoal
        ? turnProjection.snapshot.suspendedGoal.goal
        : message;
    if (!deps.approvals.holdIfPaused(sessionId, message, chatReply)) {
      const recorded = recordNonStreamDurableTurn(deps.durableStore, sessionId, {
        message,
        activeGoal,
        reply: runId ? { ...chatReply, runId } : chatReply,
        activatedSkills: entry.session.activatedSkills(),
        ...(busCache ? { busCache } : {}),
      });
      deps.persistTurn(
        sessionId,
        message,
        reply,
        tokensUsed,
        toolsUsed,
        recorded ? withTurnGroundedIds(undefined, recorded.groundedIds) : undefined,
        producedBy(cfg),
        completedTurnCostOf(chatReply, undefined),
        runId,
        undefined,
        { inputTokens: chatReply.inputTokens, outputTokens: chatReply.outputTokens },
      );
      await entry.evictIdleMcpAfterTurn?.(toolsUsed);
    } else {
      recordPausedGateGoal(deps.durableStore, sessionId, activeGoal, chatReply);
    }

    return {
      reply,
      tokensUsed,
      ...(toolsUsed && toolsUsed.length > 0 ? { toolsUsed } : {}),
      ...(chatReply.steps != null ? { steps: chatReply.steps } : {}),
      ...(chatReply.cost != null ? { cost: chatReply.cost } : {}),
      ...(runId ? { runId } : {}),
      evidence,
      turnEvents,
    };
  } finally {
    lease?.end(); // success, error and cancellation all revoke the turn's run token
    release();
  }
}

/** Execute a streaming (SSE) chat turn on a normalized session config. */
export async function* executeChatStream(
  deps: ChatTurnExecutorDeps,
  sessionId: string,
  cfg: Record<string, unknown>,
  stableAgentId: string | undefined,
  message: string,
  signal?: AbortSignal,
  posture?: RunPosture,
  opts: { readonly skills?: readonly string[]; readonly input?: TaskInput; readonly attachments?: readonly AttachmentMeta[] } = {},
): AsyncGenerator<ChatStreamEvent> {
  const rawPins = turnSkillPinsOf(opts.skills);
  const streamReasoningSteps = cfg.streamReasoningSteps === true;
  if (deps.approvals.hasPending(sessionId)) throw new ChatApprovalPendingError(sessionId);
  await deps.turnStops.settleIfStopping(sessionId); // a send right after Stop waits for the aborted turn to release
  const release = deps.acquireTurn(sessionId);
  if (opts.attachments && opts.attachments.length > 0) deps.turnAttachments.set(sessionId, opts.attachments);
  const turnInput = opts.input ?? message;
  const stop = deps.turnStops.begin(sessionId, signal);
  const failTurn = (e: unknown, entry?: CachedChatSession): AgentStreamEvent => {
    const outcome = failedOutcome(e);
    deps.persistTurn(sessionId, message, "", 0, [], withTurnOutcome(undefined, outcome), producedBy(cfg));
    if (outcome.error) entry?.ingest?.closeOpenRuns({ kind: "failed", error: outcome.error });
    return failedCompletion(outcome);
  };
  let onDemand = false;
  let turnPins = rawPins;
  let enableTools = resolveEnableTools(cfg);
  let lease: ShellLease | undefined;
  try {
    const autoCompacted = await deps.maybeAutoCompact?.(sessionId, cfg);
    if (autoCompacted) {
      yield {
        _tag: "LedgerEntry",
        seq: 0,
        entry: {
          kind: "compaction-marker",
          reason: autoCompacted.reason,
          tokensBefore: autoCompacted.tokensBefore,
          tokensAfter: autoCompacted.tokensAfter,
          kept: [...autoCompacted.kept],
        },
      };
    }
    let entry: CachedChatSession;
    try {
      onDemand = await deps.prepareCortexPins(sessionId, cfg, rawPins);
      const isReadOnly = resolveToolPosture(cfg) === "read-only";
      turnPins = isReadOnly
        ? rawPins.filter((s) => s.toLowerCase() !== CORTEX_SKILL_NAME)
        : rawPins;
      enableTools = onDemand || enableTools;
      entry = await deps.getOrBuildSession(sessionId, cfg, stableAgentId);
      if (enableTools) await entry.preHydrateMcpForTurn?.(message);
    } catch (e) {
      yield failTurn(e);
      return;
    }
    lease = entry.shellLease;
    lease?.begin();
    entry.ingest?.beginTurn();
    entry.strategySteps?.beginTurn();

    // Direct conversational path: full session history + run grounding even when tools are off,
    // wrapped in the SSE event shape so Run Chat and the main Chat panel behave consistently.
    if (!enableTools && !streamReasoningSteps) {
      try {
        const chatReply = await entry.session.chat(turnInput, {
          useTools: false,
          ...(posture !== undefined ? { posture } : {}),
          ...toolPostureRunOption(resolveToolPosture(cfg)),
          ...turnSkillsOption(turnPins),
        });
        const replyText = chatReply.message;
        const tokensUsed = chatReply.tokens ?? 0;
        const toolsUsed = chatReply.toolsUsed ?? [];
        const recorded = deps.durableStore?.recordCompletedTurn(sessionId, {
          userContent: turnInput,
          assistantContent: replyText,
          ...(chatReply.inputTokens !== undefined ? { inputTokens: chatReply.inputTokens } : {}),
          ...(chatReply.outputTokens !== undefined ? { outputTokens: chatReply.outputTokens } : {}),
          ...(chatReply.cacheReadTokens !== undefined ? { cacheReadTokens: chatReply.cacheReadTokens } : {}),
          ...(chatReply.cacheCreationTokens !== undefined
            ? { cacheCreationTokens: chatReply.cacheCreationTokens }
            : {}),
        });

        deps.persistTurn(
          sessionId,
          message,
          replyText,
          tokensUsed,
          toolsUsed,
          recorded ? withTurnGroundedIds(undefined, recorded.groundedIds) : undefined,
          producedBy(cfg),
          completedTurnCostOf(chatReply, undefined),
          undefined,
          undefined,
          { inputTokens: chatReply.inputTokens, outputTokens: chatReply.outputTokens },
        );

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
    let reportedInSeen = false;
    let reportedOutSeen = false;
    let compactedSinceLastContext = false;
    let liveApprovalRunId: string | undefined;
    let done: Extract<AgentStreamEvent, { _tag: "StreamCompleted" }> | undefined;
    const recorder = new TurnTraceRecorder((id) => deps.turnStops.steering.textOf(sessionId, id));
    const durableCollector = new StreamDurableTurnCollector();
    const turnProjection = deps.durableStore?.projectForTurn(sessionId, {
      input: turnInput,
      staticSystemPrompt: typeof cfg.systemPrompt === "string" ? cfg.systemPrompt : "",
      ...(typeof cfg.numCtx === "number" ? { numCtx: cfg.numCtx } : {}),
    });
    if (turnProjection) entry.durable?.setActiveProjection(turnProjection.projection);
    entry.durable?.beginCacheTelemetry();
    try {
      for await (const streamed of withDerivedContext(
        deps.turnStops.steering.track(
          sessionId,
          entry.session.runStream(turnInput, {
            density: "full",
            signal: stop.signal,
            ...(posture !== undefined ? { posture } : {}),
            ...toolPostureRunOption(resolveToolPosture(cfg)),
            ...turnSkillsOption(turnPins),
          }),
        ),
      )) {
        // A started call shows its arguments while it runs (bus args when the stream has none).
        const event = withStartedArgs(streamed, entry.ingest?.startedArgsOf);
        yield* deps.turnStops.steering.announce(sessionId, entry.ingest?.liveRootRunId()); // the page names this run when it steers
        recorder.record(event);
        durableCollector.observe(event);
        syncChatSubAgentStreamEvent(deps.db, cfg, event as { readonly _tag: string } & Readonly<Record<string, unknown>>);
        if (
          event._tag === "LedgerEntry" &&
          (event as { readonly entry?: { readonly kind?: string } }).entry?.kind === "compaction-marker"
        ) {
          compactedSinceLastContext = true;
        }
        if (event._tag === "ApprovalRequested") {
          liveApprovalRunId = event.runId;
          durableApprovals.notifyLiveApproval(event.runId, "requested");
        } else if (
          liveApprovalRunId !== undefined &&
          (event._tag === "ToolCallStarted" ||
            event._tag === "ToolCallCompleted" ||
            event._tag === "TextDelta" ||
            event._tag === "StreamCompleted" ||
            event._tag === "StreamError" ||
            event._tag === "StreamCancelled")
        ) {
          durableApprovals.notifyLiveApproval(liveApprovalRunId, "resolved");
          liveApprovalRunId = undefined;
        }
        if (event._tag === "ContextPressure") {
          // A guessed window is stored marked (windowEstimated) so a reload still reads it as unconfirmed.
          // Preserve turn peak across tiny wrap-up / tools-withheld calls unless mid-turn compaction ran.
          context = mergeTurnContext(context, storedContextOfPressure(event), compactedSinceLastContext);
          compactedSinceLastContext = false;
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
      entry.durable?.setActiveProjection(undefined);
      const busCache = entry.durable?.drainCacheTelemetry();
      const streamCache = durableCollector.cacheTokens();
      const cacheReadTokens = streamCache.cacheReadTokens ?? busCache?.cacheReadTokens;
      const cacheCreationTokens = streamCache.cacheCreationTokens ?? busCache?.cacheCreationTokens;
      const activeGoal =
        turnProjection?.resumedSuspendedGoal && turnProjection.snapshot.suspendedGoal
          ? turnProjection.snapshot.suspendedGoal.goal
          : message;

      // A turn paused on an approval gate or a question has no reply yet: hold it (chat-approvals.ts).
      if (done && deps.approvals.holdIfPaused(sessionId, message, done, recorder)) {
        // Persist any pre-pause todo/plan items so refreshTurns and page reloads never wipe them.
        persistSessionPlan(deps.db, sessionId, entry.session);
        recordPausedGateGoal(deps.durableStore, sessionId, activeGoal, done);
      } else if (completed && (replyText.length > 0 || outcome !== undefined || producedFiles)) {
        // Failed / abstained turns (empty output) and file-only answers are kept too.
        const trace = withTurnRecall(
          withTurnSkills(withTurnOutcome(recorder.finish(), outcome), entry.skillActivity?.skillsOf(streamRunId)),
          entry.recallActivity?.recalledOf(streamRunId),
          entry.recallActivity?.claimsFilteredOf(streamRunId),
        );
        const recorded = recordStreamDurableTurn(deps.durableStore, sessionId, {
          turnInput, activeGoal, replyText,
          ...(trace !== undefined ? { trace } : {}),
          ...(outcome !== undefined ? { outcome } : {}),
          ...(streamRunId ? { runId: streamRunId } : {}),
          ...(done?.terminatedBy ? { terminatedBy: done.terminatedBy } : {}),
          toolCalls: durableCollector.toolCalls(),
          ...(streamInputTokens !== undefined ? { inputTokens: streamInputTokens } : {}),
          ...(streamOutputTokens !== undefined ? { outputTokens: streamOutputTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
          activatedSkills: [...entry.session.activatedSkills(), ...(trace?.skills?.activations?.map((s) => s.name) ?? [])],
        });
        const traceWithGround = recorded ? withTurnGroundedIds(trace, recorded.groundedIds) : trace;
        deps.persistTurn(
          sessionId,
          message,
          replyText,
          tokensUsed,
          toolsUsed,
          traceWithGround,
          producedBy(cfg),
          completedTurnCostOf(done?.metadata, traceWithGround),
          streamRunId,
          context,
          { inputTokens: streamInputTokens, outputTokens: streamOutputTokens },
          isInterruptedOutcome(outcome),
        );
        // The to-do list belongs to the conversation: keep the engine's latest list for the next turn / restart.
        persistSessionPlan(deps.db, sessionId, entry.session);
        void entry.evictIdleMcpAfterTurn?.(toolsUsed);
      } else if (!completed) {
        if (outcome === undefined) {
          stop.abort();
          outcome = interruptedOutcome(stop.stoppedBy(), stop.stoppedHow());
          entry.ingest?.closeOpenRuns({ kind: "stopped" });
        }
        if (isInterruptedOutcome(outcome)) {
          deps.durableStore?.updateSnapshot(sessionId, {
            suspendedGoal: {
              goal: activeGoal.trim() || "Continue prior task",
              ...(streamRunId ? { runId: streamRunId } : {}),
              reason: outcome?.userInterrupt === "pause" ? "paused" : "stop_requested",
              suspendedAt: Date.now(),
            },
          });
        }
        const trace = withTurnOutcome(recorder.finish(), outcome);
        deps.persistTurn(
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
          { ...(reportedInSeen ? { inputTokens: reportedIn } : {}), ...(reportedOutSeen ? { outputTokens: reportedOut } : {}) },
          true,
        );
      }
    }
  } finally {
    lease?.end(); // success, error and cancellation all revoke the turn's run token
    deps.turnAttachments.delete(sessionId);
    stop.end();
    release();
  }
}

/** Default summariser: a tool-less one-shot agent on the session's own provider/model. */
export async function runUtilitySummarizeAgent(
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

/** Explicit system prompt for the one-shot conversation title generator. */
export const CHAT_TITLE_SYSTEM_PROMPT =
  "You are a conversation title generator. Output ONLY a concise 3-6 word title. Never answer the user's message.";

/**
 * Guard model-generated titles against runaway answers (more than 10 words or
 * sentence-ending punctuation). Returns `""` on rejection so callers keep the
 * deterministic provisional title.
 */
export function guardGeneratedTitle(raw: string): string {
  const trimmed = raw.trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  if (!trimmed) return "";
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length > 10) return "";
  if (/(?:[.!?]\s|[.!?]$)/.test(trimmed)) return "";
  return trimmed;
}

/**
 * Build the bounded direct `LLMService.complete()` request for one-shot
 * conversation title generation: explicit `thinking: false` and `maxTokens <= 64`
 * so local/thinking models never spend thousands of tokens or block GPU queues.
 */
export function buildTitleCompletionRequest(
  userMessage: string,
  reply: string,
  cfg: Record<string, unknown>,
): CompletionRequest {
  const prompt = utilityPrompt(
    reply.trim()
      ? `User: ${userMessage.slice(0, 600)}\n\nAssistant: ${reply.slice(0, 600)}`
      : `User: ${userMessage.slice(0, 600)}`,
    "Write a title of 3 to 6 words for the conversation above. Reply with the title only — no quotes, no punctuation at the end.",
  );
  return {
    systemPrompt: CHAT_TITLE_SYSTEM_PROMPT,
    messages: [{ role: "user", content: prompt }],
    thinking: false,
    maxTokens: UTILITY_TITLE_MAX_TOKENS,
    temperature: 0.2,
    ...(typeof cfg.numCtx === "number" && cfg.numCtx > 0 ? { numCtx: cfg.numCtx } : {}),
  };
}

/**
 * Default titler: direct `LLMService.complete()` on the session's own
 * provider/model with `thinking: false` and `maxTokens <= 64`, avoiding the
 * full streaming kernel and recall-overflow-gate overhead.
 */
export async function runUtilityTitleAgent(
  userMessage: string,
  reply: string,
  cfg: Record<string, unknown>,
): Promise<string> {
  const agent = await buildCortexAgent({
    agentName: "chat-titler",
    ...UTILITY_AGENT_PARAMS,
    systemPrompt: CHAT_TITLE_SYSTEM_PROMPT,
    provider: typeof cfg.provider === "string" ? cfg.provider : "anthropic",
    ...(typeof cfg.model === "string" && cfg.model.trim() ? { model: cfg.model.trim() } : {}),
    ...(typeof cfg.numCtx === "number" && cfg.numCtx > 0 ? { numCtx: cfg.numCtx } : {}),
    temperature: 0.2,
    maxTokens: UTILITY_TITLE_MAX_TOKENS,
  });
  try {
    const request = buildTitleCompletionRequest(userMessage, reply, cfg);
    const response = await agent.runtime.runPromise(
      Effect.gen(function* () {
        const llm = yield* Effect.serviceOption(LLMService);
        if (!Option.isSome(llm)) return undefined;
        return yield* llm.value.complete(request);
      }).pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );
    // A failed or runaway completion yields "" so the provisional title stays.
    return guardGeneratedTitle(response?.content ?? "");
  } finally {
    await agent.dispose();
  }
}
