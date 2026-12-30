import type { CortexAgentToolConfig, CortexDynamicSubAgents } from "$lib/types/agent-config.js";
import type { SteeringRow } from "../chat-steering.js";
import type { CompactionState } from "../chat-compaction.js";
import type { ChatTotals } from "./chat-cost.js";
import type { ChatSubAgent } from "../sub-agent-view.js";
import type { AttachmentMeta, ChecklistSnapshotWire, IterationCount, RecalledMemoryView, RunNotes, RunSkillsView, StrategyRunHolder, TurnDeliverable, TurnStructured, TurnUsage } from "@reactive-agents/ui-core";
import type { TurnRunEnding } from "../turn-ending.js";
import type { TodoItem } from "../todo-dock.js";
import type { ChatPendingApprovalWire } from "../chat-approvals.js";
import type { ClaimsFilteredCounts } from "../memory-claims-filtered.js";
import type { LiveApproval } from "../chat-live-approval.js";
import type { LiveInteraction } from "../chat-live-interaction.js";
import type { ChatPendingInteractionWire } from "../chat-interactions.js";
import type { AutonomicCreateProposal, ConnectorOfferProposal } from "../chat-inline-cards.js";
import type { ToolPosture } from "../tool-posture.js";
import type { LivePhaseState } from "../live-phase.js";

/**
 * Re-exported for backward compat. The real, single-source-of-truth union
 * lives in `@reactive-agents/ui-core` (`UiStreamEvent`) — this file keeps no
 * duplicate copy (GH #163). The SSE -> turn reduction itself is `chat-stream.ts`.
 */
export type { UiStreamEvent as AgentStreamEvent } from "@reactive-agents/ui-core";

export type ReasoningStep = {
  iteration: number;
  maxIterations: number;
  toolsCalledThisStep?: readonly string[];
  /** Thinking + narration as one block (older traces carry only this). */
  thought?: string;
  /** The model's visible prose this iteration. */
  narration?: string;
  /** The provider's own reasoning this iteration (thinking models). */
  thinking?: string;
};

/** One tool invocation inside an assistant turn — inspectable (args + result) once it completes. */
export type ChatToolCall = {
  id: string;
  name: string;
  status: "running" | "done" | "failed";
  /** Kernel iteration the call belongs to; orders the call after that iteration's thinking. */
  iteration?: number;
  durationMs?: number;
  args?: unknown;
  /** Tool output text (server-capped). */
  result?: string;
  error?: string;
  /** Structured failure classification when `status === "failed"` (e.g. `"refused"`). */
  failureKind?: string;
  resultTruncated?: boolean;
};

/** How full the model's context window was on the turn's most recent LLM call. */
export type ChatContext = {
  tokensUsed: number;
  /**
   * Total window (used + remaining). Absent when the window size is unknown: a
   * compaction estimate on a session with no earlier reading shows tokens only.
   */
  windowTokens?: number;
  utilizationPct?: number;
  level?: "low" | "medium" | "high" | "critical";
  /** True when the numerator is an estimate (output counted, or a text-delta estimate). */
  estimated?: boolean;
  windowEstimated?: boolean; // `windowTokens` is the framework's fallback guess (`windowSource: "estimated"`): shown unconfirmed, never alarmed on.
};

export interface LiveTokenSplit {
  readonly tokensIn: number;
  readonly tokensOut: number;
  /** True when the input half is derived rather than provider-reported. */
  readonly estimatedIn: boolean;
  /** True when the output half still contains in-flight characters. */
  readonly estimatedOut: boolean;
}

