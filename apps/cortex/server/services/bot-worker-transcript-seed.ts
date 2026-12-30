/**
 * Transcript seeding helpers for runtime subagent workers.
 * Extracted from `bot-worker-runtime-bridge.ts` to keep each service module small.
 */
import {
  appendChatTurn,
  getChatTurns,
  updateSessionLastUsed,
} from "../db/chat-queries.js";
import { oneLogMirrorFor } from "../db/one-log-backfill.js";
import type { BotWorkersDb } from "./bot-workers.js";
import type {
  RecordedWorkerReasoningStep,
  RecordedWorkerToolCall,
} from "./bot-worker-live-stream.js";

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
  const nextTools = toolsUsed.length > 0 ? toolsUsed : lastAssistant.toolsUsed;
  const nextTrace = trace ?? lastAssistant.trace;

  oneLogMirrorFor(db).upgradeLastAssistantTurn(sessionId, lastAssistant, {
    content: nextContent,
    tokensUsed: nextTokens,
    ...(nextTools !== undefined && nextTools.length > 0 ? { toolsUsed: nextTools } : {}),
    ...(nextTrace !== undefined ? { trace: nextTrace } : {}),
  });
  updateSessionLastUsed(db, sessionId);
  return false;
}
