/**
 * Chat approvals: a chat turn that paused on a durable approval gate.
 *
 * With `durableRuns` + an approval policy, a chat turn's run checkpoints and pauses
 * before the gated tool (`StreamCompleted.pendingApproval`). This module:
 *   - holds the paused turn as a `chat_pending_approvals` row (the user message stays
 *     here, not in the thread, until a reply exists, so history alternation holds),
 *   - registers it in the shared `durableApprovals` registry as an owner-managed entry,
 *     so `GET /api/runs/pending-approvals` lists it and the desk approve/deny routes
 *     reach it,
 *   - resolves it: `approveRun` / `denyRun` on the session's agent, then the resumed
 *     output lands as the assistant reply of the paused exchange.
 *
 * Restart: rows survive; `restore()` re-registers them at boot. Resolving after a
 * restart rebuilds the session agent and resumes from the durable store, which works
 * as long as the session's agent config (hence the durable config hash) is unchanged.
 *
 * A turn can also pause on `request_user_input` (`pendingInteraction`). That pause is
 * held the same way in `chat_pending_interactions` (not registered for the desk
 * approval list: it is a question, not a gate). `respond()` resumes the run with the
 * user's answer via `respondToInteraction`; the question and the answer land in the
 * thread as their own exchange, so history alternation holds and the next turn sees
 * them. Pauses chain: an approval can resume into a question and back.
 */
import { Effect } from "effect";
import type { Database } from "bun:sqlite";
import type { AgentResult, ReactiveAgent } from "@reactive-agents/runtime";
import type {
  InteractionQuestion,
  PauseReasonKind,
  PendingApprovalBatch,
  TrustGrantApprovalPayload,
} from "@reactive-agents/core";
import { closeHeldChatRun } from "../db/held-run-close.js";
import { runEventStream } from "./chat-resume-stream.js";
import type { ChatStreamEvent } from "./chat-detached-turn.js";
import type { StrategyStepLog } from "./strategy-steps.js";
import { decodePausedLeg, encodePausedLeg, projectPausedLeg } from "./chat-paused-leg.js";
import { TurnTraceRecorder, turnOutcomeOf, withTurnOutcome, type StoredTurnTrace } from "./chat-turn-trace.js";
import { durableApprovals, type ApprovalDecision, type DecideOptions, type DecideResult, type PendingGate } from "./durable-approvals.js";
import { cortexLog } from "../cortex-log.js";
import { emitResourceChanged } from "./resource-events.js";
import { checkInteractionAnswer, questionsOfPending } from "./interaction-answers.js";
import { makeSqliteTrustGrantStore } from "./sqlite-trust-grant-store.js";

/** A paused chat turn, as the REST API returns it. */
export interface ChatPendingApproval {
  readonly runId: string;
  readonly sessionId: string;
  readonly userMessage: string;
  readonly gateId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly createdAt: number;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly effect?: string;
  readonly reason?: string;
  readonly batch?: PendingApprovalBatch;
  readonly expiredGrantId?: string;
  readonly callsUsed?: number;
  readonly maxCalls?: number;
  readonly judgeRationale?: string;
  /** Folded pre-pause trace projected from `leg_events_json` so pre-pause tool calls and thinking stay visible while paused and after reload. */
  readonly pausedTurnTrace?: StoredTurnTrace;
  /** Bounded pre-pause narration streamed before the approval pause (absent when none). */
  readonly pausedNarration?: string;
}

/** A chat turn paused on `request_user_input`, as the REST API returns it. */
export interface ChatPendingInteraction {
  readonly runId: string;
  readonly sessionId: string;
  /** What the user last said before the question: the original message, or their previous answer. */
  readonly userMessage: string;
  readonly interactionId: string;
  /** `form` | `choice` | `confirmation` (the tool's enum; other strings are shown as free text). */
  readonly kind: string;
  readonly prompt: string;
  readonly schema: unknown;
  /** Typed questions of a structured ask (from the persisted schema); absent for a legacy `kind` + `schema` one. Answer with an id-keyed map. */
  readonly questions?: readonly InteractionQuestion[];
  readonly createdAt: number;
}

/** The pause descriptors a run result or `StreamCompleted` event can carry. */
export interface PauseCarrier {
  readonly pendingApproval?: AgentResult["pendingApproval"];
  readonly pendingInteraction?: AgentResult["pendingInteraction"];
}

/** The agent surface resolution needs. */
export type ApprovableAgent = Pick<ReactiveAgent, "approveRun" | "denyRun" | "respondToInteraction"> &
  /** Continue a loop-stopped run (`chat-resume.ts`): the same durable agent resumes it. */
  Pick<ReactiveAgent, "resumeRun"> &
  /** The agent's own event bus, followed while a decided run works (live turn). */
  Partial<Pick<ReactiveAgent, "subscribe" | "listPendingApprovals">>;

