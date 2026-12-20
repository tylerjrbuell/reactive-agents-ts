/**
 * Single-run desk: REST bootstrap + live WS (`/ws/live/:agentId?runId=`) with server-side replay.
 */
import { get, writable } from "svelte/store";
import { createWsClient } from "./ws-client.js";
import { CORTEX_SERVER_URL } from "../constants.js";
import { foldRunCost, foldRunStrategy, initialRunStrategy, isUserStopResult, runStrategyOf, type RunStrategyState, type StructuredOutputReportWire, type ThroughputSample } from "@reactive-agents/ui-core";
import { throughputSampleOf } from "../llm-throughput.js";
import { effectiveBound, planBudgetEffective } from "../plan-budget.js";
import { abortStatusOf, awaitingStatusOf, isAwaitingStatus } from "../run-live-status.js";
import { createRunControls } from "./run-control.js";
import { controlFactsOf } from "@reactive-agents/ui-core";
import { isTraceOnlyRun, traceOnlyPatch } from "./trace-only-run.js";
import { eventDedupeKey } from "../event-key.js";
import { runRootsOf, type ExtraRoot } from "../additional-roots.js";

/**
 * `stopped`: ended from outside (desk Stop, or a chat turn stopped or left mid-run).
 * `blocked`: a guardrail ended it (`AgentAborted` reason `guardrail`).
 */
export type RunStatus =
  | "live"
  | "completed"
  | "failed"
  | "paused"
  | "stopped"
  | "blocked"
  | "loading"
  // Held at a human gate (`RunPaused`): waiting for the user's approval or reply; not running, not ended.
  | "awaiting-approval"
  | "awaiting-interaction";

/** A finished run: nothing more will happen to it. */
export function isRunSettled(status: RunStatus): boolean {
  return status === "completed" || status === "failed" || status === "stopped" || status === "blocked";
}

/**
 * The run view's status for a `GET /api/runs/:runId` row. `stopped` stays
 * stopped (B3: it used to read as completed, so a stopped run showed Finished).
 */
export function runStatusOfSummary(status: string): RunStatus {
  switch (status) {
    case "live":
      return "live";
    case "failed":
      return "failed";
    case "paused":
      return "paused";
    case "awaiting-approval":
    case "awaiting-interaction":
      return status;
    case "stopped":
    case "cancelled":
      return "stopped";
    case "blocked":
      return "blocked";
    default:
      return "completed";
  }
}

export interface RunVitals {
  readonly entropy: number;
  readonly trajectory: "CONVERGING" | "EXPLORING" | "STRESSED" | "DIVERGING";
  readonly tokensUsed: number;
  /** Provider-reported input half, accumulated across LLM calls; absent when never reported. */
  readonly tokensIn?: number;
  /** Provider-reported output half, accumulated across LLM calls; absent when never reported. */
  readonly tokensOut?: number;
  /** Cache-adjusted billed tokens, accumulated; absent when never reported. */
  readonly billedTokens?: number;
  /** Hidden-reasoning tokens, accumulated; absent when never reported. */
  readonly reasoningTokens?: number;
  /** USD spend (ui-core `foldRunCost`); a lower bound when `costComplete` is false. */
  readonly cost: number;
  /** False when a model call had no known price; absent = complete. */
  readonly costComplete?: boolean;
  readonly durationMs: number;
  /**
   * Every LLM call's throughput fields (`LLMRequestCompleted` durationMs / tokensOut /
   * firstTokenMs), in order; the run's average speed is ui-core `throughputOfCalls` over them.
   */
  readonly llmCalls?: readonly ThroughputSample[];
  /**
   * Outer kernel-loop count (`ReasoningIterationProgress.iteration`, `AgentCompleted.totalIterations`).
   * Compare to `maxIterations`; aligns with trace rows (one step row per loop tick).
   */
  readonly loopIteration: number;
  /**
   * Highest reasoning-step index from `ReasoningStepCompleted` (`step` / `totalSteps`).
   * Can exceed `loopIteration` when strategies emit multiple steps per outer loop.
   */
  readonly reasoningSteps: number;
  readonly maxIterations: number;
  /** The plan-raised iteration bound (`plan_budget_raised`), once announced; progress events keep the configured bound. */
  readonly planBudgetMax?: number;
  /** LLM provider name (e.g. "anthropic", "openai") — from LLMRequestCompleted */
  readonly provider?: string;
  /** LLM model name (e.g. "claude-sonnet-4-6") — from LLMRequestCompleted */
  readonly model?: string;
  /**
   * Reasoning strategy the run started with (e.g. "reactive") — ui-core `foldRunStrategy`,
   * the rule the server's stored run row uses too (resolved config > kernel loop > step event).
   */
  readonly strategy?: string;
  /** The strategy fold behind `strategy` / `switchedStrategy`. */
  readonly strategyFold?: RunStrategyState;
  /** Provider switched to after fallback — from ProviderFallbackActivated */
  readonly fallbackProvider?: string;
  /**
   * Strategy the run ended on after a mid-run switch — from the last `StrategySwitched.to`.
   * `strategy` stays the one the run started with, so the pill reads `reactive → plan-execute-reflect`.
   */
  readonly switchedStrategy?: string;
  /** Resolved tool disclosure and the layer that decided it — from `AgentStarted.config.disclosure` (run-started.config). */
  readonly disclosure?: { readonly mode: string; readonly source: string; /** Tokens per turn the allocator ran against (absent on older runs). */ readonly schemaBudget?: number };
  /** Extra directories the run had beside its workspace — from `AgentStarted.config.builder.tools.additionalRoots` (absolute paths); absent when none. */
  readonly extraRoots?: readonly ExtraRoot[];
  /** `AgentCompleted.outcome.toleratedBy` — set only when the runtime shipped success over a kernel `partial`. */
  readonly toleratedBy?: string;
  /** `AgentCompleted.outcome.statusReason` — why the runtime shipped its final status. */
  readonly statusReason?: string;
}

