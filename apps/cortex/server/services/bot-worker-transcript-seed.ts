/**
 * Transcript seeding and alias-lineage helpers for runtime subagent workers.
 * Extracted from `bot-worker-runtime-bridge.ts` to keep each service module small.
 */
import {
  appendChatTurn,
  getChatTurns,
  updateSessionLastUsed,
} from "../db/chat-queries.js";
import {
  findBotWorkerBySubAgentId,
  type BotWorkerRecord,
  type BotWorkersDb,
} from "./bot-workers.js";
import type {
  RecordedWorkerReasoningStep,
  RecordedWorkerToolCall,
} from "./bot-worker-live-stream.js";

const MAX_SUBAGENT_ALIASES = 128;

/** Maps continued child attempt runIds to their canonical persisted worker `subAgentId`. */
const subAgentAliasToCanonical = new Map<string, string>();

/** Record that a continuation attempt runId aliases a canonical persisted `subAgentId`. */
export function recordSubAgentAlias(aliasId: string, canonicalId: string): void {
  if (!aliasId || !canonicalId || aliasId === canonicalId) return;
  subAgentAliasToCanonical.set(aliasId, canonicalId);
  while (subAgentAliasToCanonical.size > MAX_SUBAGENT_ALIASES) {
    const oldest = subAgentAliasToCanonical.keys().next();
    if (oldest.done) break;
    subAgentAliasToCanonical.delete(oldest.value);
  }
}

/** Clear recorded subagent continuation aliases (intended for unit tests). */
export function resetSubAgentAliases(): void {
  subAgentAliasToCanonical.clear();
}

/** Resolve the canonical `subAgentId` for a runtime event carrying optional `continuedFrom`. */
export function resolveCanonicalSubId(subAgentId: string, continuedFrom?: string): string {
  const direct = subAgentAliasToCanonical.get(subAgentId);
  if (direct) return direct;
  if (continuedFrom) {
    return subAgentAliasToCanonical.get(continuedFrom) ?? continuedFrom;
  }
  return subAgentId;
}

/** Locate an existing persisted worker by canonical `subAgentId`, raw `subAgentId`, or `continuedFrom`. */
export function findExistingWorkerForSubAgent(
  db: BotWorkersDb,
  subAgentId: string,
  parentBotId?: string,
  continuedFrom?: string,
): BotWorkerRecord | null {
  const canonical = resolveCanonicalSubId(subAgentId, continuedFrom);
  return (
    findBotWorkerBySubAgentId(db, canonical, parentBotId) ??
    (subAgentId !== canonical ? findBotWorkerBySubAgentId(db, subAgentId, parentBotId) : null) ??
    (continuedFrom && continuedFrom !== canonical
      ? findBotWorkerBySubAgentId(db, continuedFrom, parentBotId)
      : null)
  );
}

/** Seed the initial user task prompt turn into a worker's drill-in session once. */
export function ensureWorkerTaskSeed(
  db: BotWorkersDb,
  sessionId: string,
  task: string | undefined,
): void {
  const trimmed = task?.trim();
  if (!trimmed) return;
  const existing = getChatTurns(db, sessionId);
  if (existing.some((t) => t.role === "user")) return;
  appendChatTurn(db, {
    sessionId,
    role: "user",
    content: trimmed,
    tokensUsed: 0,
  });
  updateSessionLastUsed(db, sessionId);
}

/** Sum persisted turn token usage across all attempts in a worker's drill-in session. */
export function sumWorkerSessionTokens(db: BotWorkersDb, sessionId: string): number {
  let total = 0;
  for (const t of getChatTurns(db, sessionId)) {
    if (typeof t.tokensUsed === "number" && Number.isFinite(t.tokensUsed) && t.tokensUsed > 0) {
      total += t.tokensUsed;
    }
  }
  return total;
}

/**
 * Append a fresh assistant turn for a new attempt (when the latest turn is not an assistant turn),
 * or upgrade the latest assistant turn in place when duplicate settlement events arrive for the
 * same attempt. Returns `true` when a new assistant turn was appended.
 */
export function upsertWorkerAssistantSeed(
  db: BotWorkersDb,
  sessionId: string,
  opts: {
    readonly content: string;
    readonly tokensUsed?: number | undefined;
    readonly toolsUsed?: readonly string[] | undefined;
    readonly toolCalls?: readonly RecordedWorkerToolCall[] | undefined;
    readonly reasoningSteps?: readonly RecordedWorkerReasoningStep[] | undefined;
  },
): boolean {
  const content = opts.content.trim();
  const toolCalls = opts.toolCalls ?? [];
  const reasoningSteps = opts.reasoningSteps ?? [];
  const toolsUsed =
    opts.toolsUsed && opts.toolsUsed.length > 0
      ? [...new Set(opts.toolsUsed)]
      : [...new Set(toolCalls.map((c) => c.name))];
  const trace =
    toolCalls.length > 0 || reasoningSteps.length > 0
      ? { reasoningSteps, toolCalls }
      : undefined;

  const existing = getChatTurns(db, sessionId);
  const lastTurn = existing.at(-1);
  if (!lastTurn || lastTurn.role !== "assistant") {
    if (!content && toolCalls.length === 0 && reasoningSteps.length === 0) return false;
    appendChatTurn(db, {
      sessionId,
      role: "assistant",
      content: content || "Subagent completed.",
      tokensUsed: opts.tokensUsed ?? 0,
      ...(toolsUsed.length > 0 ? { toolsUsed } : {}),
      ...(trace ? { trace } : {}),
    });
    updateSessionLastUsed(db, sessionId);
    return true;
  }

  const lastAssistant = lastTurn;
  const prevEmpty =
    !lastAssistant.content.trim() || lastAssistant.content.trim() === "Subagent completed.";
  const shouldUpdateContent = prevEmpty && content.length > 0;
  const prevTrace = lastAssistant.trace as
    | { reasoningSteps?: readonly unknown[]; toolCalls?: readonly unknown[] }
    | undefined;
  const prevStepsLen = prevTrace?.reasoningSteps?.length ?? 0;
  const prevCallsLen = prevTrace?.toolCalls?.length ?? 0;
  const shouldUpdateTrace =
    trace !== undefined &&
    (!prevTrace || reasoningSteps.length > prevStepsLen || toolCalls.length > prevCallsLen);
  const nextTokens = Math.max(lastAssistant.tokensUsed, opts.tokensUsed ?? 0);
  const shouldUpdateTokens = nextTokens > lastAssistant.tokensUsed;
  if (!shouldUpdateContent && !shouldUpdateTrace && !shouldUpdateTokens) return false;

  const nextContent = shouldUpdateContent ? content : lastAssistant.content;
  const nextTools =
    toolsUsed.length > 0
      ? JSON.stringify(toolsUsed)
      : JSON.stringify(lastAssistant.toolsUsed ?? []);
  const nextTrace = trace
    ? JSON.stringify(trace)
    : lastAssistant.trace
      ? JSON.stringify(lastAssistant.trace)
      : null;

  db.prepare(
    `UPDATE cortex_chat_turns
     SET content = ?, tokens_used = ?, tools_json = ?, trace_json = ?
     WHERE id = ?`,
  ).run(nextContent, nextTokens, nextTools, nextTrace, lastAssistant.id);
  updateSessionLastUsed(db, sessionId);
  return false;
}
