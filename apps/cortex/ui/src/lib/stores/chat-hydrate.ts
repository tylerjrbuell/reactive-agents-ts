import type { AttachmentMeta, ChecklistSnapshotWire, PersistedReasoningStep, PersistedSubAgent, RecalledMemoryView, RunNotes, RunSkillsView, StrategyRunState, TurnDeliverable, TurnStructured, TurnUsage } from "@reactive-agents/ui-core";
import type { ClaimsFilteredCounts } from "../memory-claims-filtered.js";
import { restoreSubAgents } from "../sub-agent-view.js";
import { storedRunEnding, type TurnRunEnding } from "../turn-ending.js";
import type { SteeringRow } from "../chat-steering.js";
import type { CompactionState } from "../chat-compaction.js";
import type { AutonomicCreateProposal, ConnectorOfferProposal } from "../chat-inline-cards.js";
import type { ChatPendingApprovalWire } from "../chat-approvals.js";
import type { ChatToolCall, ChatTurn } from "./chat-store.js";

/** Server-persisted thinking + tool-call detail for a finished or paused assistant turn. */
export type PersistedTrace = {
  reasoningSteps?: ReadonlyArray<PersistedReasoningStep>;
  toolCalls?: ReadonlyArray<Omit<ChatToolCall, "status"> & { status: "done" | "failed" }>;
  subAgents?: ReadonlyArray<PersistedSubAgent>;
  checklist?: ChecklistSnapshotWire;
  /** Present only when the turn's run did not succeed (server `StoredTurnOutcome`). */
  outcome?: { success: false } & TurnRunEnding;
  /** Receipt deliverables, when the run listed any. */
  deliverables?: readonly TurnDeliverable[];
  /** Per-call usage evidence persisted by the recorder fold. */
  usage?: TurnUsage;
  /** Strategy the run reported. */
  strategy?: string;
  /** Reported run duration (ms). */
  durationMs?: number;
  /** Model calls the run spent (absent on older rows). */
  iterations?: number;
  /** The iteration budget the run reported, stored with `iterations` ("N of M"). */
  maxIterations?: number;
  /** Skills the run had active and why. */
  skills?: RunSkillsView;
  /** Memories the run recalled (`MemoryRecalled`); [] = it looked and recalled nothing. */
  recalled?: readonly RecalledMemoryView[];
  /** Memories recall ignored for claiming tool access. */
  claimsFiltered?: ClaimsFilteredCounts;
  /** The typed object and how it was obtained, for a turn run with an output schema. */
  structured?: TurnStructured;
  /** Attachments of a user message (names and sizes). */
  attachments?: readonly AttachmentMeta[];
  /** The strategy's settled phases, so its card outlives the turn and a reload (absent on older rows). */
  strategyRun?: StrategyRunState;
  /** How the run ended beyond success or failure: to-do outcome, unread-results note, authority (absent on older rows). */
  runNotes?: RunNotes;
  /** Steering messages the kernel applied to the turn's run (absent on older rows and when none). */
  steering?: readonly SteeringRow[];
  /** Persisted compaction token savings (in-turn auto-compaction or manual `/compact` marker row). */
  compaction?: Omit<CompactionState, "phase">;
  /** Optional persisted inline autonomic proposals. */
  autonomicProposals?: readonly AutonomicCreateProposal[];
  /** Optional persisted inline MCP connector offers. */
  connectorOffers?: readonly ConnectorOfferProposal[];
};

/** Rebuild a ChatTurn from a server row, restoring reasoning steps + tool calls so history is inspectable after reload. */
export function hydrateTurn(row: ChatTurn & { trace?: PersistedTrace }): ChatTurn {
  const { trace, ...turn } = row;
  // A stored assistant row is written when its run ends, so its `ts` is the finish time.
  const finished = turn.role === "assistant" && turn.ts > 0 ? { finishedAt: turn.ts } : {};
  if (!trace) return { ...turn, ...finished };
  return {
    ...turn,
    ...finished,
    ...(typeof trace.durationMs === "number" ? { durationMs: trace.durationMs } : {}),
    ...(typeof trace.iterations === "number" ? { iterations: trace.iterations } : {}),
    ...(typeof trace.iterations === "number" && typeof trace.maxIterations === "number" ? { maxIterations: trace.maxIterations } : {}),
    ...(trace.reasoningSteps && trace.reasoningSteps.length > 0
      ? {
          reasoningSteps: trace.reasoningSteps.map((r) => ({
            iteration: r.iteration,
            maxIterations: 0,
            thought: r.thought,
            ...(r.narration ? { narration: r.narration } : {}),
            ...(r.thinking ? { thinking: r.thinking } : {}),
          })),
        }
      : {}),
    ...(trace.toolCalls && trace.toolCalls.length > 0 ? { toolCalls: trace.toolCalls.map((c) => ({ ...c })) } : {}),
    ...(trace.subAgents && trace.subAgents.length > 0 ? { subAgents: restoreSubAgents(trace.subAgents) } : {}),
    ...(trace.checklist ? { checklist: trace.checklist } : {}),
    ...(trace.outcome?.success === false ? { runFailed: storedRunEnding(trace.outcome) } : {}),
    // A turn the user stopped reads as stopped after a reload, as it did live.
    ...(trace.outcome?.ending === "interrupted" && trace.outcome.interruptedBy === "user" ? { cancelled: true } : {}),
    ...(trace.deliverables && trace.deliverables.length > 0 ? { deliverables: trace.deliverables } : {}),
    ...(trace.usage ? { usage: trace.usage } : {}),
    ...(trace.strategy ? { strategy: trace.strategy } : {}),
    ...(trace.skills && trace.skills.activations.length > 0 ? { skills: trace.skills } : {}),
    ...(trace.recalled ? { recalled: trace.recalled } : {}),
    ...(trace.claimsFiltered ? { claimsFiltered: trace.claimsFiltered } : {}),
    ...(trace.structured ? { structured: trace.structured } : {}),
    ...(trace.attachments && trace.attachments.length > 0 ? { attachments: trace.attachments } : {}),
    ...(trace.strategyRun ? { strategyRun: trace.strategyRun } : {}),
    ...(trace.runNotes ? { runNotes: trace.runNotes } : {}),
    ...(trace.steering && trace.steering.length > 0 ? { steering: trace.steering } : {}),
    ...(trace.compaction ? { compaction: { phase: "done" as const, ...trace.compaction } } : {}),
    ...(trace.autonomicProposals && trace.autonomicProposals.length > 0 ? { autonomicProposals: trace.autonomicProposals } : {}),
    ...(trace.connectorOffers && trace.connectorOffers.length > 0 ? { connectorOffers: trace.connectorOffers } : {}),
  };
}

