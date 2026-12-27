/**
 * Chat session history mutations, turn persistence, and auto-naming helpers.
 * Keeps `ChatSessionService` focused on session orchestration and cache lifecycle.
 */
import { contentText, extractSessionEntryChain, generateTaskId } from "@reactive-agents/core";
import type { AttachmentMeta } from "@reactive-agents/ui-core";
import type { CortexDb } from "../db/toolset-queries.js";
import {
  appendChatTurn,
  clearChatTurns,
  compactChatTurns,
  compactableTurns,
  compactedTranscript,
  copyChatTurns,
  createChatSession,
  deleteChatSession,
  editCompactionSummary,
  getChatSession,
  getChatTurns,
  latestWindowedContext,
  renameSession as renameChatSessionInDb,
  rewindChatTurns,
  rotateStableAgentId,
  updateSessionLastUsed,
  type StoredContext,
} from "../db/chat-queries.js";
import { clearProposals, deleteProposalsAfter, deleteSettledProposals } from "../db/chat-proposal-queries.js";
import { normalizeCortexAgentConfig } from "./cortex-agent-config.js";
import { clearSessionState, copySessionState, persistCarriedTools } from "./chat-session-state.js";
import { compactionContextEstimate, manualCompactionRecord, structureCompactionSummary } from "./compaction-summary.js";
import { DEFAULT_CHAT_NAME, cleanChatTitle, fallbackChatTitle } from "./chat-title.js";
import type { TurnCost } from "./chat-turn-cost.js";
import { withTurnAttachments, withTurnGroundedIds, type StoredCompaction, type StoredTurnTrace } from "./chat-turn-trace.js";
import type { ChatEnvironment } from "./chat-environment.js";
import type { ChatApprovals } from "./chat-approvals.js";
import { isShapedAssistantReply, type CachedChatSession } from "./chat-turn-executor.js";
import type { CortexDurableChatStore } from "./chat-durable-session.js";
import { CortexError } from "../errors.js";

/** Dependencies for chat session lifecycle and history mutations. */
export interface ChatSessionLifecycleDeps {
  readonly db: CortexDb;
  readonly env: ChatEnvironment;
  readonly approvals: ChatApprovals;
  readonly sessions: Map<string, CachedChatSession>;
  readonly turnAttachments: Map<string, readonly AttachmentMeta[]>;
  readonly summarizer: (turns: ReadonlyArray<{ role: string; content: string }>, cfg: Record<string, unknown>) => Promise<string>;
  readonly titler: (userMessage: string, reply: string, cfg: Record<string, unknown>) => Promise<string>;
  readonly mutateHistory: <T>(sessionId: string, fn: () => T) => Promise<T>;
  readonly durableStore?: CortexDurableChatStore;
}

/** Replace a compaction summary with the user's own wording. */
export async function editChatSummary(
  deps: ChatSessionLifecycleDeps,
  sessionId: string,
  turnId: number,
  content: string,
): Promise<void> {
  const text = content.trim();
  if (text.length === 0) throw new Error("Summary cannot be empty");
  const ok = await deps.mutateHistory(sessionId, () => {
    const edited = editCompactionSummary(deps.db, sessionId, turnId, text);
    if (edited) deps.durableStore?.resyncFromTurns(sessionId);
    return edited;
  });
  if (!ok) throw new Error(`Summary ${turnId} not found in session ${sessionId}`);
}

/** Delete the exchange containing `turnId` and everything after it. */
export async function rewindChatSession(
  deps: ChatSessionLifecycleDeps,
  sessionId: string,
  turnId: number,
): Promise<{ removed: number; userMessage: string }> {
  const out = await deps.mutateHistory(sessionId, () => {
    const r = rewindChatTurns(deps.db, sessionId, turnId);
    // Proposals belong to the thread: the ones the removed turns made go with them.
    if (r) {
      deleteProposalsAfter(deps.db, sessionId, r.afterTs);
      deps.durableStore?.resyncFromTurns(sessionId);
    }
    return r;
  });
  if (!out) throw new Error(`Turn ${turnId} not found in session ${sessionId}`);
  updateSessionLastUsed(deps.db, sessionId);
  return out;
}

