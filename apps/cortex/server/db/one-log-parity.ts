/**
 * TEMPORARY One Log (G8) Step 2a exit-gate instrument: compares what the legacy chat history says
 * (`getLegacyChatTurns` + `getLegacyChatSessionTotals`) with what the append-only log projects
 * (`session_entries` active chain + derived `session_heads`). Zero mismatches across the five chat
 * flows is the gate for flipping reads in Step 2b; delete this file with `cortex_chat_turns` reads.
 */
import { contentText, extractSessionEntryChain, type SessionEntryMeta } from "@reactive-agents/core";
import { initSessionEntrySchema, makeSessionEntryStore } from "@reactive-agents/runtime";
import { Effect } from "effect";
import { asDatabaseLike } from "../services/chat-durable-session.js";
import { getLegacyChatSessionTotals, getLegacyChatTurns, type ChatTurnRow } from "./chat-queries.js";
import { logContentOf, logSlotsOf, type LogSlot } from "./one-log-backfill.js";
import type { CortexDb } from "./toolset-queries.js";

/** One disagreement between the legacy table and the log projection. */
export interface ParityMismatch {
  readonly sessionId: string;
  /** Slot index for a per-turn field; absent for a session-level field. */
  readonly index?: number;
  readonly field: string;
  readonly legacy: unknown;
  readonly log: unknown;
}

/** Result of {@link compareLegacyToLog}: sessions compared and every mismatch found. */
export interface ParityReport {
  readonly sessions: number;
  readonly mismatches: readonly ParityMismatch[];
}

interface HeadsDbRow {
  readonly head_entry_id: string | null;
  readonly turn_count: number;
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly cost_usd: number;
  readonly cost_known: number;
}

const COST_EPSILON = 1e-9;
const stable = (meta: SessionEntryMeta | undefined): string =>
  meta === undefined ? "" : JSON.stringify(Object.keys(meta).sort().map((k) => [k, meta[k]]));

/** Compare every legacy chat session with its log projection; `mismatches` is empty when Step 2b may flip reads. */
export function compareLegacyToLog(db: CortexDb): ParityReport {
  const dbLike = asDatabaseLike(db);
  initSessionEntrySchema(dbLike);
  const store = makeSessionEntryStore(dbLike);
  const sessionIds = (db.prepare(`SELECT session_id FROM cortex_chat_sessions ORDER BY session_id`).all() as Array<{ session_id: string }>).map((r) => r.session_id);
  const mismatches: ParityMismatch[] = [];
  for (const sessionId of sessionIds) {
    const miss = (field: string, legacy: unknown, log: unknown, index?: number): void => {
      mismatches.push({ sessionId, field, legacy, log, ...(index !== undefined ? { index } : {}) });
    };
    const legacy = getLegacyChatTurns(db, sessionId);
    const totals = getLegacyChatSessionTotals(db, sessionId);
    const chain = extractSessionEntryChain(Effect.runSync(store.listSessionEntries(sessionId)));
    const slots = logSlotsOf(chain);
    if (slots.length !== legacy.length) miss("turnCount", legacy.length, slots.length);
    for (let i = 0; i < Math.min(legacy.length, slots.length); i++) compareTurn(legacy[i]!, slots[i]!, (f, l, g) => miss(f, l, g, i));

    const compacted = slots.some((s) => s.entry === undefined);
    const heads = db.prepare(`SELECT head_entry_id, turn_count, tokens_in, tokens_out, cost_usd, cost_known FROM session_heads WHERE session_id = ?`).get(sessionId) as HeadsDbRow | null | undefined;
    const headId = chain.length > 0 ? chain[chain.length - 1]!.entryId : null;
    if ((heads?.head_entry_id ?? null) !== headId) miss("heads.headEntryId", headId, heads?.head_entry_id ?? null);
    if (Math.abs((heads?.cost_usd ?? 0) - totals.costUsd) > COST_EPSILON) miss("totals.costUsd", totals.costUsd, heads?.cost_usd ?? 0);
    if ((heads === null || heads === undefined ? true : heads.cost_known === 1) !== totals.costKnown) miss("totals.costKnown", totals.costKnown, heads?.cost_known === 1);
    if (compacted) continue; // a compaction row drops the collapsed rows' token split; cost and head still compare above
    const turnEntries = chain.flatMap((e) => (e.kind === "turn" ? [e] : []));
    if ((heads?.turn_count ?? 0) !== legacy.length) miss("heads.turnCount", legacy.length, heads?.turn_count ?? 0);
    if ((heads?.tokens_in ?? 0) !== totals.tokensIn) miss("totals.tokensIn", totals.tokensIn, heads?.tokens_in ?? 0);
    if ((heads?.tokens_out ?? 0) !== totals.tokensOut) miss("totals.tokensOut", totals.tokensOut, heads?.tokens_out ?? 0);
    const loggedTokens = turnEntries.reduce((sum, e) => sum + (typeof e.traceMeta?.tokensUsed === "number" ? e.traceMeta.tokensUsed : 0), 0);
    if (loggedTokens !== totals.tokens) miss("totals.tokens", totals.tokens, loggedTokens);
  }
  return { sessions: sessionIds.length, mismatches };
}

function compareTurn(row: ChatTurnRow, slot: LogSlot, miss: (field: string, legacy: unknown, log: unknown) => void): void {
  if (row.role !== slot.role) miss("role", row.role, slot.role);
  const entry = slot.entry;
  if (entry === undefined) {
    if (logContentOf(row) !== slot.virtualContent) miss("content", logContentOf(row), slot.virtualContent);
    return;
  }
  if (logContentOf(row) !== contentText(entry.content)) miss("content", logContentOf(row), contentText(entry.content));
  if ((row.provider ?? undefined) !== entry.provider) miss("provider", row.provider, entry.provider);
  if ((row.model ?? undefined) !== entry.model) miss("model", row.model, entry.model);
  if (Math.abs(row.costUsd - (entry.costUsd ?? 0)) > COST_EPSILON) miss("costUsd", row.costUsd, entry.costUsd ?? 0);
  if (row.costKnown !== (entry.costKnown ?? true)) miss("costKnown", row.costKnown, entry.costKnown ?? true);
  if (row.tokensIn !== undefined ? Math.trunc(row.tokensIn) !== entry.inputTokens : entry.inputTokens !== undefined) miss("inputTokens", row.tokensIn, entry.inputTokens);
  if (row.tokensOut !== undefined ? Math.trunc(row.tokensOut) !== entry.outputTokens : entry.outputTokens !== undefined) miss("outputTokens", row.tokensOut, entry.outputTokens);
  if ((row.runId ?? undefined) !== entry.runId) miss("runId", row.runId, entry.runId);
  const rowContext: SessionEntryMeta | undefined = row.context === undefined ? undefined : Object.fromEntries(Object.entries(row.context).filter(([, v]) => v !== undefined && v !== false)) as SessionEntryMeta;
  if (stable(rowContext) !== stable(entry.context)) miss("context", rowContext, entry.context);
  if (row.tokensUsed !== entry.traceMeta?.tokensUsed) miss("tokensUsed", row.tokensUsed, entry.traceMeta?.tokensUsed);
  if ((row.incomplete === true) !== (entry.traceMeta?.incomplete === true)) miss("incomplete", row.incomplete, entry.traceMeta?.incomplete);
  if ((row.continuedFrom ?? undefined) !== entry.traceMeta?.continuedFrom) miss("continuedFrom", row.continuedFrom, entry.traceMeta?.continuedFrom);
}