/**
 * Hydrate a paused approval's pre-pause trace/narration into a synthetic assistant {@link ChatTurn}
 * so `ChatApprovalCards` renders pre-pause tool calls, thinking, and narration using `ChatTranscript`.
 * Returns `null` when the paused turn produced no pre-pause context.
 */
export function pausedTurnFromApproval(p: {
  readonly runId: string;
  readonly createdAt: number;
  readonly pausedTurnTrace?: PersistedTrace;
  readonly pausedNarration?: string;
}): ChatTurn | null {
  const trace = p.pausedTurnTrace;
  const narration = typeof p.pausedNarration === "string" ? p.pausedNarration.trim() : "";
  const hasTrace =
    trace !== undefined &&
    ((trace.toolCalls?.length ?? 0) > 0 ||
      (trace.reasoningSteps?.length ?? 0) > 0 ||
      (trace.subAgents?.length ?? 0) > 0 ||
      trace.checklist !== undefined ||
      trace.strategyRun !== undefined);
  if (!hasTrace && narration.length === 0) return null;
  return hydrateTurn({
    id: -Math.max(1, Math.floor(p.createdAt || 1)),
    role: "assistant",
    content: narration,
    tokensUsed: 0,
    ts: p.createdAt,
    runId: p.runId,
    ...(trace !== undefined ? { trace } : {}),
  });
}

const PAUSED_PLACEHOLDER_RE = /^run paused\b/i;

/**
 * Carry any live pre-pause optimistic work (tool calls, thinking, checklist, strategy card,
 * or non-placeholder partial text) onto the matching pending approval when `refreshTurns`
 * adopts server history on an approval pause.
 */
export function mergeLivePausedContext(
  activeTurns: readonly ChatTurn[],
  committedCount: number,
  pendingApprovals: readonly ChatPendingApprovalWire[],
): ChatPendingApprovalWire[] {
  if (pendingApprovals.length === 0 || activeTurns.length <= committedCount) {
    return [...pendingApprovals];
  }
  const optimisticTail = activeTurns.slice(committedCount);
  const assistant = [...optimisticTail].reverse().find((t) => t.role === "assistant");
  if (!assistant) return [...pendingApprovals];

  const liveTools = assistant.toolCalls ?? [];
  const liveSteps = assistant.reasoningSteps ?? [];
  const liveNarration =
    typeof assistant.content === "string" &&
    assistant.content.trim().length > 0 &&
    !PAUSED_PLACEHOLDER_RE.test(assistant.content.trim())
      ? assistant.content.trim()
      : "";
  const hasLiveWork =
    liveTools.length > 0 ||
    liveSteps.length > 0 ||
    (assistant.subAgents?.length ?? 0) > 0 ||
    assistant.checklist !== undefined ||
    assistant.strategyRun !== undefined ||
    liveNarration.length > 0;
  if (!hasLiveWork) return [...pendingApprovals];

  const lastIdx = pendingApprovals.length - 1;
  return pendingApprovals.map((p, idx) => {
    if (idx !== lastIdx) return p;
    const serverTrace = p.pausedTurnTrace;
    const serverHasWork =
      serverTrace !== undefined &&
      (serverTrace.toolCalls?.length ?? 0) >= liveTools.length &&
      (serverTrace.reasoningSteps?.length ?? 0) >= liveSteps.length;
    if (serverHasWork && (p.pausedNarration || liveNarration.length === 0)) return p;
    const mergedTrace: PersistedTrace = {
      ...(serverTrace ?? {}),
      ...((serverTrace?.toolCalls?.length ?? 0) < liveTools.length
        ? {
            toolCalls: liveTools.map((c) => ({
              ...c,
              status: c.status === "failed" ? ("failed" as const) : ("done" as const),
            })),
          }
        : {}),
      ...((serverTrace?.reasoningSteps?.length ?? 0) < liveSteps.length
        ? {
            reasoningSteps: liveSteps.map((r) => ({
              iteration: r.iteration,
              thought: r.thought ?? "",
              ...(r.narration ? { narration: r.narration } : {}),
              ...(r.thinking ? { thinking: r.thinking } : {}),
            })),
          }
        : {}),
      ...(serverTrace?.checklist === undefined && assistant.checklist !== undefined
        ? { checklist: assistant.checklist }
        : {}),
      ...(serverTrace?.strategyRun === undefined && assistant.strategyRun !== undefined
        ? { strategyRun: assistant.strategyRun }
        : {}),
    };
    return {
      ...p,
      pausedTurnTrace: mergedTrace,
      ...(p.pausedNarration === undefined && liveNarration.length > 0
        ? { pausedNarration: liveNarration }
        : {}),
    };
  });
}