/** What chat approvals need from the chat session service (injected; no hidden globals). */
export interface ChatApprovalHost {
  /** Take the session's turn guard; throws `ChatSessionBusyError` when a turn is in flight. */
  acquireTurn(sessionId: string): () => void;
  /** The session's agent: the cached one, or rebuilt from the stored config. */
  agentFor(sessionId: string): Promise<ApprovableAgent>;
  /** The agent id the session reports under (its stable id). */
  agentIdFor(sessionId: string): string | undefined;
  /**
   * Persist an exchange (user message + reply). `result` carries tokens, cost and run id;
   * it is absent for the agent's question half of an answered `request_user_input`.
   */
  persistExchange(sessionId: string, userMessage: string, reply: string, result: AgentResult | undefined, toolsUsed: readonly string[], trace?: StoredTurnTrace): void;
  /** Drop the cached agent so the next turn rebuilds history from the DB. */
  evict(sessionId: string): Promise<void>;
  /** The session's strategy-step log (its cached agent's), so a decided run's strategy card is streamed and stored like a normal turn's. */
  strategyStepsOf?(sessionId: string): StrategyStepLog | undefined;
}

/** Outcome of {@link ChatApprovals.resolve}. */
export type ChatApprovalOutcome =
  | { readonly ok: true; readonly status: "completed"; readonly reply: string; readonly success: boolean }
  | { readonly ok: true; readonly status: "awaiting-approval"; readonly pending: ChatPendingApproval }
  | { readonly ok: true; readonly status: "awaiting-interaction"; readonly pending: ChatPendingInteraction }
  | { readonly ok: false; readonly code: "not-found" | "busy" | "failed"; readonly message: string };

/** A decision started as a live turn: its stream events, ready for a detached turn. */
export type ChatApprovalStart =
  | { readonly ok: true; readonly message: string; readonly events: AsyncGenerator<ChatStreamEvent> }
  | { readonly ok: false; readonly code: "not-found" | "busy" | "failed"; readonly message: string };

/** Denial reason sent to the run when the user gives none. */
export const DEFAULT_DENY_REASON = "Denied by the user in Cortex chat.";

/** Reason sent to a gate released because its turn was dismissed or stopped. */
const DISMISS_REASON = "The user ended this turn in Cortex.";

interface Row {
  run_id: string;
  session_id: string;
  user_message: string;
  gate_id: string;
  tool_name: string;
  args_json: string;
  created_at: number;
  /** The paused turn's first-leg stream events (JSON), absent on rows held without them. */
  leg_events_json?: string | null;
  /** Structured pause metadata (pauseReasonKind, effect, reason, batch, expiredGrantId, judgeRationale). */
  meta_json?: string | null;
}

type PendingMeta = Pick<
  ChatPendingApproval,
  "pauseReasonKind" | "effect" | "reason" | "batch" | "expiredGrantId" | "callsUsed" | "maxCalls" | "judgeRationale"
>;

const rowToPending = (r: Row): ChatPendingApproval => {
  let args: unknown = null;
  try {
    args = JSON.parse(r.args_json) as unknown;
  } catch {
    args = r.args_json;
  }
  let meta: PendingMeta = {};
  if (r.meta_json) {
    try {
      const parsed = JSON.parse(r.meta_json) as PendingMeta;
      if (parsed && typeof parsed === "object") meta = parsed;
    } catch {
      meta = {};
    }
  }
  const projected = projectPausedLeg(r.leg_events_json);
  return {
    runId: r.run_id,
    sessionId: r.session_id,
    userMessage: r.user_message,
    gateId: r.gate_id,
    toolName: r.tool_name,
    args,
    createdAt: r.created_at,
    ...(meta.pauseReasonKind !== undefined ? { pauseReasonKind: meta.pauseReasonKind } : {}),
    ...(meta.effect !== undefined ? { effect: meta.effect } : {}),
    ...(meta.reason !== undefined ? { reason: meta.reason } : {}),
    ...(meta.batch !== undefined ? { batch: meta.batch } : {}),
    ...(meta.expiredGrantId !== undefined ? { expiredGrantId: meta.expiredGrantId } : {}),
    ...(meta.callsUsed !== undefined ? { callsUsed: meta.callsUsed } : {}),
    ...(meta.maxCalls !== undefined ? { maxCalls: meta.maxCalls } : {}),
    ...(meta.judgeRationale !== undefined ? { judgeRationale: meta.judgeRationale } : {}),
    ...(projected.pausedTurnTrace !== undefined ? { pausedTurnTrace: projected.pausedTurnTrace } : {}),
    ...(projected.pausedNarration !== undefined ? { pausedNarration: projected.pausedNarration } : {}),
  };
};