/** Tolerance facts from `AgentCompleted.outcome`; empty when the run was not tolerated. */
/** A stored event's report field is a real report (has an outcome), not a stray value. */
function reportOf(v: unknown): boolean {
  return typeof v === "object" && v !== null && ((v as { outcome?: unknown }).outcome === "success" || (v as { outcome?: unknown }).outcome === "failure");
}

function readTolerance(p: Record<string, unknown>): Pick<RunVitals, "toleratedBy" | "statusReason"> {
  const o = p.outcome;
  if (!o || typeof o !== "object") return {};
  const { tolerated, toleratedBy, statusReason } = o as { tolerated?: unknown; toleratedBy?: unknown; statusReason?: unknown };
  if (tolerated !== true) return {};
  return {
    toleratedBy: typeof toleratedBy === "string" && toleratedBy ? toleratedBy : "tolerance lane",
    ...(typeof statusReason === "string" && statusReason ? { statusReason } : {}),
  };
}

/** `AgentStarted.config.disclosure` → `{ mode, source }`; empty on emitters that predate it. */
function readDisclosure(p: Record<string, unknown>): Pick<RunVitals, "disclosure"> {
  const c = p.config;
  const d = c && typeof c === "object" ? (c as { disclosure?: unknown }).disclosure : undefined;
  if (!d || typeof d !== "object") return {};
  const { mode, source, schemaBudget } = d as { mode?: unknown; source?: unknown; schemaBudget?: unknown };
  if (typeof mode !== "string" || typeof source !== "string") return {};
  return { disclosure: { mode, source, ...(typeof schemaBudget === "number" ? { schemaBudget } : {}) } };
}

