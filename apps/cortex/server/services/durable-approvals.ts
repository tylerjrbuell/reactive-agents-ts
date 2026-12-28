/**
 * durable-approvals.ts — process-wide registry of durable runs paused awaiting
 * human approval.
 *
 * Cortex has THREE paths that can pause on a durable HITL gate:
 *   - CortexRunnerService (Lab "Run" / Beacon stage — direct `/api/runs`),
 *   - GatewayProcessManager (saved-agent trigger / schedule), and
 *   - chat sessions (`chat-approvals.ts`), whose agent belongs to the session cache.
 *
 * This singleton lets all of them register under the DURABLE runId so the shared
 * `/api/runs/pending-approvals` + approve/deny endpoints work regardless of which
 * path started the run.
 *
 * Two entry kinds:
 *   - agent-owned (runner, gateway): the registry holds the retained agent, drives
 *     `approveRun`/`denyRun` itself and disposes the agent when the run resolves.
 *   - owner-managed (chat): the registry never touches an agent. Listing reads the
 *     gate snapshot and approve/deny delegate to `owner.decide`, so a desk approval
 *     of a chat turn still lands its reply in the chat thread.
 *
 * Live waits (no durable runs): a `detach` approval policy without durable runs
 * makes the run wait IN PROCESS for a person (runtime `engine/human-gate.ts`): the
 * run stays alive and `approveRun`/`denyRun` answer the waiter. Every path that
 * runs such an agent registers it as a live source ({@link durableApprovals.watchLiveWaits})
 * while it runs. Listing asks each source's `listPendingApprovals()`; approve/deny go to
 * the source that holds the wait. The run's own caller still owns its result.
 *
 * Sub-agents wait live with durable runs too: a sub-agent has no durable store, so its
 * gate waits in process under the ROOT run's id. An agent with durable runs is therefore a
 * live source as well, but only for the rows that name a `subAgent`: its other rows are
 * paused runs read from the durable store, which other chats and runs can share, and
 * whoever registered such a run above keeps answering it.
 */
import { Effect } from "effect";
import type { ReactiveAgent } from "@reactive-agents/runtime";
import type {
  InteractionQuestion,
  PauseReasonKind,
  PendingApprovalBatch,
  TrustGrantApprovalPayload,
} from "@reactive-agents/core";
import {
  suggestTrustGrantsForRequest,
  type SuggestedTrustGrantOption,
  type ToolEffect,
} from "@reactive-agents/tools";
import { cortexLog } from "../cortex-log.js";
import { emitResourceChanged } from "./resource-events.js";
import { runCostSettled } from "./run-cost-settled.js";
import { getTrustGrantStore } from "./sqlite-trust-grant-store.js";

const toToolEffect = (raw: string | undefined): ToolEffect | undefined =>
  raw === "read" || raw === "write" || raw === "destructive" || raw === "unknown"
    ? raw
    : undefined;

function computeSuggestedGrants(gate: {
  readonly toolName: string;
  readonly args: unknown;
  readonly effect?: string;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly reason?: string;
  readonly hasWorkspace?: boolean;
  readonly workspaceRoot?: string;
}): readonly SuggestedTrustGrantOption[] {
  const effect = toToolEffect(gate.effect);
  return suggestTrustGrantsForRequest({
    toolName: gate.toolName,
    args: gate.args,
    ...(effect !== undefined ? { effect } : {}),
    ...(gate.pauseReasonKind !== undefined ? { pauseReasonKind: gate.pauseReasonKind } : {}),
    ...(gate.reason !== undefined ? { reason: gate.reason } : {}),
    ...(gate.hasWorkspace !== undefined ? { hasWorkspace: gate.hasWorkspace } : {}),
    ...(gate.workspaceRoot !== undefined ? { workspaceRoot: gate.workspaceRoot } : {}),
  });
}