/** Clear a conversation (keeps session + config) and rotate the agent identity. */
export async function clearChatSession(
  deps: ChatSessionLifecycleDeps,
  sessionId: string,
): Promise<{ removed: number }> {
  await deps.approvals.forgetSession(sessionId);
  const removed = await deps.mutateHistory(sessionId, () => {
    rotateStableAgentId(deps.db, sessionId, generateTaskId());
    clearSessionState(deps.db, sessionId); // the to-do list and the carried tools
    // A cleared chat keeps no banners of the conversation it dropped (pending ones included).
    clearProposals(deps.db, sessionId);
    deps.durableStore?.clear(sessionId);
    return clearChatTurns(deps.db, sessionId);
  });
  return { removed };
}

/** Fork into a new session carrying history up to `fromEntryId` (DAG entry) or `atTurnId` (turn row). */
export async function forkChatSession(
  db: CortexDb,
  sessionId: string,
  opts: { atTurnId?: number; fromEntryId?: string; name?: string } = {},
  durableStore?: CortexDurableChatStore,
): Promise<string> {
  const source = getChatSession(db, sessionId);
  if (!source) throw new Error(`Chat session ${sessionId} not found`);
  const forkId = createChatSession(db, {
    name: opts.name ?? `${source.name} (fork)`,
    agentConfig: source.agentConfig,
    stableAgentId: generateTaskId(),
  });
  if (opts.fromEntryId !== undefined) {
    if (!durableStore) {
      deleteChatSession(db, forkId);
      throw new CortexError({ message: "Durable session store is required to fork by entry id" });
    }
    try {
      const cloned = durableStore.fork(sessionId, forkId, opts.fromEntryId);
      for (const entry of cloned) {
        if (entry.kind !== "turn") continue;
        appendChatTurn(db, {
          sessionId: forkId,
          role: entry.role,
          content: contentText(entry.content),
          tokensUsed: (entry.inputTokens ?? 0) + (entry.outputTokens ?? 0),
          ...(entry.runId ? { runId: entry.runId } : {}),
          ...(entry.inputTokens !== undefined ? { inputTokens: entry.inputTokens } : {}),
          ...(entry.outputTokens !== undefined ? { outputTokens: entry.outputTokens } : {}),
          ...(entry.role === "assistant" && entry.groundedIds !== undefined
            ? { trace: withTurnGroundedIds(undefined, entry.groundedIds) }
            : {}),
        });
      }
      copySessionState(db, sessionId, forkId);
      return forkId;
    } catch (e) {
      deleteChatSession(db, forkId);
      throw e;
    }
  }
  const copied = copyChatTurns(db, sessionId, forkId, opts.atTurnId);
  copySessionState(db, sessionId, forkId);
  if (opts.atTurnId !== undefined && copied === 0) {
    deleteChatSession(db, forkId);
    throw new Error(`Turn ${opts.atTurnId} not found in session ${sessionId}`);
  }
  if (durableStore) {
    if (opts.atTurnId === undefined) {
      durableStore.fork(sessionId, forkId);
    } else {
      const chain = extractSessionEntryChain(durableStore.getEntries(sessionId));
      const turnEntries = chain.filter((e) => e.kind === "turn");
      const cutoff = copied > 0 ? turnEntries[Math.min(copied - 1, turnEntries.length - 1)] : undefined;
      if (cutoff) durableStore.fork(sessionId, forkId, cutoff.entryId);
    }
  }
  return forkId;
}