export type ChatTurn = StrategyRunHolder & IterationCount & {
  id: number;
  role: "user" | "assistant";
  content: string;
  tokensUsed: number;
  ts: number;
  toolsUsed?: string[];
  steps?: number;
  streaming?: boolean;
  streamProgress?: { iteration: number; maxIterations: number };
  reasoningSteps?: ReasoningStep[];
  toolCalls?: ChatToolCall[];
  /** Sub-agents this turn spawned (recursive), in start order. Absent when none. */
  subAgents?: ChatSubAgent[];
  /** Latest live checklist (goal checks + agent to-do) for this turn. Absent when none. */
  checklist?: ChecklistSnapshotWire;
  /** What the run reported about how it ended: to-do outcome, an answer from unread results, the terminal authority (ui-core `RunNotes`). Absent when none. */
  runNotes?: RunNotes;
  /** Steering messages the kernel applied to this turn's run, in order (the steering rows in the thread and the Steps tab). */
  steering?: readonly SteeringRow[];
  /** Inline context compaction status during or right before this turn's model call (`chat-compaction.ts`). */
  compaction?: CompactionState;
  /** Latest non-accept decision of the shared exit gate this turn (same for every strategy). Absent when none. */
  exitGate?: { decision: "repair" | "handoff" | "accept-unfinished"; outstanding: readonly string[]; iteration: number };
  cancelled?: boolean;
  awaitingApproval?: boolean;
  /**
   * The approval this streaming turn's run is waiting on live (no durable runs,
   * `ApprovalRequested`); cleared once the run moves on. See `chat-live-approval.ts`.
   */
  liveApproval?: LiveApproval;
  /**
   * The question this streaming turn's agent asked and waits on live (no durable runs,
   * `InteractionRequested`); cleared once the run moves on. See `chat-live-interaction.ts`.
   */
  liveInteraction?: LiveInteraction;
  /** Latest context-window reading from this turn's run (the prompt last sent to the model). */
  context?: ChatContext;
  /** Provider / model that produced this answer (persisted per turn, so it survives a mid-chat switch). */
  provider?: string;
  model?: string;
  /** Strategy the run reported (`StreamCompleted.metadata.strategyUsed`); absent when it reported none. */
  strategy?: string;
  /** How long the run took, as it reported (`StreamCompleted.metadata.duration`, ms). */
  durationMs?: number;
  /** Epoch ms the run finished: send time + reported duration live, the stored row time once reloaded. */
  finishedAt?: number;
  /**
   * Live answer preview: the current iteration's streaming text. The final
   * iteration's deltas ARE the final answer in the common case, so this is
   * rendered live in the bubble. When a newer iteration starts, the text is
   * folded into that step's thought; StreamCompleted.output replaces it.
   */
  liveText?: string;
  /**
   * Partial structured-output preview (op E): best-effort JSON parse of the
   * accumulated stream text so far, via ui-core's `reduceRunState`
   * (`objectMode: true`). Only set once the parse yields at least one key —
   * plain-text (non-JSON) chat turns never populate this. Persists after
   * streaming completes as the final deliverable preview.
   */
  liveObject?: Record<string, unknown>;
  /** The typed object of a turn run with an output schema, and how it was obtained (ui-core `foldStructured`). */
  structured?: TurnStructured;
  /** Running totals during streaming — undefined when not streaming. */
  liveTokens?: number;
  liveCost?: number;
  /**
   * Live input/output split while streaming: provider-reported halves for calls
   * that already completed plus a deterministic estimate for the in-flight one.
   * Absent once the turn finishes (the final split lives on `tokensIn`/`tokensOut`).
   */
  liveUsage?: LiveTokenSplit;
  /**
   * Live output-speed estimate (tokens/sec) for the model call streaming now:
   * estimated tokens of its streamed text over the time since its first delta
   * (ui-core `liveTokensPerSecond`). Cleared when the call reports (`usage` then
   * carries the measured speed) and when the turn ends.
   */
  liveRate?: number;
  /** Provider-reported input/output split on the final reply, when the provider reported it. */
  tokensIn?: number;
  tokensOut?: number;
  /** Per-LLM-call token usage evidence for this turn, absent until a call reports. */
  usage?: TurnUsage;
  /** Final cost after streaming completes, from StreamCompleted metadata. */
  costUsd?: number;
  /** `false` when `costUsd` is unpriced (shown "—") or a lower bound (shown "≥ $x"). */
  costKnown?: boolean;
  /** Framework run id of this turn (names its JSONL trace); absent for older or untraced turns. */
  runId?: string;
  continuedFrom?: string; // the run a Continue's new run (`runId`) continues; absent on ordinary and older turns
  /**
   * Set when the turn's run did not succeed (failed, partial or abstained):
   * `content` is then empty, a partial draft, or the model's own last text,
   * never an answer. The cause is `error`; `turn-ending.ts` renders it.
   */
  runFailed?: TurnRunEnding;
  /** Declared deliverables from the run's receipt (its answer when `content` is empty). */
  deliverables?: readonly TurnDeliverable[];
  /** The run's receipt as the live turn's `StreamCompleted` carried it (signature unchecked); a reloaded turn reads the stored copy by `runId` (`chat-receipt.ts`). */
  receipt?: Record<string, unknown>;
  /**
   * The run id the live turn's `StreamCompleted` named, set with `receipt`. Not `runId`: that one
   * arrives with the stored row and tells the inspector the turn's trace can be read by turn id.
   */
  liveRunId?: string;
  /** Turn was cancelled or errored before completion; its spend is still counted. */
  incomplete?: boolean;
  /**
   * While streaming: epoch ms since which the turn waits on the model (a call is
   * out, no token back yet; ui-core `foldModelWait`). Absent when not waiting.
   */
  awaitingModelSince?: number;
  /** While streaming: truthful live runtime phase derived from EventBus / SSE events. */
  livePhase?: LivePhaseState;
  /** True when an append-only One Log `branch_head` rewind marker points to this surviving turn. */
  rewoundHere?: boolean;
  /** Skills the turn's run had active and why (ui-core `RunSkillsView`, stored by the server). */
  skills?: RunSkillsView;
  /** Memories the turn's run recalled into its context (stored by the server); absent when it reported none. */
  recalled?: readonly RecalledMemoryView[];
  /** Memories recall ignored for claiming tool access (stored by the server); absent when none. */
  claimsFiltered?: ClaimsFilteredCounts;
  /** What the user attached to this (user) message: names and sizes, never bytes. */
  attachments?: readonly AttachmentMeta[];
  /** Inline autonomic creation proposals surfaced by this assistant turn. Absent on ordinary turns. */
  autonomicProposals?: readonly AutonomicCreateProposal[];
  /** Inline MCP connector offers surfaced by this assistant turn. Absent on ordinary turns. */
  connectorOffers?: readonly ConnectorOfferProposal[];
};