export interface CortexLiveMsg {
  readonly v?: number;
  readonly ts: number;
  readonly agentId: string;
  readonly runId: string;
  readonly source?: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

type RunEventRow = {
  ts: number;
  type: string;
  payload: string;
};

export interface RunState {
  readonly runId: string;
  readonly agentId: string;
  readonly status: RunStatus;
  /** True when the server responded 404 for this run id. */
  readonly notFound?: boolean;
  readonly vitals: RunVitals;
  readonly events: CortexLiveMsg[];
  /** Populated from `DebriefCompleted` — shape matches framework `DebriefPayload`. */
  readonly debrief: unknown | null;
  readonly isChat: boolean;
  /** Set when the run exists only as a framework trace file (`source: "trace"`): no stored events, so cost and duration are unknown. */
  readonly traceOnly?: true;
  /** Accumulated streaming text from TextDelta events (live only, not persisted).
   *  Resets at each ReasoningIterationProgress boundary. */
  readonly streamText: string;
  /** Error message from AgentCompleted or TaskFailed when run failed. */
  readonly errorMessage: string | null;
  /** Typed structured output (`.withOutputSchema`) — from `StructuredOutputExtracted`. */
  readonly structuredObject: unknown | null;
  /** Lenient parse-fail message when extraction failed. */
  readonly structuredError: string | null;
  /** How the typed object was obtained: the framework's `StructuredOutputReported` (or the runner's `StructuredOutputExtracted.objectReport`). */
  readonly structuredReport: StructuredOutputReportWire | null;
  /** Per-run launch config snapshot (from `launch_params_json`); enables Rerun / Edit & Rerun. */
  readonly launchParams: Record<string, unknown> | null;
  /** Run label (`display_name`, else the saved agent's name). */
  readonly displayName?: string;
  /** The saved agent (gateway or Lab) that ran this, when `agentId` names one: "Continue in chat" binds to it. */
  readonly savedAgentName?: string;
  /** The chat session that started this run (or its root run), when it still exists. */
  readonly chatSessionId?: string;
  readonly chatSessionName?: string;
  /** The run this one continues (a Continue's new run), from the run row; absent on ordinary and older runs. */
  readonly continuedFrom?: string;
}

/** The vitals of a run before any event has landed. */
export const DEFAULT_VITALS: RunVitals = {
  entropy: 0,
  trajectory: "EXPLORING",
  tokensUsed: 0,
  cost: 0,
  durationMs: 0,
  loopIteration: 0,
  reasoningSteps: 0,
  maxIterations: 0,  // 0 = unknown; VitalsStrip omits the /N suffix when 0
};

function readTokensUsed(p: Record<string, unknown>): number {
  const raw = p.tokensUsed;
  if (typeof raw === "number") return raw;
  if (raw && typeof raw === "object" && "total" in raw && typeof (raw as { total: unknown }).total === "number") {
    return (raw as { total: number }).total;
  }
  return 0;
}

/** Run cost after one event (ui-core `foldRunCost`, the rule the server stores). */
function costOf(v: RunVitals, type: string, p: Record<string, unknown>): Pick<RunVitals, "cost" | "costComplete"> {
  const next = foldRunCost({ usd: v.cost, complete: v.costComplete !== false }, type, p);
  return { cost: next.usd, ...(next.complete ? {} : { costComplete: false }) };
}

/** Fold one live message into the run vitals. Exported for tests. */
export function updateVitals(v: RunVitals, msg: CortexLiveMsg, runStartMs: number): RunVitals {
  const prior = v.strategyFold ?? initialRunStrategy;
  const fold = foldRunStrategy(prior, msg.type, msg.payload);
  return fold === prior ? foldVitals(v, msg, runStartMs) : foldVitals(withStrategy(v, fold), msg, runStartMs);
}

/** `strategy` / `switchedStrategy` from the shared strategy fold. */
function withStrategy(v: RunVitals, fold: RunStrategyState): RunVitals {
  const { strategy, switchedTo } = runStrategyOf(fold);
  const { strategy: _s, switchedStrategy: _w, ...rest } = v;
  return { ...rest, strategyFold: fold, ...(strategy ? { strategy } : {}), ...(switchedTo ? { switchedStrategy: switchedTo } : {}) };
}

function foldVitals(v: RunVitals, msg: CortexLiveMsg, runStartMs: number): RunVitals {
  const p = msg.payload;
  switch (msg.type) {
    case "EntropyScored": {
      const composite = typeof p.composite === "number" ? p.composite : v.entropy;
      const shape =
        p.trajectory && typeof p.trajectory === "object" && "shape" in p.trajectory
          ? String((p.trajectory as { shape: string }).shape)
          : "";
      const trajectory =
        shape === "converging"
          ? "CONVERGING"
          : shape === "diverging"
            ? "DIVERGING"
            : composite > 0.75
              ? "STRESSED"
              : "EXPLORING";
      return { ...v, entropy: composite, trajectory };
    }
    // AgentStarted fires first — definitive provider + model at run start
    case "AgentStarted":
      return {
        ...v,
        provider: typeof p.provider === "string" && p.provider ? p.provider : v.provider,
        model:    typeof p.model    === "string" && p.model    ? p.model    : v.model,
        ...readDisclosure(p),
        ...(runRootsOf(p.config).length > 0 ? { extraRoots: runRootsOf(p.config) } : {}),
      };
    case "LLMRequestCompleted": {
      const inHalf = typeof p.tokensIn === "number" ? p.tokensIn : undefined;
      const outHalf = typeof p.tokensOut === "number" ? p.tokensOut : undefined;
      const billed = typeof p.billedTokens === "number" ? p.billedTokens : undefined;
      const reasoning = typeof p.reasoningTokens === "number" ? p.reasoningTokens : undefined;
      const sample = throughputSampleOf(p);
      return {
        ...v,
        ...(sample ? { llmCalls: [...(v.llmCalls ?? []), sample] } : {}),
        tokensUsed: v.tokensUsed + readTokensUsed(p),
        ...(inHalf !== undefined ? { tokensIn: (v.tokensIn ?? 0) + inHalf } : {}),
        ...(outHalf !== undefined ? { tokensOut: (v.tokensOut ?? 0) + outHalf } : {}),
        ...(billed !== undefined ? { billedTokens: (v.billedTokens ?? 0) + billed } : {}),
        ...(reasoning !== undefined ? { reasoningTokens: (v.reasoningTokens ?? 0) + reasoning } : {}),
        ...costOf(v, msg.type, p),
        durationMs: Math.max(0, msg.ts - runStartMs),
        // LLMRequestCompleted.model may be the "actual" model used (e.g. after routing)
        // Override AgentStarted values with the real model from the first LLM call
        provider: (typeof p.provider === "string" && p.provider && p.provider !== "unknown") ? p.provider : v.provider,
        model:    (typeof p.model    === "string" && p.model    && p.model    !== "unknown") ? p.model    : v.model,
      };
    }
    case "ReasoningStepCompleted": {
      const steps =
        typeof p.totalSteps === "number"
          ? p.totalSteps
          : typeof p.step === "number"
            ? p.step
            : v.reasoningSteps;
      const clamped = Math.max(v.reasoningSteps, Math.max(0, steps));
      return { ...v, reasoningSteps: clamped };
    }
    case "GuardFiredEmitted": {
      const raised = planBudgetEffective(msg.type, p);
      return raised === undefined ? v : { ...v, planBudgetMax: raised, maxIterations: effectiveBound(v.maxIterations, raised) };
    }
    case "ReasoningIterationProgress": {
      const iter = typeof p.iteration === "number" ? p.iteration : v.loopIteration;
      // maxIterations: use what the framework configured, never let it grow with actual count.
      // If agent runs over, we just show "26" not "26/26" — handled in VitalsStrip display.
      const max =
        typeof p.maxIterations === "number" && p.maxIterations > 0
          ? effectiveBound(p.maxIterations, v.planBudgetMax)
          : v.maxIterations;
      const clampedLoop = Math.max(v.loopIteration, Math.max(0, iter));
      return {
        ...v,
        loopIteration: clampedLoop,
        maxIterations: max,
      };
    }
    // A stopped or cancelled run may never send AgentCompleted (a terminate
    // during a model call): its end is the stop event's time, never the
    // duration of its last finished model call.
    case "AgentAborted":
      if (typeof p.durationMs === "number" && p.durationMs > 0) return { ...v, durationMs: p.durationMs };
      return runStartMs > 0 && msg.ts > runStartMs ? { ...v, durationMs: Math.max(v.durationMs, msg.ts - runStartMs) } : v;
    case "AgentStopped":
    case "AgentTerminated":
    case "ExecutionCancelled":
    case "TaskFailed":
      return runStartMs > 0 && msg.ts > runStartMs ? { ...v, durationMs: Math.max(v.durationMs, msg.ts - runStartMs) } : v;
    case "AgentCompleted":
      return {
        ...v,
        loopIteration:
          typeof p.totalIterations === "number" ? p.totalIterations : v.loopIteration,
        tokensUsed: typeof p.totalTokens === "number" ? p.totalTokens : v.tokensUsed,
        durationMs: typeof p.durationMs === "number" ? p.durationMs : v.durationMs,
        ...costOf(v, msg.type, p),
        ...readTolerance(p),
      };
    // The run's billed total (debrief call included) replaces the provisional per-call sum.
    case "RunCostFinalized": {
      const { costComplete: _provisional, ...rest } = v;
      return { ...rest, ...costOf(v, msg.type, p) };
    }
    case "ProviderFallbackActivated":
      return {
        ...v,
        fallbackProvider: typeof p.toProvider === "string" ? p.toProvider : v.fallbackProvider,
      };
    default:
      return v;
  }
}

/**
 * The run's status after one live message. Same rules as the server and the
 * Runs list (`run-live-status.ts`): `ExecutionCancelled`, `AgentStopped` (desk
 * Stop) and `AgentTerminated` stop the run, and a
 * stopped run that then reports a failure (or a debrief) stays stopped.
 * Exported for tests.
 */
export function deriveStatus(current: RunStatus, msg: CortexLiveMsg): RunStatus {
  if (msg.type === "AgentPaused") return current === "stopped" ? current : "paused";
  if (msg.type === "AgentResumed") {
    if (isRunSettled(current)) return current;
    return "live";
  }
  if (msg.type === "ExecutionCancelled" || msg.type === "AgentStopped" || msg.type === "AgentTerminated") return "stopped";
  // Held at a human gate: waiting for the user, not live. The resumed segment starts it again.
  if (msg.type === "RunPaused" && !isRunSettled(current)) return awaitingStatusOf(msg.payload);
  if ((msg.type === "AgentStarted" || msg.type === "ReasoningIterationProgress") && isAwaitingStatus(current)) return "live";
  if (current === "blocked" && (msg.type === "TaskFailed" || msg.type === "AgentCompleted" || msg.type === "DebriefCompleted")) {
    return current;
  }
  if (current === "stopped" && (msg.type === "TaskFailed" || msg.type === "AgentCompleted" || msg.type === "DebriefCompleted")) {
    return current;
  }
  if (msg.type === "AgentCompleted") return pSuccess(msg.payload) ? "completed" : isUserStopResult(msg.payload) ? "stopped" : "failed";
  if (msg.type === "TaskFailed") return "failed";
  // The run's effect failed without AgentCompleted (e.g. an output guardrail block).
  if (msg.type === "AgentAborted") return isRunSettled(current) ? current : abortStatusOf(msg.payload);
  // Debrief may fire before or after AgentCompleted; never promote a known failure back to completed.
  if (msg.type === "DebriefCompleted") return current === "failed" ? "failed" : "completed";
  if (current === "loading" && msg.type) return "live";
  return current;
}

/** True unless the framework explicitly reported failure (`success === false`). */
function pSuccess(p: Record<string, unknown>): boolean {
  return p.success !== false;
}

export interface CreateRunStoreOptions {
  readonly fetchImpl?: typeof fetch;
}

export function createRunStore(runId: string, options?: CreateRunStoreOptions) {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);