/** Compact older turns into one summary exchange. */
export async function compactChatSession(
  deps: ChatSessionLifecycleDeps,
  sessionId: string,
  opts: { keepLast?: number } = {},
): Promise<{ collapsed: number; compacted: number; summary: string; context?: StoredContext; compaction?: StoredCompaction }> {
  const row = getChatSession(deps.db, sessionId);
  if (!row) throw new Error(`Chat session ${sessionId} not found`);
  // Default compacts everything, so the divider and summary are the final rows; an explicit keepLast keeps that many exchanges.
  const keepLast = Math.max(0, opts.keepLast ?? 0);
  const old = compactableTurns(deps.db, sessionId, keepLast);
  if (old.length === 0) return { collapsed: 0, compacted: 0, summary: "" };
  // Summarise outside the guard (slow, no history change), then apply under it.
  const raw = (await deps.summarizer(old, normalizeCortexAgentConfig(row.agentConfig))).trim();
  if (raw.length === 0) throw new Error("Compaction failed: the summary run produced no summary. History is unchanged.");
  const summary = structureCompactionSummary(raw);
  // The estimate is read under the guard too: the kept rows must be the ones compacted.
  const { collapsed, context, compaction } = await deps.mutateHistory(sessionId, () => {
    const window = latestWindowedContext(deps.db, sessionId);
    const context = compactionContextEstimate(
      compactedTranscript(deps.db, sessionId, keepLast, summary),
      window?.windowTokens,
      window?.windowEstimated === true,
    );
    const compaction = manualCompactionRecord({
      beforeTurns: getChatTurns(deps.db, sessionId),
      afterTokens: context.tokensUsed,
      count: old.length,
    });
    deleteSettledProposals(deps.db, sessionId);
    const collapsed = compactChatTurns(deps.db, sessionId, keepLast, summary, context, compaction);
    deps.durableStore?.compact(sessionId, {
      summary,
      keepLastTurns: keepLast,
      ...(compaction.tokensBefore !== undefined ? { tokensBefore: compaction.tokensBefore } : {}),
      ...(compaction.tokensAfter !== undefined ? { tokensAfter: compaction.tokensAfter } : {}),
    });
    return { collapsed, context, compaction };
  });
  return { collapsed, compacted: old.length, summary, context, compaction };
}

/** Persist one completed user/assistant exchange and bump the session's last-used stamp. */
export function persistChatTurn(
  deps: ChatSessionLifecycleDeps,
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
  deps.env.settle(sessionId); // the turn consumed its environment notice
  persistCarriedTools(deps.db, sessionId, deps.sessions.get(sessionId)?.session); // the run reported them before its reply, on every turn path
  // A tool call the model wrote as text is still what the user saw: the exchange is stored. It never
  // reaches the model again because `turnsToChatMessages` drops a shaped reply and its user row.
  const attached = deps.turnAttachments.get(sessionId);
  appendChatTurn(deps.db, {
    sessionId,
    role: "user",
    content: userMessage,
    tokensUsed: 0,
    ...(attached ? { trace: withTurnAttachments(attached) } : {}),
  });
  appendChatTurn(deps.db, {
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
  updateSessionLastUsed(deps.db, sessionId);
  // A failed run's text, or a call written as text, is not a reply: title from the user's message alone.
  maybeAutoNameSession(deps, sessionId, userMessage, trace?.outcome?.success === false || isShapedAssistantReply(reply) ? "" : reply);
}

/**
 * Auto-name: a session still called "New Chat" gets an instant title from the
 * first message, then (best-effort, in the background) a model-written one.
 * On by default; `autoName: false` in the session config opts out. A name the
 * user set or edited is never touched.
 */
export function maybeAutoNameSession(
  deps: ChatSessionLifecycleDeps,
  sessionId: string,
  userMessage: string,
  reply: string,
): void {
  const row = getChatSession(deps.db, sessionId);
  if (!row || row.name !== DEFAULT_CHAT_NAME || row.agentConfig.autoName === false) return;
  const provisional = fallbackChatTitle(userMessage);
  if (provisional === DEFAULT_CHAT_NAME) return;
  renameChatSessionInDb(deps.db, sessionId, provisional);
  void deps
    .titler(userMessage, reply, normalizeCortexAgentConfig(row.agentConfig))
    .then((raw) => {
      const title = cleanChatTitle(raw);
      const current = getChatSession(deps.db, sessionId);
      // Only upgrade our own provisional title — never overwrite a rename the user made meanwhile.
      if (title && current && current.name === provisional) renameChatSessionInDb(deps.db, sessionId, title);
    })
    .catch(() => undefined);
}