interface InteractionRow {
  run_id: string;
  session_id: string;
  user_message: string;
  interaction_id: string;
  kind: string;
  prompt: string;
  schema_json: string;
  created_at: number;
}

const rowToInteraction = (r: InteractionRow): ChatPendingInteraction => {
  let schema: unknown = {};
  try {
    schema = JSON.parse(r.schema_json) as unknown;
  } catch {
    schema = {};
  }
  const questions = questionsOfPending({ schema });
  return {
    runId: r.run_id,
    sessionId: r.session_id,
    userMessage: r.user_message,
    interactionId: r.interaction_id,
    kind: r.kind,
    prompt: r.prompt,
    schema,
    ...(questions.length > 0 ? { questions } : {}),
    createdAt: r.created_at,
  };
};

/** Shown when a failed resume carries no message of its own (a server `{ error: "" }` reaches the UI as nothing). */
export const FALLBACK_RESUME_ERROR = "Could not resume this run";

/** The error's own message, or {@link FALLBACK_RESUME_ERROR} when it is empty or blank. */
export const errorMessage = (e: unknown): string => {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.trim() === "" ? FALLBACK_RESUME_ERROR : msg;
};

const showValue = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "Yes" : "No";
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};

/**
 * The user's answer to a `request_user_input` question as it lands in the thread:
 * text as typed, a confirmation as Yes / No, form values one `name: value` per line.
 * A structured answer map reads as `question: answer` per line (a choice shows its
 * option label), in the order the questions were asked.
 */
export function answerText(value: unknown, questions?: readonly InteractionQuestion[]): string {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const map = value as Record<string, unknown>;
    if (questions !== undefined && questions.length > 0) {
      return questions
        .filter((q) => map[q.id] !== undefined)
        .map((q) => {
          const labelOf = (v: unknown): string => (typeof v === "string" ? (q.options?.find((o) => o.value === v)?.label ?? v) : showValue(v));
          const a = map[q.id];
          return `${q.prompt}: ${Array.isArray(a) ? a.map(labelOf).join(", ") : labelOf(a)}`;
        })
        .join("\n");
    }
    return Object.entries(map)
      .map(([k, v]) => `${k}: ${showValue(v)}`)
      .join("\n");
  }
  if (Array.isArray(value)) return value.map(showValue).join(", ");
  return value === null || value === undefined ? "" : showValue(value);
}

/**
 * The reply a resumed run lands in the thread. A run that paused to ask the user
 * (`request_user_input`) has only a placeholder `output`; in chat its question IS the
 * reply, and the user answers with their next message.
 */
export function replyOf(result: Pick<AgentResult, "output" | "status" | "pendingInteraction">): string {
  if (result.status === "awaiting-interaction" && result.pendingInteraction?.prompt) return result.pendingInteraction.prompt;
  return result.output;
}