/** Collect all unique grant payloads from `opts.grants` and/or `opts.grant`. */
export function collectDecideGrants(
  opts?: Pick<DecideOptions, "grant" | "grants">,
): readonly TrustGrantApprovalPayload[] {
  const out: TrustGrantApprovalPayload[] = [];
  const seen = new Set<string>();
  const push = (g: TrustGrantApprovalPayload | undefined): void => {
    if (!g) return;
    const key = `${g.scope}|${g.scopeOwnerId ?? ""}|${g.workspaceRoot ?? ""}|${g.target}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(g);
  };
  if (opts?.grants) {
    for (const g of opts.grants) push(g);
  }
  push(opts?.grant);
  return out;
}

/** The paused gate as the framework reports it (`AgentResult.pendingApproval`). */
export interface PendingGate {
  readonly gateId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly effect?: string;
  readonly reason?: string;
  readonly batch?: PendingApprovalBatch;
  readonly expiredGrantId?: string;
  readonly callsUsed?: number;
  readonly maxCalls?: number;
  readonly judgeRationale?: string;
  readonly suggestedGrants?: readonly SuggestedTrustGrantOption[];
}

/** A human decision on a paused gate. */
export type ApprovalDecision = "approved" | "denied";

/**
 * Result of applying a decision: `not-found` when the run is not registered, `busy` when the
 * decision cannot be taken right now (the chat has a turn in flight; ask again), `failed` otherwise.
 */
export type DecideResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "not-found" | "busy" | "failed"; readonly message: string };

/**
 * Decision options: `stop` ends the turn (deny only); `grant` / `grants` persist scoped
 * TrustGrant(s) atomically on approval; `batchItemDecisions` carries per-item
 * approve/deny overrides for a `PendingApprovalBatch`.
 */
export interface DecideOptions {
  readonly stop?: boolean;
  readonly grant?: TrustGrantApprovalPayload;
  readonly grants?: readonly TrustGrantApprovalPayload[];
  readonly batchItemDecisions?: Readonly<
    Record<string, { readonly approve: boolean; readonly reason?: string }>
  >;
}

/** Owner of a paused run whose agent the registry must not drive or dispose. */
export interface PendingApprovalOwner {
  readonly kind: "chat";
  readonly sessionId: string;
  readonly gate: PendingGate;
  /**
   * Record the decision. Resolves once it is taken (the resumed run goes on by itself and lands its
   * own reply), or with the reason it could not be taken. Never waits for the resumed run to end.
   */
  readonly decide: (decision: ApprovalDecision, reason?: string, opts?: DecideOptions) => Promise<DecideResult>;
}

interface PendingApprovalBase {
  readonly agentId: string;
  /** The DURABLE runId (runDurable mints it) — the primary key approve/deny use. */
  readonly durableRunId: string;
  /** The Cortex runId the run's events are filed under, when it differs from `durableRunId`. */
  readonly cortexRunId?: string;
  readonly startedAt: number;
  /**
   * Told every result a resume of an agent-owned run returns (approve, deny, an answered
   * question). The path that started the run passes it, because only that path knows the Cortex
   * run id the run's events are filed under (it differs from `durableRunId`): `run-receipt.ts`
   * keeps the resumed run's receipt through it. A chat-owned run lands its own result.
   */
  readonly onResult?: (result: unknown) => void;
  /** Optional cleanup (e.g. event-bus unsubscribe) invoked right before the retained agent is disposed. */
  readonly onDispose?: () => void;
}

/** A registered paused run: agent-owned (runner/gateway) or owner-managed (chat). */
export type PendingApprovalEntry =
  | (PendingApprovalBase & { readonly agent: ReactiveAgent; readonly owner?: undefined })
  | (PendingApprovalBase & { readonly owner: PendingApprovalOwner; readonly agent?: undefined });

/**
 * One row of `GET /api/runs/pending-approvals`. `chatSessionId` is set for chat turns.
 * `subAgent` names the sub-agent asking when the gated call runs inside one. Parallel
 * sub-agents share the root `runId`, so `gateId` is what tells their rows apart and
 * what an answer targets.
 */
export interface PendingApprovalRow {
  readonly runId: string;
  readonly agentId: string;
  readonly gateId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly chatSessionId?: string;
  readonly subAgent?: string;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly effect?: string;
  readonly reason?: string;
  readonly batch?: PendingApprovalBatch;
  readonly expiredGrantId?: string;
  readonly callsUsed?: number;
  readonly maxCalls?: number;
  readonly judgeRationale?: string;
  readonly suggestedGrants?: readonly SuggestedTrustGrantOption[];
}

/** Persist one or more `TrustGrantApprovalPayload`s to the shared SQLite TrustGrantStore when installed. */
async function persistGrantsIfPresent(
  grants: readonly TrustGrantApprovalPayload[],
  fallbackOwnerId: string,
): Promise<void> {
  if (grants.length === 0) return;
  const store = getTrustGrantStore();
  if (!store) return;
  for (const grant of grants) {
    const result = await Effect.runPromise(
      store
        .upsert({
          scope: grant.scope,
          scopeOwnerId: grant.scopeOwnerId ?? fallbackOwnerId,
          ...(grant.workspaceRoot !== undefined ? { workspaceRoot: grant.workspaceRoot } : {}),
          target: grant.target,
          ...(grant.effectCeiling !== undefined ? { effectCeiling: grant.effectCeiling } : {}),
          ...(grant.annotationsHash !== undefined ? { annotationsHash: grant.annotationsHash } : {}),
          ...(grant.mcpTrustMode !== undefined ? { mcpTrustMode: grant.mcpTrustMode } : {}),
          ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
          ...(grant.ttlMs !== undefined ? { ttlMs: grant.ttlMs } : {}),
          ...(grant.maxCalls !== undefined ? { maxCalls: grant.maxCalls } : {}),
          ...(grant.maxCost !== undefined ? { maxCost: grant.maxCost } : {}),
          ...(grant.reason !== undefined ? { reason: grant.reason } : {}),
        })
        .pipe(
          Effect.map((saved) => saved.id),
          Effect.catchAll(() => Effect.succeed(undefined)),
        ),
    );
    if (result) emitResourceChanged("trust", "grant", result);
  }
}

/** Row identity: a run can hold several gates at once (parallel sub-agents). */
const rowKey = (runId: string, gateId: string): string => `${runId}|${gateId}`;

/** The sub-agent name a framework row carries, when it names one. */
const subAgentOf = (row: { readonly subAgent?: string | undefined }): string | undefined =>
  row.subAgent !== undefined && row.subAgent !== "" ? row.subAgent : undefined;

/** The agent surface a live wait is read and answered through. */
export type LiveApprovableAgent = Pick<ReactiveAgent, "listPendingApprovals" | "approveRun" | "denyRun"> &
  Partial<Pick<ReactiveAgent, "listPendingInteractions" | "respondToInteraction" | "stopRun">>;

/** One question a running agent is waiting on (`request_user_input` without durable runs). */
export interface LiveInteractionRow {
  readonly runId: string;
  readonly interactionId: string;
  readonly kind: string;
  readonly prompt: string;
  readonly schema: unknown;
  /** Typed questions of a structured ask; absent for a legacy `kind` + `schema` one. */
  readonly questions?: readonly InteractionQuestion[];
  readonly agentId: string;
  readonly chatSessionId?: string;
}

/** A running agent that can hold a live wait. */
export interface LiveApprovalSource {
  /** The agent id rows report (the Cortex agent's, or the chat session's stable id). */
  readonly agentId: string;
  readonly agent: LiveApprovableAgent;
  /** Set when the agent backs a chat session, so the row links back to it. */
  readonly chatSessionId?: string;
  /** The agent has durable runs: only its sub-agents' approvals wait live, its other rows come from the store. */
  readonly durable?: boolean;
}

/**
 * True when some approval of a build can wait live: a gate in `detach` mode. Without
 * durable runs every one does; with them only those of its sub-agents.
 */
export function approvalsWaitLive(p: { readonly approvalPolicy?: { readonly mode: string } }): boolean {
  return p.approvalPolicy?.mode === "detach";
}

/**
 * True when a build's `request_user_input` questions wait live: the agent may
 * ask (`rawConfig.userInteraction` set and not `false`) and there are no durable
 * runs (with them the run pauses durably and the durable rail answers).
 */
export function askWaitsLive(p: {
  readonly durableRuns?: { readonly enabled?: boolean };
  readonly rawConfig?: Record<string, unknown>;
}): boolean {
  const ui = p.rawConfig?.userInteraction;
  return p.durableRuns?.enabled !== true && ui !== undefined && ui !== false;
}

/** True when a running agent of this build can hold a live wait (approval or question) a person must answer. */
export const waitsLive = (p: Parameters<typeof approvalsWaitLive>[0] & Parameters<typeof askWaitsLive>[0]): boolean =>
  approvalsWaitLive(p) || askWaitsLive(p);

const pending = new Map<string, PendingApprovalEntry>();
const liveSources = new Set<LiveApprovalSource>();

/** Resolve a pending entry by its durable runId OR its Cortex runId. */
function resolvePendingEntry(runId: string): PendingApprovalEntry | undefined {
  const direct = pending.get(runId);
  if (direct) return direct;
  for (const entry of pending.values()) {
    if (entry.cortexRunId === runId) return entry;
  }
  return undefined;
}

/** What a run paused for (an approval gate or a question) and its durable run id. */
interface PausedRun {
  readonly waitsFor: "approval" | "interaction";
  readonly durableRunId: string | undefined;
}

/** The pause a run result reports, or `undefined` when the run ended. */
function pauseOf(result: unknown): PausedRun | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const r = result as {
    readonly status?: unknown;
    readonly pendingApproval?: { readonly runId?: string };
    readonly pendingInteraction?: { readonly runId?: string };
  };
  if (r.status === "awaiting-approval") return { waitsFor: "approval", durableRunId: r.pendingApproval?.runId };
  if (r.status === "awaiting-interaction") return { waitsFor: "interaction", durableRunId: r.pendingInteraction?.runId };
  return undefined;
}

/** Ask a live source to end `runId` at its next iteration boundary (best-effort, never awaited: it waits for the boundary). */
const stopLiveRun = (source: LiveApprovalSource, runId: string): void => {
  void source.agent.stopRun?.(runId)?.catch((e: unknown) => {
    cortexLog("debug", "approvals", "stopRun failed", { runId, error: String(e) });
  });
};

/** A source's live waits (a durable agent's: its sub-agents'); an agent that cannot list them lists none. */
const liveRowsOf = async (
  source: LiveApprovalSource,
): Promise<readonly { runId: string; gateId: string; toolName: string; args: unknown; subAgent?: string }[]> => {
  try {
    const rows = await source.agent.listPendingApprovals();
    return source.durable === true ? rows.filter((r) => subAgentOf(r) !== undefined) : rows;
  } catch {
    return [];
  }
};

/**
 * Every agent that can hold a live approval now: the watched ones, plus the agents retained for a
 * paused run. Resuming such a run can start a sub-agent, after the run that watched it has ended.
 */
const approvalSources = (): readonly LiveApprovalSource[] => [
  ...liveSources,
  ...[...pending.values()].flatMap((e) => (e.agent ? [{ agentId: e.agentId, agent: e.agent, durable: true }] : [])),
];

export const durableApprovals = {
  /** Retain a paused run keyed by its durable runId (re-registering replaces). */
  register(entry: PendingApprovalEntry): void {
    pending.set(entry.durableRunId, entry);
    emitResourceChanged("approvals", "registered", entry.durableRunId);
    emitResourceChanged("interactions", "registered", entry.durableRunId);
  },
  /**
   * The one place a desk run's result is checked for a pause. A run that paused for a person (an
   * approval gate or a question) is registered with its agent, so it can be listed and answered, and
   * its durable run id is returned. `undefined` when the run ended. A caller that gets an id must keep
   * the agent and its event subscription: the answer resumes that agent, and the registry disposes it
   * once the run ends. Fresh starts, Continue and Fork all use it.
   */
  keepIfPaused(
    run: Omit<PendingApprovalBase, "durableRunId"> & { readonly agent: ReactiveAgent },
    result: unknown,
  ): string | undefined {
    const pause = pauseOf(result);
    if (pause?.durableRunId === undefined) return undefined;
    cortexLog("info", "approvals", `durable run paused, awaiting ${pause.waitsFor}`, { agentId: run.agentId, durableRunId: pause.durableRunId });
    durableApprovals.register({ ...run, durableRunId: pause.durableRunId });
    return pause.durableRunId;
  },
  get(durableRunId: string): PendingApprovalEntry | undefined {
    return pending.get(durableRunId);
  },
  list(): readonly PendingApprovalEntry[] {
    return [...pending.values()];
  },
  /**
   * Pending gates across every registered run. Agent-owned entries are read from
   * the agent's durable store; owner-managed entries from their gate snapshot.
   * An agent lists every paused run of its store, and runs share stores (a continued or forked
   * run uses its origin's), so an entry counts only for its own run and its sub-agents' gates: a
   * paused run nobody registered here could not be answered. Rows are deduped by run + gate,
   * because parallel sub-agents hold several gates under one run id.
   */
  async listPending(): Promise<readonly PendingApprovalRow[]> {
    const out = new Map<string, PendingApprovalRow>();
    for (const entry of pending.values()) {
      if (entry.owner) {
        const { gate, sessionId } = entry.owner;
        const suggestedGrants = gate.suggestedGrants ?? computeSuggestedGrants(gate);
        out.set(rowKey(entry.durableRunId, gate.gateId), {
          runId: entry.durableRunId,
          agentId: entry.agentId,
          gateId: gate.gateId,
          toolName: gate.toolName,
          args: gate.args,
          chatSessionId: sessionId,
          ...(gate.pauseReasonKind !== undefined ? { pauseReasonKind: gate.pauseReasonKind } : {}),
          ...(gate.effect !== undefined ? { effect: gate.effect } : {}),
          ...(gate.reason !== undefined ? { reason: gate.reason } : {}),
          ...(gate.batch !== undefined ? { batch: gate.batch } : {}),
          ...(gate.expiredGrantId !== undefined ? { expiredGrantId: gate.expiredGrantId } : {}),
          ...(gate.callsUsed !== undefined ? { callsUsed: gate.callsUsed } : {}),
          ...(gate.maxCalls !== undefined ? { maxCalls: gate.maxCalls } : {}),
          ...(gate.judgeRationale !== undefined ? { judgeRationale: gate.judgeRationale } : {}),
          suggestedGrants,
        });
        continue;
      }
      let rows: readonly {
        runId?: string;
        gateId?: string;
        toolName?: string;
        args?: unknown;
        subAgent?: string;
        effect?: string;
        pauseReasonKind?: PauseReasonKind;
        reason?: string;
      }[] = [];
      try {
        rows = await entry.agent.listPendingApprovals();
      } catch {
        rows = [];
      }
      for (const p of rows) {
        const runId = p.runId ?? entry.durableRunId;
        const key = rowKey(runId, p.gateId ?? "");
        const subAgent = subAgentOf(p);
        if (out.has(key) || (runId !== entry.durableRunId && subAgent === undefined)) continue;
        const toolName = p.toolName ?? "";
        const args = p.args ?? null;
        out.set(key, {
          runId,
          agentId: entry.agentId,
          gateId: p.gateId ?? "",
          toolName,
          args,
          ...(subAgent !== undefined ? { subAgent } : {}),
          ...(p.pauseReasonKind !== undefined ? { pauseReasonKind: p.pauseReasonKind } : {}),
          ...(p.effect !== undefined ? { effect: p.effect } : {}),
          ...(p.reason !== undefined ? { reason: p.reason } : {}),
          suggestedGrants: computeSuggestedGrants({
            toolName,
            args,
            ...(p.effect !== undefined ? { effect: p.effect } : {}),
            ...(p.pauseReasonKind !== undefined ? { pauseReasonKind: p.pauseReasonKind } : {}),
            ...(p.reason !== undefined ? { reason: p.reason } : {}),
          }),
        });
      }
    }
    for (const source of liveSources) {
      for (const p of await liveRowsOf(source)) {
        const key = rowKey(p.runId, p.gateId);
        if (out.has(key)) continue;
        const subAgent = subAgentOf(p);
        const args = p.args ?? null;
        out.set(key, {
          runId: p.runId,
          agentId: source.agentId,
          gateId: p.gateId,
          toolName: p.toolName,
          args,
          ...(subAgent !== undefined ? { subAgent } : {}),
          ...(source.chatSessionId !== undefined ? { chatSessionId: source.chatSessionId } : {}),
          suggestedGrants: computeSuggestedGrants({ toolName: p.toolName, args }),
        });
      }
    }
    return [...out.values()];
  },
  /**
   * Notify connected UI clients that a live or sub-agent approval wait has appeared
   * or changed state so `$pendingApprovals` refreshes immediately without reload.
   */
  notifyLiveApproval(runId: string, action: "requested" | "resolved" = "requested"): void {
    emitResourceChanged("approvals", action, runId);
  },
  /**
   * Register a running agent whose approvals wait live. Returns the unregister;
   * call it when the run (or the chat session's agent) ends.
   */
  watchLive(source: LiveApprovalSource): () => void {
    liveSources.add(source);
    return () => {
      liveSources.delete(source);
    };
  },
  /**
   * {@link watchLive} for an agent of this build: a no-op when nothing it does can wait
   * live. Chats, desk runs and bots all register through it.
   */
  watchLiveWaits(
    build: Parameters<typeof waitsLive>[0],
    source: Omit<LiveApprovalSource, "durable">,
  ): () => void {
    if (!waitsLive(build)) return () => undefined;
    return durableApprovals.watchLive({ ...source, durable: build.durableRuns?.enabled === true });
  },
  /**
   * Answer a run waiting live in this process. `not-found` when no live source
   * holds a wait for `runId`. The decision is delivered, not awaited to the
   * run's end: the run continues on its own caller, which reports how it ends.
   */
  async decideLive(runId: string, decision: ApprovalDecision, reason?: string, gateId?: string, opts?: DecideOptions): Promise<DecideResult> {
    for (const source of approvalSources()) {
      const row = (await liveRowsOf(source)).find((r) => r.runId === runId && (gateId === undefined || r.gateId === gateId));
      if (!row) continue;
      // Deny-and-stop: end the run at its next iteration boundary, then release the wait with the denial.
      if (decision === "denied" && opts?.stop === true) stopLiveRun(source, runId);
      // Always aimed at the wait found here (the oldest one without a `gateId`): parallel sub-agents
      // share the root run id, and a wait that ended meanwhile must not hand the answer to a paused run.
      const target = { gateId: row.gateId };
      const decidedGrants = decision === "approved" ? collectDecideGrants(opts) : [];
      if (decision === "approved" && decidedGrants.length > 0) {
        await persistGrantsIfPresent(decidedGrants, source.chatSessionId ?? source.agentId);
      }
      const primaryGrant = decidedGrants[0];
      const answered =
        decision === "approved"
          ? source.agent.approveRun(runId, {
              ...(reason ? { reason } : {}),
              ...target,
              ...(primaryGrant ? { grant: primaryGrant } : {}),
              ...(opts?.batchItemDecisions ? { batchItemDecisions: opts.batchItemDecisions } : {}),
            })
          : source.agent.denyRun(runId, reason?.trim() ? reason : "Denied in Cortex", target);
      // Resolves (or rejects) when the run ends; its own caller handles that.
      void answered.catch((e: unknown) => {
        cortexLog("debug", "approvals", "live run ended with an error after a decision", {
          runId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
      emitResourceChanged("approvals", decision, runId);
      return { ok: true };
    }
    return {
      ok: false,
      code: "not-found",
      message: `Run ${runId} is not waiting for approval${gateId !== undefined ? ` (gate ${gateId})` : ""} in this process`,
    };
  },
  /**
   * End every live wait a chat session still holds (dismissing or stopping its turn): each run is asked
   * to stop at its next iteration boundary and each waiting gate is released with a denial, so nothing
   * of the session stays in {@link durableApprovals.listPending}. Returns how many gates were released.
   */
  async endLiveGatesOf(chatSessionId: string, reason: string): Promise<number> {
    let ended = 0;
    for (const source of liveSources) {
      if (source.chatSessionId !== chatSessionId) continue;
      const rows = await liveRowsOf(source);
      for (const runId of new Set(rows.map((r) => r.runId))) stopLiveRun(source, runId);
      for (const r of rows) {
        void source.agent.denyRun(r.runId, reason, { gateId: r.gateId }).catch((e: unknown) => {
          cortexLog("debug", "approvals", "live run ended with an error after its gate was released", {
            runId: r.runId,
            error: String(e),
          });
        });
        emitResourceChanged("approvals", "denied", r.runId);
        ended++;
      }
    }
    return ended;
  },
  /**
   * Questions the live sources are waiting on (the agent's `listPendingInteractions()`).
   * Oldest first per source. An agent with durable runs is skipped: its questions pause
   * durably, and what it lists are paused runs of a store other chats can share.
   */
  async listLiveInteractions(): Promise<readonly LiveInteractionRow[]> {
    const out: LiveInteractionRow[] = [];
    for (const source of liveSources) {
      if (source.durable === true) continue;
      let rows: Awaited<ReturnType<NonNullable<LiveApprovableAgent["listPendingInteractions"]>>> = [];
      try {
        rows = (await source.agent.listPendingInteractions?.()) ?? [];
      } catch {
        rows = [];
      }
      for (const r of rows) {
        out.push({
          runId: r.runId,
          interactionId: r.interactionId,
          kind: r.kind,
          prompt: r.prompt,
          schema: r.schema,
          ...(r.questions !== undefined ? { questions: r.questions } : {}),
          agentId: source.agentId,
          ...(source.chatSessionId !== undefined ? { chatSessionId: source.chatSessionId } : {}),
        });
      }
    }
    return out;
  },
  /**
   * Answer a question a run is waiting on in this process. `not-found` when no live
   * source holds it. Like {@link decideLive}, delivered not awaited to the run's end.
   */
  async answerLiveInteraction(runId: string, interactionId: string, value: unknown): Promise<DecideResult> {
    for (const source of liveSources) {
      if (source.durable === true || !source.agent.respondToInteraction) continue;
      const rows = await durableApprovals.listLiveInteractions();
      if (!rows.some((r) => r.runId === runId && r.interactionId === interactionId && r.agentId === source.agentId)) continue;
      void source.agent.respondToInteraction(runId, interactionId, value).catch((e: unknown) => {
        cortexLog("debug", "approvals", "live run ended with an error after an answer", {
          runId,
          error: e instanceof Error ? e.message : String(e),
        });
      });
      emitResourceChanged("interactions", "answered", runId);
      return { ok: true };
    }
    return { ok: false, code: "not-found", message: `Run ${runId} is not waiting for an answer in this process` };
  },
  /**
   * Approve or deny a registered run. Agent-owned: resume via the agent, keep it
   * registered if it re-paused, otherwise finalize. Owner-managed: delegate.
   * A `gateId` that names a live wait goes to that wait: a sub-agent started by the
   * resumed run can wait under the same run id, and the registered entry stays as it is.
   */
  async decide(runId: string, decision: ApprovalDecision, reason?: string, gateId?: string, opts?: DecideOptions): Promise<DecideResult> {
    if (gateId !== undefined) {
      const live = await durableApprovals.decideLive(runId, decision, reason, gateId, opts);
      if (live.ok) return live;
    }
    const entry = resolvePendingEntry(runId);
    if (!entry) return durableApprovals.decideLive(runId, decision, reason, gateId, opts);
    const durableRunId = entry.durableRunId;
    if (gateId !== undefined && durableRunId !== runId) {
      const live = await durableApprovals.decideLive(durableRunId, decision, reason, gateId, opts);
      if (live.ok) return live;
    }
    if (entry.owner) {
      // A held chat turn has one gate; an answer aimed at a different gate takes nothing.
      if (gateId !== undefined && entry.owner.gate.gateId !== gateId) {
        return { ok: false, code: "not-found", message: `Run ${durableRunId} is not waiting at gate ${gateId}` };
      }
      const res = await entry.owner.decide(decision, reason, opts);
      if (res.ok) emitResourceChanged("approvals", decision, durableRunId);
      return res;
    }
    // A paused desk or gateway run has no turn to end: its denial is the decision the run resumes with.
    if (opts?.stop === true) {
      return { ok: false, code: "failed", message: "Deny and stop applies to chat turns and live waits; deny this run instead." };
    }
    // Drop the pending gate immediately and detach the resumed desk/gateway run so HTTP
    // /approve and /deny return promptly instead of blocking on the full resumed LLM run.
    pending.delete(durableRunId);
    emitResourceChanged("approvals", decision, durableRunId);
    emitResourceChanged("interactions", decision, durableRunId);
    const agent = entry.agent;
    // Keep the resumed agent watched as a live sub-agent approval source while it runs in the background.
    const unwatchLive = durableApprovals.watchLive({ agentId: entry.agentId, agent, durable: true });
    void (async () => {
      // The resumed run's RunCostFinalized fires after its debrief: it is forwarded before the dispose.
      let costSettled: Promise<void> = Promise.resolve();
      let repaused = false;
      try {
        const decidedGrants = decision === "approved" ? collectDecideGrants(opts) : [];
        if (decision === "approved" && decidedGrants.length > 0) {
          await persistGrantsIfPresent(decidedGrants, entry.agentId);
        }
        const primaryGrant = decidedGrants[0];
        const result =
          decision === "approved"
            ? await agent.approveRun(durableRunId, {
                ...(reason ? { reason } : {}),
                ...(gateId !== undefined ? { gateId } : {}),
                ...(primaryGrant ? { grant: primaryGrant } : {}),
                ...(opts?.batchItemDecisions ? { batchItemDecisions: opts.batchItemDecisions } : {}),
              })
            : await agent.denyRun(durableRunId, reason ?? "Denied in Cortex", gateId !== undefined ? { gateId } : undefined);
        // Either decision resumes the run, and it can pause again, at a gate or at a question: keep its agent.
        const nextPause = pauseOf(result);
        if (nextPause !== undefined) {
          repaused = true;
          const nextId = nextPause.durableRunId ?? durableRunId;
          pending.set(nextId, nextId === durableRunId ? entry : { ...entry, durableRunId: nextId });
          emitResourceChanged("approvals", "re-paused", nextId);
          emitResourceChanged("interactions", "re-paused", nextId);
          return;
        }
        entry.onResult?.(result);
        costSettled = runCostSettled(result);
      } catch (e) {
        cortexLog("warn", "approvals", `resumed durable run (${decision}) failed`, {
          durableRunId,
          ...(entry.cortexRunId ? { cortexRunId: entry.cortexRunId } : {}),
          error: e instanceof Error ? e.message : String(e),
        });
      } finally {
        unwatchLive();
      }
      if (repaused) return;
      await costSettled;
      emitResourceChanged("approvals", "finalized", durableRunId);
      emitResourceChanged("interactions", "finalized", durableRunId);
      try {
        entry.onDispose?.();
      } catch {
        /* cleanup is best-effort */
      }
      try {
        await agent.dispose();
      } catch {
        /* dispose is best-effort */
      }
    })();
    return { ok: true };
  },
  /**
   * Drop + dispose every OTHER paused run of `agentId`. A relaunch of the same
   * agent supersedes its earlier paused run (the user retried instead of
   * answering it); keeping both stacks identical approval prompts forever.
   * Returns the superseded durable runIds. Not for Continue or Fork: they reuse the
   * agent id of the run they come from, so this would drop a paused origin or a paused
   * sibling fork that a person can still answer.
   */
  async supersedeForAgent(agentId: string, keepDurableRunId: string): Promise<readonly string[]> {
    const stale = [...pending.values()].filter((e) => !e.owner && e.agentId === agentId && e.durableRunId !== keepDurableRunId);
    for (const e of stale) await durableApprovals.finalize(e.durableRunId);
    return stale.map((e) => e.durableRunId);
  },
  /** Drop a resolved entry; an agent-owned entry's agent is disposed (best-effort). */
  async finalize(durableRunId: string): Promise<void> {
    const entry = pending.get(durableRunId);
    pending.delete(durableRunId);
    emitResourceChanged("approvals", "finalized", durableRunId);
    emitResourceChanged("interactions", "finalized", durableRunId);
    if (entry?.onDispose) {
      try {
        entry.onDispose();
      } catch {
        /* cleanup is best-effort */
      }
    }
    if (entry?.agent) {
      try {
        await entry.agent.dispose();
      } catch {
        /* dispose is best-effort */
      }
    }
  },
};