/** Sticky session-level state returned by `GET /api/chat/sessions/:sessionId` (Wave 2). */
export interface SessionSnapshotWire {
  readonly sessionId: string;
  readonly activatedSkills: readonly {
    readonly name: string;
    readonly contentHash?: string;
    readonly activatedAt?: number;
  }[];
  readonly hydratedMcpServers: readonly {
    readonly serverId: string;
    readonly serverName?: string;
    readonly hydratedAt?: number;
    readonly lastUsedTurn?: number;
    readonly toolCount?: number;
  }[];
  readonly activeGrants: readonly {
    readonly grantId: string;
    readonly scope?: string;
    readonly target?: string;
    readonly remainingCalls?: number;
    readonly expiresAt?: number;
  }[];
  readonly activeChildren: readonly {
    readonly runId: string;
    readonly role?: string;
    readonly status: "running" | "paused" | "completed" | "failed" | "stopped";
    readonly startedAt?: number;
  }[];
  readonly suspendedGoal?: {
    readonly goal: string;
    readonly runId?: string;
    readonly reason: "stop_requested" | "max_iterations" | "pending_decision_gate" | "paused" | "loop_stop";
    readonly gateId?: string;
    readonly pendingSummary?: string;
    readonly suspendedAt: number;
  };
  readonly updatedAt: number;
}

/** Deterministic prompt-cache telemetry returned by `GET /api/chat/sessions/:sessionId` (Wave 2). */
export interface SessionCacheTelemetryWire {
  readonly totalCacheReadTokens: number;
  readonly totalCacheCreationTokens: number;
  readonly totalInputTokens: number;
  readonly turnsWithCacheHit: number;
  readonly totalTurns: number;
  readonly hitRate: number;
}

export type ChatSession = {
  sessionId: string;
  name: string;
  agentConfig: Record<string, unknown>;
  /** The chat agent's stable id: its memory database is keyed by it (Context tab, Memory studio). */
  stableAgentId?: string;
  createdAt: number;
  lastUsedAt: number;
  turns?: ChatTurn[];
  /** Server-summed tokens and cost across the persisted turns. */
  totals?: ChatTotals;
  /** The conversation's persisted to-do list (absent on older servers). */
  todo?: TodoItem[];
  /** Document sources that failed to load on the latest agent build. */
  documentFailures?: { source: string; reason: string }[];
  /** Turns paused on a durable approval gate (absent on older servers). */
  pendingApprovals?: ChatPendingApprovalWire[];
  /** Turns paused on `request_user_input`, waiting for a reply (absent on older servers). */
  pendingInteractions?: ChatPendingInteractionWire[];
  /** Session mode, plan or execute (absent on older servers: execute).
   *  Read it through `chatMode` (chat-mode-store.ts). */
  mode?: "plan" | "execute";
  /** Sticky session state (activated skills, hydrated MCP servers, grants, children, suspended goal). */
  sessionSnapshot?: SessionSnapshotWire;
  /** Aggregated prompt-cache telemetry across this session's assistant turns. */
  cacheTelemetry?: SessionCacheTelemetryWire;
  /** Unread assistant turns recorded by One Log (`session_heads.unread_count`). */
  unreadCount?: number;
};

export type ChatSessionConfigInput = {
  provider?: string;
  model?: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  tools?: string[];
  toolPosture?: ToolPosture;
  runId?: string;
  enableTools?: boolean;
  streamReasoningSteps?: boolean;
  autoName?: boolean;
  maxIterations?: number;
  strategy?: string;
  strategySwitching?: boolean;
  runtimeVerification?: boolean;
  verificationStep?: "none" | "reflect";
  contextSynthesis?: "auto" | "template" | "llm" | "none";
  guardrails?: {
    enabled?: boolean;
    injectionThreshold?: number;
    piiThreshold?: number;
    toxicityThreshold?: number;
  };
  persona?: {
    enabled?: boolean;
    name?: string;
    role?: string;
    background?: string;
    instructions?: string;
    tone?: string;
    traits?: string[];
    responseStyle?: string;
  };
  /** Merged onto default shell allowlist when `shell-execute` is allowed. */
  terminalShellAdditionalCommands?: string;
  /** Replaces default shell allowlist when non-empty (advanced). */
  terminalShellAllowedCommands?: string;
  mcpServerIds?: string[];
  agentTools?: CortexAgentToolConfig[];
  dynamicSubAgents?: Omit<CortexDynamicSubAgents, "maxIterations"> & { maxIterations?: number };
  additionalToolNames?: string;
  terminalTools?: boolean;
  skills?: { paths: string[] };
};