  const state = writable<RunState>({
    runId,
    agentId: "",
    status: "loading",
    vitals: DEFAULT_VITALS,
    events: [],
    debrief: null,
    isChat: false,
    streamText: "",
    errorMessage: null,
    structuredObject: null,
    structuredError: null,
    structuredReport: null,
    launchParams: null,
  });

  const controls = createRunControls({
    runId,
    fetchFn,
    onPausedInProcess: () => state.update((s) => ({ ...s, status: "paused" })),
  });

  let unsubMsg: (() => void) | null = null;
  let liveWs: ReturnType<typeof createWsClient> | null = null;
  let runStartMs = Date.now();
  const seenEventKeys = new Set<string>();

  function applyEvent(msg: CortexLiveMsg) {
    const key = eventDedupeKey(msg);
    if (seenEventKeys.has(key)) return;
    seenEventKeys.add(key);
    state.update((s) => {
      if (msg.runId && msg.runId !== runId) return s;
      const events = [...s.events, msg];
      const vitals = updateVitals(s.vitals, msg, runStartMs);
      const status = deriveStatus(s.status, msg);
      let debrief = s.debrief;
      if (msg.type === "DebriefCompleted" && msg.payload.debrief && typeof msg.payload.debrief === "object") {
        debrief = msg.payload.debrief;
      }
      const isChat = s.isChat || msg.type === "ChatTurn";

      // Typed structured output (.withOutputSchema) — surfaced by the runner.
      let structuredObject = s.structuredObject;
      let structuredError = s.structuredError;
      let structuredReport = s.structuredReport;
      if (msg.type === "StructuredOutputExtracted") {
        if ("object" in msg.payload) structuredObject = msg.payload.object;
        if (typeof msg.payload.objectError === "string") structuredError = msg.payload.objectError;
        if (reportOf(msg.payload.objectReport)) structuredReport = msg.payload.objectReport as StructuredOutputReportWire;
      } else if (msg.type === "StructuredOutputReported" && reportOf(msg.payload.report)) {
        structuredReport = msg.payload.report as StructuredOutputReportWire;
      }

      // Live streaming text — accumulate TextDelta, clear on new iteration
      let streamText = s.streamText;
      if (msg.type === "TextDelta") {
        const delta = typeof msg.payload.text === "string" ? msg.payload.text
          : typeof msg.payload.delta === "string" ? msg.payload.delta : "";
        streamText = s.streamText + delta;
      } else if (msg.type === "ReasoningIterationProgress") {
        streamText = ""; // new iteration clears the streaming buffer
      }

      // Extract error message from failure events
      let errorMessage = s.errorMessage;
      // A stop the user asked for carries only a generic note: not an error.
      if (msg.type === "AgentCompleted" && msg.payload.success === false && typeof msg.payload.error === "string" && !isUserStopResult(msg.payload)) {
        errorMessage = msg.payload.error;
      } else if (msg.type === "AgentAborted" && typeof msg.payload.error === "string" && msg.payload.error && errorMessage === null) {
        errorMessage = msg.payload.error;
      } else if (msg.type === "TaskFailed") {
        const errStr = typeof msg.payload.error === "string" ? msg.payload.error
          : typeof msg.payload.reason === "string" ? msg.payload.reason : null;
        if (errStr) errorMessage = errStr;
      }

      return {
        ...s,
        events,
        vitals,
        status,
        debrief,
        streamText,
        isChat,
        errorMessage,
        structuredObject,
        structuredError,
        structuredReport,
        agentId: msg.agentId || s.agentId,
      };
    });
    // The framework's own control events first (they carry the real applied state and latency), then the run's
    // status, which answers a pending Pause / Stop / Terminate when no such event came (older runs, trace-only).
    if (!msg.runId || msg.runId === runId) {
      const facts = controlFactsOf(msg.type, msg.payload);
      if (facts !== null) controls.onControlEvent(facts);
    }
    controls.onStatus(get(state).status);
  }