export class ChatApprovals {
  constructor(
    private readonly db: Database,
    private readonly host: ChatApprovalHost,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs whose decision is being carried out as a live turn: decided, not yet landed. */
  private readonly resolving = new Set<string>();

  /** Paused turns of a session, oldest first (a turn already decided and running on is not paused any more). */
  list(sessionId: string): ChatPendingApproval[] {
    const rows = this.db
      .prepare(`SELECT * FROM chat_pending_approvals WHERE session_id = ? ORDER BY created_at ASC, run_id ASC`)
      .all(sessionId) as Row[];
    return rows.map(rowToPending).filter((p) => !this.resolving.has(p.runId));
  }

  /** Turns of a session paused on `request_user_input`, oldest first. */
  listInteractions(sessionId: string): ChatPendingInteraction[] {
    const rows = this.db
      .prepare(`SELECT * FROM chat_pending_interactions WHERE session_id = ? ORDER BY created_at ASC, run_id ASC`)
      .all(sessionId) as InteractionRow[];
    return rows.map(rowToInteraction);
  }

  /** True when the session has a paused turn of either kind (new turns are refused until it is resolved). */
  hasPending(sessionId: string): boolean {
    return (
      this.db.prepare(`SELECT 1 FROM chat_pending_approvals WHERE session_id = ? LIMIT 1`).get(sessionId) != null ||
      this.db.prepare(`SELECT 1 FROM chat_pending_interactions WHERE session_id = ? LIMIT 1`).get(sessionId) != null
    );
  }

  private get(sessionId: string, runId: string): ChatPendingApproval | undefined {
    const row = this.db
      .prepare(`SELECT * FROM chat_pending_approvals WHERE session_id = ? AND run_id = ?`)
      .get(sessionId, runId) as Row | null;
    return row ? rowToPending(row) : undefined;
  }

  private getInteraction(sessionId: string, runId: string): ChatPendingInteraction | undefined {
    const row = this.db
      .prepare(`SELECT * FROM chat_pending_interactions WHERE session_id = ? AND run_id = ?`)
      .get(sessionId, runId) as InteractionRow | null;
    return row ? rowToInteraction(row) : undefined;
  }

  /** Record a turn paused on `request_user_input`. */
  onInteractionPaused(
    sessionId: string,
    userMessage: string,
    p: NonNullable<AgentResult["pendingInteraction"]>,
  ): ChatPendingInteraction {
    this.db
      .prepare(
        `INSERT INTO chat_pending_interactions (run_id, session_id, user_message, interaction_id, kind, prompt, schema_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET user_message = excluded.user_message, interaction_id = excluded.interaction_id,
           kind = excluded.kind, prompt = excluded.prompt, schema_json = excluded.schema_json`,
      )
      .run(p.runId, sessionId, userMessage, p.interactionId, p.kind, p.prompt, JSON.stringify(p.schema ?? {}), this.now());
    emitResourceChanged("interactions", "paused", p.runId);
    return this.getInteraction(sessionId, p.runId)!;
  }

  /**
   * Hold a turn whose run paused (approval gate or `request_user_input`) instead of
   * saving its placeholder output as a reply. Returns true when it held one; the
   * caller then persists nothing for the turn.
   */
  holdIfPaused(sessionId: string, userMessage: string, done: PauseCarrier, leg?: Pick<TurnTraceRecorder, "replayEvents">): boolean {
    if (done.pendingApproval) {
      this.onPaused(sessionId, userMessage, done.pendingApproval, leg?.replayEvents());
      return true;
    }
    if (done.pendingInteraction) {
      this.onInteractionPaused(sessionId, userMessage, done.pendingInteraction);
      return true;
    }
    return false;
  }

  /** Record a paused turn and register it for the desk approval list. */
  onPaused(sessionId: string, userMessage: string, gate: PendingGate & { readonly runId: string }, legEvents?: readonly ChatStreamEvent[]): ChatPendingApproval {
    const meta: PendingMeta = {
      ...(gate.pauseReasonKind !== undefined ? { pauseReasonKind: gate.pauseReasonKind } : {}),
      ...(gate.effect !== undefined ? { effect: gate.effect } : {}),
      ...(gate.reason !== undefined ? { reason: gate.reason } : {}),
      ...(gate.batch !== undefined ? { batch: gate.batch } : {}),
      ...(gate.expiredGrantId !== undefined ? { expiredGrantId: gate.expiredGrantId } : {}),
      ...(gate.callsUsed !== undefined ? { callsUsed: gate.callsUsed } : {}),
      ...(gate.maxCalls !== undefined ? { maxCalls: gate.maxCalls } : {}),
      ...(gate.judgeRationale !== undefined ? { judgeRationale: gate.judgeRationale } : {}),
    };
    const metaJson = Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;
    // A hold without events (the blocking paths) keeps what an earlier hold of the same run stored.
    this.db
      .prepare(
        `INSERT INTO chat_pending_approvals (run_id, session_id, user_message, gate_id, tool_name, args_json, created_at, leg_events_json, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET gate_id = excluded.gate_id, tool_name = excluded.tool_name, args_json = excluded.args_json,
           leg_events_json = COALESCE(excluded.leg_events_json, leg_events_json),
           meta_json = COALESCE(excluded.meta_json, meta_json)`,
      )
      .run(gate.runId, sessionId, userMessage, gate.gateId, gate.toolName, JSON.stringify(gate.args ?? null), this.now(), legEvents ? (encodePausedLeg(legEvents) ?? null) : null, metaJson);
    const pending = this.get(sessionId, gate.runId)!;
    this.register(pending);
    return pending;
  }

  /** Re-register every stored paused turn (server boot). Returns how many. */
  restore(): number {
    const rows = this.db.prepare(`SELECT * FROM chat_pending_approvals ORDER BY created_at ASC`).all() as Row[];
    for (const r of rows) this.register(rowToPending(r));
    return rows.length;
  }

  private register(p: ChatPendingApproval): void {
    durableApprovals.register({
      agentId: this.host.agentIdFor(p.sessionId) ?? p.sessionId,
      durableRunId: p.runId,
      startedAt: p.createdAt,
      owner: {
        kind: "chat",
        sessionId: p.sessionId,
        gate: {
          gateId: p.gateId,
          toolName: p.toolName,
          args: p.args,
          ...(p.pauseReasonKind !== undefined ? { pauseReasonKind: p.pauseReasonKind } : {}),
          ...(p.effect !== undefined ? { effect: p.effect } : {}),
          ...(p.reason !== undefined ? { reason: p.reason } : {}),
          ...(p.batch !== undefined ? { batch: p.batch } : {}),
          ...(p.expiredGrantId !== undefined ? { expiredGrantId: p.expiredGrantId } : {}),
          ...(p.callsUsed !== undefined ? { callsUsed: p.callsUsed } : {}),
          ...(p.maxCalls !== undefined ? { maxCalls: p.maxCalls } : {}),
          ...(p.judgeRationale !== undefined ? { judgeRationale: p.judgeRationale } : {}),
        },
        decide: (decision, reason, opts) =>
          decision === "denied" && opts?.stop === true
            ? this.denyAndStop(p.sessionId, p.runId, reason)
            : this.decideInBackground(p.sessionId, p.runId, decision, reason, opts),
      },
    });
  }

  /**
   * Take a desk decision (`POST /api/runs/:runId/approve|deny`) and answer: the gate leaves the pending
   * list now and the resumed run goes on by itself, landing its reply (or its next gate) when it ends.
   * The request never waits for the run: a run can work for minutes after it is told no.
   * `busy` when the chat has a turn in flight; the turn stays paused where it was.
   */
  private normalizeGrant(
    sessionId: string,
    grant: TrustGrantApprovalPayload | undefined,
  ): TrustGrantApprovalPayload | undefined {
    if (!grant) return undefined;
    const ownerFallback =
      grant.scope === "bot"
        ? (this.host.agentIdFor(sessionId) ?? sessionId)
        : grant.scope === "global"
          ? "global"
          : sessionId;
    const { workspaceRoot, ...rest } = grant;
    // Never stamp a per-session scratch workspaceRoot onto a global grant (matches across all sessions).
    const keepWorkspace =
      grant.scope !== "global" || grant.target.startsWith("path:");
    return {
      ...rest,
      scopeOwnerId: grant.scopeOwnerId ?? ownerFallback,
      ...(keepWorkspace && workspaceRoot !== undefined && workspaceRoot.trim().length > 0
        ? { workspaceRoot }
        : {}),
    };
  }

  private async persistGrant(sessionId: string, grant: TrustGrantApprovalPayload | undefined): Promise<void> {
    const normalized = this.normalizeGrant(sessionId, grant);
    if (!normalized) return;
    const store = makeSqliteTrustGrantStore(this.db);
    const id = await Effect.runPromise(
      store
        .upsert({
          scope: normalized.scope,
          scopeOwnerId: normalized.scopeOwnerId ?? (normalized.scope === "global" ? "global" : sessionId),
          ...(normalized.workspaceRoot !== undefined ? { workspaceRoot: normalized.workspaceRoot } : {}),
          target: normalized.target,
          ...(normalized.effectCeiling !== undefined ? { effectCeiling: normalized.effectCeiling } : {}),
          ...(normalized.annotationsHash !== undefined ? { annotationsHash: normalized.annotationsHash } : {}),
          ...(normalized.mcpTrustMode !== undefined ? { mcpTrustMode: normalized.mcpTrustMode } : {}),
          ...(normalized.expiresAt !== undefined ? { expiresAt: normalized.expiresAt } : {}),
          ...(normalized.ttlMs !== undefined ? { ttlMs: normalized.ttlMs } : {}),
          ...(normalized.maxCalls !== undefined ? { maxCalls: normalized.maxCalls } : {}),
          ...(normalized.maxCost !== undefined ? { maxCost: normalized.maxCost } : {}),
          ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
        })
        .pipe(
          Effect.map((g) => g.id),
          Effect.catchAll(() => Effect.succeed(undefined)),
        ),
    );
    if (id) emitResourceChanged("trust", "grant", id);
  }

  private async decideInBackground(sessionId: string, runId: string, decision: ApprovalDecision, reason?: string, opts?: DecideOptions): Promise<DecideResult> {
    const pending = this.get(sessionId, runId);
    if (!pending) return { ok: false, code: "not-found", message: `No paused turn ${runId} in session ${sessionId}` };
    if (this.resolving.has(runId)) return { ok: false, code: "busy", message: "This approval is already being carried out." };
    let release: () => void;
    try {
      release = this.host.acquireTurn(sessionId);
    } catch (e) {
      return { ok: false, code: "busy", message: errorMessage(e) };
    }
    this.resolving.add(runId);
    await durableApprovals.finalize(runId);
    void (async () => {
      try {
        const out = await this.carryOut(pending, decision, reason, opts);
        // The run could not start: the turn is still paused where it was.
        if (!out.ok && this.get(sessionId, runId)) this.register(pending);
      } catch (e) {
        cortexLog("warn", "chat", "desk decision could not be carried out", { runId, error: errorMessage(e) });
        if (this.get(sessionId, runId)) this.register(pending);
      } finally {
        this.resolving.delete(runId);
        release();
      }
    })();
    return { ok: true };
  }

  /**
   * Deny a paused turn and end it: no model call follows. The held exchange lands in the thread with a
   * plain stop line, the run ends `stopped`, and any gate the session still holds is released.
   */
  async denyAndStop(sessionId: string, runId: string, reason?: string): Promise<DecideResult> {
    const pending = this.get(sessionId, runId);
    if (!pending) return { ok: false, code: "not-found", message: `No paused turn ${runId} in session ${sessionId}` };
    if (this.resolving.has(runId)) return { ok: false, code: "busy", message: "This approval is already being carried out." };
    await this.dismiss(sessionId, runId);
    const why = reason?.trim() ? ` (${reason.trim()})` : "";
    this.host.persistExchange(sessionId, pending.userMessage, `Stopped: you denied ${pending.toolName}${why}. The turn ended and the call did not run.`, undefined, []);
    await this.host.evict(sessionId);
    return { ok: true };
  }

  /** Drop a paused turn (approval or question) without resuming it (the user gave up on it). */
  async dismiss(sessionId: string, runId: string): Promise<boolean> {
    const heldAt = this.heldAtOf(runId);
    const a = this.db.prepare(`DELETE FROM chat_pending_approvals WHERE session_id = ? AND run_id = ?`).run(sessionId, runId);
    const i = this.db.prepare(`DELETE FROM chat_pending_interactions WHERE session_id = ? AND run_id = ?`).run(sessionId, runId);
    await durableApprovals.finalize(runId);
    // Nothing will resume it: the run ends `stopped` now, not at the next boot (`closeOrphanedChatRuns`).
    closeHeldChatRun(this.db, { sessionId, durableRunId: runId, heldAt: heldAt ?? this.now() }, "stopped", this.now());
    // A gate the run still holds elsewhere (a sub-agent's live wait) ends with it, so nothing stays pending.
    await durableApprovals.endLiveGatesOf(sessionId, DISMISS_REASON);
    return a.changes + i.changes > 0;
  }

  /** When the turn was held (approval or question row), for matching it to its run row. */
  private heldAtOf(runId: string): number | undefined {
    const a = this.db.prepare(`SELECT created_at FROM chat_pending_approvals WHERE run_id = ?`).get(runId) as { created_at: number } | null;
    const i = this.db.prepare(`SELECT created_at FROM chat_pending_interactions WHERE run_id = ?`).get(runId) as { created_at: number } | null;
    return a?.created_at ?? i?.created_at;
  }

  /** Forget every paused turn of a session (session deleted / cleared). */
  async forgetSession(sessionId: string): Promise<void> {
    for (const p of [...this.list(sessionId), ...this.listInteractions(sessionId)]) await this.dismiss(sessionId, p.runId);
  }

  /**
   * Approve or deny a paused turn. The run resumes from its checkpoint; a re-pause on
   * another gate updates the row, completion lands the reply in the thread.
   */
  async resolve(sessionId: string, runId: string, decision: ApprovalDecision, reason?: string, opts?: Pick<DecideOptions, "grant" | "batchItemDecisions">): Promise<ChatApprovalOutcome> {
    const pending = this.get(sessionId, runId);
    if (!pending) return { ok: false, code: "not-found", message: `No paused turn ${runId} in session ${sessionId}` };
    let release: () => void;
    try {
      release = this.host.acquireTurn(sessionId);
    } catch (e) {
      return { ok: false, code: "busy", message: errorMessage(e) };
    }
    try {
      return await this.carryOut(pending, decision, reason, opts);
    } finally {
      release();
    }
  }

  /** Resume the paused run with `decision` and land its end (the caller holds the session's turn). */
  private async carryOut(pending: ChatPendingApproval, decision: ApprovalDecision, reason?: string, opts?: Pick<DecideOptions, "grant" | "batchItemDecisions">): Promise<ChatApprovalOutcome> {
    const { sessionId, runId } = pending;
    let result: AgentResult;
    const normalizedGrant = this.normalizeGrant(sessionId, opts?.grant);
    try {
      if (decision === "approved" && normalizedGrant) {
        await this.persistGrant(sessionId, normalizedGrant);
      }
      const agent = await this.host.agentFor(sessionId);
      const approveOpts = {
        sessionId,
        ...(reason ? { reason } : {}),
        ...(normalizedGrant ? { grant: normalizedGrant } : {}),
        ...(opts?.batchItemDecisions ? { batchItemDecisions: opts.batchItemDecisions } : {}),
      };
      result =
        decision === "approved"
          ? await agent.approveRun(runId, approveOpts)
          : await agent.denyRun(runId, reason?.trim() ? reason : DEFAULT_DENY_REASON);
    } catch (e) {
      return { ok: false, code: "failed", message: errorMessage(e) };
    }
    // The gated tool ran only on approval; other tools the resumed run used are in its trace.
    return await this.settle(sessionId, runId, pending.userMessage, result, decision === "approved" ? [pending.toolName] : []);
  }

  /**
   * Decide a paused turn as a live turn: answers as soon as the decision is taken and
   * yields the resumed run's progress (the gated call, its result, what the run does
   * next) as stream events for a detached turn, then its end. The same landing as
   * {@link resolve}: the reply lands in the thread (with the run's tool calls as the
   * turn's trace), or the run holds again on its next gate or question. While it runs the
   * turn is no longer listed as paused (one card, the live thread) and the desk list does
   * not offer it a second time; a run that cannot start is held again as it was.
   */
  async startResolve(sessionId: string, runId: string, decision: ApprovalDecision, reason?: string, opts?: Pick<DecideOptions, "grant" | "batchItemDecisions">): Promise<ChatApprovalStart> {
    const pending = this.get(sessionId, runId);
    if (!pending) return { ok: false, code: "not-found", message: `No paused turn ${runId} in session ${sessionId}` };
    if (this.resolving.has(runId)) return { ok: false, code: "busy", message: "This approval is already being carried out." };
    let release: () => void;
    try {
      release = this.host.acquireTurn(sessionId);
    } catch (e) {
      return { ok: false, code: "busy", message: errorMessage(e) };
    }
    let agent: ApprovableAgent;
    const normalizedGrant = this.normalizeGrant(sessionId, opts?.grant);
    try {
      if (decision === "approved" && normalizedGrant) {
        await this.persistGrant(sessionId, normalizedGrant);
      }
      agent = await this.host.agentFor(sessionId);
    } catch (e) {
      release();
      return { ok: false, code: "failed", message: errorMessage(e) };
    }
    this.resolving.add(runId);
    await durableApprovals.finalize(runId);
    const approveOpts = {
      sessionId,
      ...(reason ? { reason } : {}),
      ...(normalizedGrant ? { grant: normalizedGrant } : {}),
      ...(opts?.batchItemDecisions ? { batchItemDecisions: opts.batchItemDecisions } : {}),
    };
    const start = (): Promise<AgentResult> =>
      decision === "approved"
        ? agent.approveRun(runId, approveOpts)
        : agent.denyRun(runId, reason?.trim() ? reason : DEFAULT_DENY_REASON);
    const row = this.db.prepare(`SELECT leg_events_json FROM chat_pending_approvals WHERE run_id = ?`).get(runId) as { leg_events_json: string | null } | null;
    return { ok: true, message: pending.userMessage, events: this.followDecision(agent, start, pending, decision, release, this.host.strategyStepsOf?.(sessionId), decodePausedLeg(row?.leg_events_json)) };
  }

  /** The events of a decided run, landing its result before the terminal event reaches any client. */
  private async *followDecision(
    agent: ApprovableAgent,
    start: () => Promise<AgentResult>,
    pending: ChatPendingApproval,
    decision: ApprovalDecision,
    release: () => void,
    steps?: StrategyStepLog,
    priorLeg: readonly ChatStreamEvent[] = [],
  ): AsyncGenerator<ChatStreamEvent> {
    const recorder = new TurnTraceRecorder();
    let landed = false;
    // The decided run can block on a SUB-AGENT's own gate (a live wait under the root run id; the
    // bus does not report it, and the decided parent gate is no longer registered). Offer only those
    // waits: to the stream (as `ApprovalRequested`, the event a parent gate's live card reads) and to
    // the desk list/routes, so the card shows now and its Approve reaches the waiting run.
    const list = agent.listPendingApprovals?.bind(agent);
    const subAgentGates = list
      ? async () => (await list()).filter((r) => r.subAgent !== undefined && r.subAgent !== "" && r.gateId !== pending.gateId)
      : undefined;
    const unwatch = subAgentGates
      ? durableApprovals.watchLive({
          agentId: this.host.agentIdFor(pending.sessionId) ?? pending.sessionId,
          agent: { listPendingApprovals: subAgentGates, approveRun: agent.approveRun.bind(agent), denyRun: agent.denyRun.bind(agent) },
          chatSessionId: pending.sessionId,
        })
      : undefined;
    try {
      // The turn's first leg (what streamed before the pause) comes first, so the resumed turn
      // continues it instead of starting over; it is also what the stored trace is folded from.
      recorder.seed(priorLeg);
      yield* priorLeg;
      for await (const event of runEventStream(agent, start, async (end) => {
        if (!("result" in end)) return;
        const outcome = end.result.success ? undefined : turnOutcomeOf(end.result);
        const trace = withTurnOutcome(recorder.finish(), outcome);
        await this.settle(pending.sessionId, pending.runId, pending.userMessage, end.result, decision === "approved" ? [pending.toolName] : [], undefined, trace, recorder.replayEvents());
        landed = true;
        // Landed (reply stored, or held on the next gate): a re-pause shows as paused from here.
        this.resolving.delete(pending.runId);
      }, steps, subAgentGates ? { list: subAgentGates } : undefined)) {
        recorder.record(event); // StepEvents too: the stored card is what the stream showed
        yield event;
      }
    } finally {
      unwatch?.();
      this.resolving.delete(pending.runId);
      // The run failed before it landed: the turn is still paused where it was.
      if (!landed && this.get(pending.sessionId, pending.runId)) this.register(pending);
      release();
    }
  }

  /**
   * Answer a turn paused on `request_user_input`. The run resumes with `value`
   * (`respondToInteraction`); the question and the answer land in the thread as their
   * own exchange, then the run's reply (or its next pause) follows the answer.
   */
  async respond(sessionId: string, runId: string, value: unknown): Promise<ChatApprovalOutcome> {
    const pending = this.getInteraction(sessionId, runId);
    if (!pending) return { ok: false, code: "not-found", message: `No turn ${runId} waiting for a reply in session ${sessionId}` };
    // A structured ask is answered with an id-keyed map; a bad one goes back to the person to fix.
    const checked = checkInteractionAnswer(pending.questions ?? [], value);
    if (!checked.ok) return { ok: false, code: "failed", message: checked.error };
    let release: () => void;
    try {
      release = this.host.acquireTurn(sessionId);
    } catch (e) {
      return { ok: false, code: "busy", message: errorMessage(e) };
    }
    try {
      let result: AgentResult;
      try {
        const agent = await this.host.agentFor(sessionId);
        result = await agent.respondToInteraction(runId, pending.interactionId, value);
      } catch (e) {
        return { ok: false, code: "failed", message: errorMessage(e) };
      }
      return await this.settle(sessionId, runId, pending.userMessage, result, [], { question: pending.prompt, answer: answerText(value, pending.questions) });
    } finally {
      release();
    }
  }

  /**
   * Land a resumed run: a re-pause is held again (approval or question), completion
   * lands the reply. `asked` is the answered question: it is persisted as its own
   * exchange first, and the answer becomes the user message the rest follows.
   */
  private async settle(
    sessionId: string,
    runId: string,
    userMessage: string,
    result: AgentResult,
    toolsUsed: readonly string[],
    asked?: { readonly question: string; readonly answer: string },
    trace?: StoredTurnTrace,
    legEvents?: readonly ChatStreamEvent[],
  ): Promise<ChatApprovalOutcome> {
    const heldAt = this.heldAtOf(runId);
    this.db.prepare(`DELETE FROM chat_pending_interactions WHERE run_id = ?`).run(runId);
    let said = userMessage;
    if (asked) {
      this.host.persistExchange(sessionId, userMessage, asked.question, undefined, []);
      emitResourceChanged("interactions", "answered", runId);
      said = asked.answer;
    }
    let outcome: ChatApprovalOutcome;
    if (result.status === "awaiting-approval" && result.pendingApproval) {
      outcome = { ok: true, status: "awaiting-approval", pending: this.onPaused(sessionId, said, result.pendingApproval, legEvents) };
    } else {
      this.db.prepare(`DELETE FROM chat_pending_approvals WHERE run_id = ?`).run(runId);
      await durableApprovals.finalize(runId);
      if (result.status === "awaiting-interaction" && result.pendingInteraction) {
        outcome = { ok: true, status: "awaiting-interaction", pending: this.onInteractionPaused(sessionId, said, result.pendingInteraction) };
      } else {
        const reply = replyOf(result);
        this.host.persistExchange(sessionId, said, reply, result, toolsUsed, trace);
        // The resumed run ended; if its terminal event did not reach ingest, the run must not stay awaiting.
        closeHeldChatRun(this.db, { sessionId, durableRunId: runId, heldAt: heldAt ?? this.now() }, result.success ? "completed" : "failed", this.now());
        outcome = { ok: true, status: "completed", reply, success: result.success };
      }
    }
    // The cached engine recorded the paused exchange; once the thread changed, rebuild history from the DB.
    if (asked || (outcome.ok && outcome.status === "completed")) await this.host.evict(sessionId);
    return outcome;
  }
}