  async function init() {
    try {
      const res = await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}`);
      if (!res.ok) {
        state.update((s) => ({ ...s, status: "failed", ...(res.status === 404 ? { notFound: true } : {}) }));
        return;
      }
      const body = (await res.json()) as { source?: unknown };
      if (isTraceOnlyRun(body)) {
        // Trace file only: nothing stored to replay and nothing live to follow.
        state.update((s) => ({ ...s, ...traceOnlyPatch(body, s.vitals) }));
        return;
      }
      const run = body as {
        agentId: string;
        status: string;
        startedAt?: number;
        iterationCount?: number;
        tokensUsed?: number;
        cost?: number;
        costComplete?: false;
        debrief?: string | null;
        errorMessage?: string | null;
        launchParams?: Record<string, unknown>;
        displayName?: string;
        agentRecordName?: string;
        chatSessionId?: string;
        chatSessionName?: string;
        continuedFrom?: string;
      };
      runStartMs = typeof run.startedAt === "number" ? run.startedAt : Date.now();
      const mapped = runStatusOfSummary(run.status);

      // Parse debrief from DB (stored as JSON string)
      let parsedDebrief: unknown = null;
      if (typeof run.debrief === "string" && run.debrief) {
        try { parsedDebrief = JSON.parse(run.debrief); } catch { /* ignore */ }
      }

      state.update((s) => ({
        ...s,
        agentId: run.agentId,
        status: mapped === "live" && s.events.length === 0 ? "loading" : mapped,
        launchParams: run.launchParams ?? s.launchParams,
        ...(run.displayName ? { displayName: run.displayName } : {}),
        ...(run.agentRecordName ? { savedAgentName: run.agentRecordName } : {}),
        ...(run.chatSessionId ? { chatSessionId: run.chatSessionId, isChat: true } : {}),
        ...(run.chatSessionName ? { chatSessionName: run.chatSessionName } : {}),
        ...(run.continuedFrom ? { continuedFrom: run.continuedFrom } : {}),
        debrief: parsedDebrief ?? s.debrief,
        errorMessage: run.errorMessage ?? s.errorMessage,
        vitals: {
          ...s.vitals,
          // DB stores a single merged count until we persist both; replayed events refine this.
          loopIteration: run.iterationCount ?? s.vitals.loopIteration,
          reasoningSteps: run.iterationCount ?? s.vitals.reasoningSteps,
          tokensUsed: run.tokensUsed ?? s.vitals.tokensUsed,
          cost: run.cost ?? s.vitals.cost,
          ...(run.costComplete === false ? { costComplete: false } : {}),
          durationMs: Date.now() - runStartMs,
        },
      }));

      // Hydrate from persisted events so run detail survives navigation/remount
      // even if live WS reconnect/replay lags or is temporarily unavailable.
      const eventsRes = await fetchFn(
        `${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/events`,
      );
      if (eventsRes.ok) {
        const rows = (await eventsRes.json()) as RunEventRow[];
        for (const row of rows) {
          let payload: Record<string, unknown> = {};
          try {
            payload = JSON.parse(row.payload) as Record<string, unknown>;
          } catch {
            // keep empty payload for malformed legacy rows
          }
          applyEvent({
            ts: row.ts,
            type: row.type,
            payload,
            runId,
            agentId: run.agentId,
            source: "eventbus",
            v: 1,
          });
        }
      }

      liveWs = createWsClient(
        `/ws/live/${encodeURIComponent(run.agentId)}?runId=${encodeURIComponent(runId)}`,
      );
      unsubMsg = liveWs.onMessage((raw) => {
        const msg = raw as CortexLiveMsg;
        if (!msg?.type) return;
        applyEvent(msg);
      });
    } catch {
      state.update((s) => ({ ...s, status: "failed" }));
    }
  }

  void init();

  async function resume() {
    try {
      await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/resume`, {
        method: "POST",
      });
      state.update((s) => (isRunSettled(s.status) ? s : { ...s, status: "live" }));
    } catch {
      /* network / server error */
    }
  }

  /** Relaunch a new run from this run's stored config snapshot. Returns the new
   * run id (or null on failure — e.g. no snapshot / server error). */
  async function rerun(): Promise<string | null> {
    try {
      const res = await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/rerun`, {
        method: "POST",
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { runId?: string };
      return body.runId ?? null;
    } catch {
      return null;
    }
  }

  async function deleteRun(): Promise<boolean> {
    try {
      const res = await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}`, {
        method: "DELETE",
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // ── Durable HITL (Phase E) ── approve/deny a run paused on an approval gate.
  async function approve(reason?: string) {
    try {
      await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reason ? { reason } : {}),
      });
      state.update((s) => (isRunSettled(s.status) ? s : { ...s, status: "live" }));
    } catch {
      /* network / server error */
    }
  }

  async function deny(reason: string) {
    try {
      await fetchFn(`${CORTEX_SERVER_URL}/api/runs/${encodeURIComponent(runId)}/deny`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      });
    } catch {
      /* network / server error */
    }
  }

  return {
    subscribe: state.subscribe,
    /** The pending Pause / Stop / Terminate (`run-control-state.ts`): drawn by the run header. */
    control: controls.pending,
    /** The last control the framework reported applied, with its latency (`RunControlApplied`). */
    controlApplied: controls.applied,
    pause: controls.pause,
    resume,
    stop: controls.stop,
    /** Immediate abort: interrupts the in-flight model call (Stop waits for the next step). */
    terminate: controls.terminate,
    rerun,
    approve,
    deny,
    deleteRun,
    destroy: () => {
      unsubMsg?.();
      unsubMsg = null;
      liveWs?.close();
      liveWs = null;
    },
  };
}

export type RunStore = ReturnType<typeof createRunStore>;
