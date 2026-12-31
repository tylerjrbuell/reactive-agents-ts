// packages/trace/src/normalize.ts
//
// Pure, Effect-free mapper from raw AgentEvents to the shared TraceEvent
// taxonomy. This module imports ONLY types (via `import type`) so it can be
// bundled into a browser context without pulling in `node:fs/promises` (which
// recorder.ts / replay.ts reach for at the package root).
//
// The `seq` is injected by the caller so this module stays free of any process
// global state — the recorder owns the monotonic counter (see layer.ts).

import type { AgentEvent } from "@reactive-agents/core";
import type {
  TraceEvent,
  RunStartedEvent,
  RunCompletedEvent,
  RunAbortedEvent,
  RunPausedEvent,
  RunOutcome,
  EntropyScoredEvent,
  DecisionEvaluatedEvent,
  StrategySwitchedEvent,
  InterventionDispatchedEvent,
  InterventionSuppressedEvent,
  KernelStateSnapshotEvent,
  VerifierVerdictEvent,
  GuardFiredEvent,
  LLMExchangeEvent,
  ContentPartDegradedEvent,
  HarnessSignalInjectedEvent,
  SignalRenderedEvent,
  SignalEffectEvent,
  ToolCallEvent,
  AssumptionRecordedEvent,
  CuratorDecisionEvent,
  ToolSurfaceResolvedEvent,
  ContractCompiledEvent,
  AssessmentEvent,
  ProjectionRenderedEvent,
  ControlResolutionEvent,
  LedgerEntryTraceEvent,
  ChecklistInferredTraceEvent,
  EnvironmentUpdatedTraceEvent,
  IterationBoundaryEvent,
  StructuredOutputReportedTraceEvent,
  RunCostFinalizedEvent,
  BotHomeFactEvent,
  WorkItemFactEvent,
  WakeupBoundaryFactEvent,
  DecisionGateFactEvent,
  WaitServiceFactEvent,
} from "./events.js";
import { isContextAttribution, isContextWindowSize, isToolSchemaManifest, isToolSurfaceAllocation, isToolSurfaceChange } from "./context-attribution.js";

/**
 * Context-economy fields (2026-12-01) the producers will stamp before core's
 * event types carry them. Read through this widened view and shape-checked, so
 * a malformed value is dropped instead of reaching a reader. Once core types
 * them, the reads stay correct unchanged.
 */
type ContextEconomyFields = {
  readonly callId?: unknown
  readonly llmCallId?: unknown
  readonly contextWindow?: unknown
  readonly toolSchemas?: unknown
  readonly context?: unknown
  readonly systemPromptChars?: unknown
  readonly availableSkillsChars?: unknown
}

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

const finiteNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

const nonNegativeFiniteNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const normalizeExchangeUsage = (
  response: Extract<AgentEvent, { readonly _tag: "LLMExchangeEmitted" }>["response"],
): LLMExchangeEvent["response"]["usage"] => {
  const rawUsage = response.usage;
  const inputTokens = finiteNumber(rawUsage?.inputTokens) ?? finiteNumber(response.tokensIn);
  const outputTokens = finiteNumber(rawUsage?.outputTokens) ?? finiteNumber(response.tokensOut);
  const totalTokens =
    finiteNumber(rawUsage?.totalTokens) ??
    (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseStructuredFailure = (v: unknown): Record<string, unknown> | undefined => {
  if (isRecord(v)) return v.ok === false ? v : undefined;
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) && parsed.ok === false ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** `{ llmCallId }` when the raw event carries a non-empty one, else `{}`. */
const llmCallIdOf = (raw: object): { readonly llmCallId?: string } => {
  const id = nonEmpty((raw as ContextEconomyFields).llmCallId);
  return id !== undefined ? { llmCallId: id } : {};
};

/**
 * `entropy-scored.sourcesPresent`: the count of non-null sources, 2-4.
 * Matches the sensor's own confidence-driving count (composite.ts):
 * contextPressure is excluded because it is structurally never null, so
 * including it would make the range 3-5 instead of the 2-4 the sensor's
 * confidence tiers are keyed off. Structural and behavioral are always present.
 * Shared with the loader's upgrade of older lines (`legacy-lines.ts`).
 */
export const entropySourcesPresent = (s: { readonly token: number | null; readonly semantic: number | null }): number =>
  (s.token !== null ? 1 : 0) + 1 + (s.semantic !== null ? 1 : 0) + 1;

/** `entropy-scored.confidence`: the sensor's value, `"low"` when absent or unknown. */
export const entropyConfidenceOf = (v: unknown): EntropyScoredEvent["confidence"] =>
  v === "high" || v === "medium" || v === "low" ? v : "low";

/** `entropy-scored.modelTier`: the sensor's value, `"unknown"` when absent or unknown. */
export const entropyModelTierOf = (v: unknown): EntropyScoredEvent["modelTier"] =>
  v === "frontier" || v === "local" ? v : "unknown";

export function toTraceEvent(raw: AgentEvent, seq: number): TraceEvent | null {
  switch (raw._tag) {
    case "AgentStarted": {
      // B8-T3b: correlate to the delegation tree. Absent ⇒ a root run
      // (rootRunId = its own runId, depth 0).
      const corr = raw as typeof raw & {
        rootRunId?: string
        parentRunId?: string
        depth?: number
        // Additive, optional: the runtime stamps the envelope posture here
        // (core `AgentStarted` type + runtime emit are a follow-up); absent
        // ⇒ execute, and the trace stays byte-identical to before.
        posture?: string
        // Additive, optional (P-5): explicit continuation identity for child
        // runs resumed via `manage-agents continue` (or equivalent).
        isContinuation?: unknown
        continuedFrom?: unknown
      }
      const configRecord = raw.config ?? {}
      const continuedFrom = nonEmpty(corr.continuedFrom) ?? nonEmpty(configRecord.continuedFrom)
      const isContinuation = continuedFrom !== undefined || corr.isContinuation === true
      const ev: RunStartedEvent = {
        kind: "run-started",
        runId: raw.taskId,
        rootRunId: corr.rootRunId ?? raw.taskId,
        depth: corr.depth ?? 0,
        ...(corr.parentRunId ? { parentRunId: corr.parentRunId } : {}),
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        // GH #236: the real prompt, stamped by the emitter (capped at 64KB
        // there, `taskTruncated` marks a clip). The "" fallback keeps
        // traces and emit paths predating the fix valid: old hand-rolled
        // AgentStarted events without `task` still normalize cleanly.
        task: raw.task ?? "",
        model: raw.model,
        provider: raw.provider,
        // The resolved harness config the emitter stamped (`{ mechanisms,
        // builder, env }`); posture folds in additively. Absent ⇒ `{}` as before.
        config: {
          ...configRecord,
          ...(corr.posture === "plan" ? { posture: corr.posture } : {}),
        },
        ...(raw.origin !== undefined ? { origin: raw.origin } : {}),
        ...(raw.taskTruncated === true ? { taskTruncated: true } : {}),
        ...(isContinuation ? { isContinuation: true } : {}),
        ...(continuedFrom !== undefined ? { continuedFrom } : {}),
      }
      return ev
    }

    case "AgentCompleted": {
      const corr = raw as typeof raw & {
        rootRunId?: string
        parentRunId?: string
        depth?: number
        // Additive, optional (Plan 8 K1): the kernel's reconciled terminal
        // outcome, forwarded by the publisher once core `AgentCompleted` +
        // runtime emit carry it (follow-up); absent ⇒ trace byte-identical.
        outcome?: RunOutcome
      }
      const ev: RunCompletedEvent = {
        kind: "run-completed",
        runId: raw.taskId,
        rootRunId: corr.rootRunId ?? raw.taskId,
        depth: corr.depth ?? 0,
        ...(corr.parentRunId ? { parentRunId: corr.parentRunId } : {}),
        timestamp: Date.now(),
        iter: -1,
        seq,
        status: raw.success ? "success" : "failure",
        error: raw.error,
        // Final deliverable (replay-rail W-C): the publisher caps at 64KB and
        // sets outputTruncated. Without this mapping, run-completed carried no
        // output and replay's diffTraces().outputDiff was structurally blind.
        ...(raw.output !== undefined ? { output: raw.output } : {}),
        ...(raw.outputTruncated === true ? { outputTruncated: true } : {}),
        ...(raw.terminationReason !== undefined ? { terminatedBy: raw.terminationReason } : {}),
        ...(raw.signals !== undefined ? { signals: raw.signals } : {}),
        ...(corr.outcome !== undefined ? { outcome: corr.outcome } : {}),
        totalTokens: raw.totalTokens,
        // An absent total is unknown spend, not $0: keep the field numeric
        // (the known lower bound, 0) and say it is incomplete. A present
        // total is complete unless the publisher flagged an unpriced call.
        totalCostUsd: raw.totalCostUsd ?? 0,
        costComplete: raw.totalCostUsd !== undefined && raw.costComplete !== false,
        durationMs: raw.durationMs,
      }
      return ev
    }

    case "RunCostFinalized": {
      // Keyed by taskId like run-started / run-completed, so the late record
      // lands in the same run's trace file.
      const ev: RunCostFinalizedEvent = {
        kind: "run-cost-finalized",
        runId: raw.taskId,
        timestamp: Date.now(),
        iter: -1,
        seq,
        totalCostUsd: raw.totalCostUsd,
        costComplete: raw.costComplete,
      }
      return ev
    }

    case "AgentAborted": {
      const ev: RunAbortedEvent = {
        kind: "run-aborted",
        runId: raw.taskId,
        rootRunId: raw.rootRunId ?? raw.taskId,
        depth: raw.depth ?? 0,
        ...(raw.parentRunId ? { parentRunId: raw.parentRunId } : {}),
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        causeClass: raw.causeClass,
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        ...(raw.error !== undefined ? { error: raw.error } : {}),
        durationMs: raw.durationMs,
      }
      return ev
    }

    case "RunPaused": {
      // The segment's terminal when a run stops at an approval or input gate:
      // readers classify the pause from this event instead of inferring it.
      const ev: RunPausedEvent = {
        kind: "run-paused",
        runId: raw.taskId,
        rootRunId: raw.rootRunId ?? raw.taskId,
        depth: raw.depth ?? 0,
        ...(raw.parentRunId ? { parentRunId: raw.parentRunId } : {}),
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        gate: raw.gate,
        ...(raw.toolName !== undefined ? { toolName: raw.toolName } : {}),
        ...(raw.interactionKind !== undefined ? { interactionKind: raw.interactionKind } : {}),
        iteration: raw.iteration,
        durationMs: raw.durationMs,
      }
      return ev
    }

    case "EntropyScored": {
      const src = raw.sources as {
        token: number | null
        structural: number
        semantic: number | null
        behavioral: number
        contextPressure: number
      }
      const sources = {
        token: src.token,
        structural: src.structural,
        semantic: src.semantic,
        behavioral: src.behavioral,
        contextPressure: src.contextPressure,
      }
      // Matches the sensor's own confidence-driving count (composite.ts) —
      // contextPressure is excluded because it is structurally never null, so
      // including it would make sourcesPresent range 3-5 instead of the real
      // 2-4 the sensor's confidence tiers are keyed off.
      const computedSourcesPresent = entropySourcesPresent(sources)
      // Fallback for pre-branch bus events recorded before this was published
      // at the source — derive from `sources` when the raw event doesn't
      // already carry it. `sourcesPresent` is not part of the raw bus-event
      // type (it's a trace-derived field), so it's read defensively via an
      // untyped view of the event.
      const rawSourcesPresent = (raw as unknown as { sourcesPresent?: unknown }).sourcesPresent
      const sourcesPresent =
        typeof rawSourcesPresent === "number" ? rawSourcesPresent : computedSourcesPresent
      const traj = raw.trajectory as { shape?: string } | undefined
      const confidence = entropyConfidenceOf(raw.confidence)
      const modelTier = entropyModelTierOf(raw.modelTier)
      const ev: EntropyScoredEvent = {
        kind: "entropy-scored",
        runId: raw.taskId,
        timestamp: Date.now(),
        iter: raw.iteration,
        seq,
        composite: raw.composite,
        sources,
        sourcesPresent,
        confidence,
        trajectoryShape: traj?.shape ?? "unknown",
        modelTier,
      }
      return ev
    }

    case "ReactiveDecision": {
      const hasImprovement =
        typeof raw.entropyAfter === "number" &&
        typeof raw.entropyBefore === "number" &&
        raw.entropyAfter < raw.entropyBefore
      // An explicit controller-supplied confidence wins: switch-strategy decisions
      // carry no entropyBefore/After pair, so the delta formula always fell to 0.
      const confidence =
        typeof raw.confidence === "number"
          ? Math.max(0, Math.min(1, raw.confidence))
          : hasImprovement
            ? Math.max(0, 1 - (raw.entropyAfter as number) / (raw.entropyBefore as number))
            : 0
      const ev: DecisionEvaluatedEvent = {
        kind: "decision-evaluated",
        runId: raw.taskId,
        timestamp: Date.now(),
        iter: raw.iteration,
        seq,
        decisionType: raw.decision,
        confidence,
        reason: raw.reason,
      }
      return ev
    }

    case "StrategySwitched": {
      const ev: StrategySwitchedEvent = {
        kind: "strategy-switched",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration ?? -1,
        seq,
        from: raw.from,
        to: raw.to,
        reason: raw.reason,
      }
      return ev
    }

    case "InterventionDispatched": {
      const ev: InterventionDispatchedEvent = {
        kind: "intervention-dispatched",
        runId: raw.taskId,
        timestamp: Date.now(),
        iter: raw.iteration,
        seq,
        decisionType: raw.decisionType,
        patchKind: raw.patchKind,
        cost: raw.cost,
        telemetry: raw.telemetry,
      }
      return ev
    }

    case "InterventionSuppressed": {
      const ev: InterventionSuppressedEvent = {
        kind: "intervention-suppressed",
        runId: raw.taskId,
        timestamp: Date.now(),
        iter: raw.iteration,
        seq,
        decisionType: raw.decisionType,
        reason: raw.reason,
      }
      return ev
    }

    // ─── Diagnostic events (Sprint 3.6) ───
    case "KernelStateSnapshotEmitted": {
      const ev: KernelStateSnapshotEvent = {
        kind: "kernel-state-snapshot",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        status: raw.status,
        toolsUsed: raw.toolsUsed,
        scratchpadKeys: raw.scratchpadKeys,
        stepsCount: raw.stepsCount,
        stepsByType: raw.stepsByType,
        outputPreview: raw.outputPreview,
        outputLen: raw.outputLen,
        messagesCount: raw.messagesCount,
        tokens: raw.tokens,
        cost: raw.cost,
        llmCalls: raw.llmCalls,
        terminatedBy: raw.terminatedBy,
        pendingGuidance: raw.pendingGuidance,
        ...(raw.terminationRationale ? { terminationRationale: raw.terminationRationale } : {}),
      }
      return ev
    }

    case "VerifierVerdictEmitted": {
      const ev: VerifierVerdictEvent = {
        kind: "verifier-verdict",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        action: raw.action,
        terminal: raw.terminal,
        ...(raw.source !== undefined ? { source: raw.source } : {}),
        verified: raw.verified,
        ...(raw.severity !== undefined ? { severity: raw.severity } : {}),
        summary: raw.summary,
        checks: raw.checks,
      }
      return ev
    }

    case "GuardFiredEmitted": {
      const ev: GuardFiredEvent = {
        kind: "guard-fired",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        guard: raw.guard,
        outcome: raw.outcome,
        reason: raw.reason,
        metadata: raw.metadata,
      }
      return ev
    }

    case "LLMExchangeEmitted": {
      const econ = raw as typeof raw & ContextEconomyFields
      const callId = nonEmpty(econ.callId)
      const toolIndex = nonEmpty(raw.toolIndex)
      const systemPromptChars = nonNegativeFiniteNumber(econ.systemPromptChars)
      const availableSkillsChars = nonNegativeFiniteNumber(econ.availableSkillsChars)
      const ev: LLMExchangeEvent = {
        kind: "llm-exchange",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        provider: raw.provider,
        model: raw.model,
        requestKind: raw.requestKind,
        systemPrompt: raw.systemPrompt,
        systemPromptTruncated: raw.systemPromptTruncated,
        ...(systemPromptChars !== undefined ? { systemPromptChars } : {}),
        ...(availableSkillsChars !== undefined ? { availableSkillsChars } : {}),
        messages: raw.messages,
        toolSchemaNames: raw.toolSchemaNames,
        // Conditional: absent stays absent, so historical goldens and every
        // trace recorded before 2026-07-28 stay byte-identical.
        ...(raw.purpose ? { purpose: raw.purpose } : {}),
        temperature: raw.temperature,
        maxTokens: raw.maxTokens,
        // Context economy (2026-12-01). The two hashes are already on core's
        // event (W2) but were dropped here, so no trace carried them. The rest
        // are shape-checked; absent or malformed stays absent.
        ...(callId !== undefined ? { callId } : {}),
        ...(raw.promptPrefixHash !== undefined ? { promptPrefixHash: raw.promptPrefixHash } : {}),
        ...(raw.toolSurfaceHash !== undefined ? { toolSurfaceHash: raw.toolSurfaceHash } : {}),
        ...(isContextWindowSize(econ.contextWindow) ? { contextWindow: econ.contextWindow } : {}),
        ...(isToolSchemaManifest(econ.toolSchemas) ? { toolSchemas: econ.toolSchemas } : {}),
        ...(isContextAttribution(econ.context) ? { context: econ.context } : {}),
        ...(toolIndex !== undefined ? { toolIndex } : {}),
        ...(isToolSurfaceChange(raw.toolSurfaceChange) ? { toolSurfaceChange: raw.toolSurfaceChange } : {}),
        response: (() => {
          const usage = normalizeExchangeUsage(raw.response);
          return usage !== undefined ? { ...raw.response, usage } : raw.response;
        })(),
      }
      return ev
    }

    case "ContentPartDegraded": {
      const ev: ContentPartDegradedEvent = {
        kind: "content-part-degraded",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        part: raw.part,
        role: raw.role,
        reason: raw.reason,
      }
      return ev
    }

    case "ToolCallStarted": {
      const ev: ToolCallEvent = {
        kind: "tool-call-start",
        runId: raw.taskId,
        timestamp: raw.timestamp ?? Date.now(),
        iter: raw.iteration ?? -1,
        seq,
        toolName: raw.toolName,
        ...(raw.rationale ? { rationale: raw.rationale } : {}),
        // Additive (core 2026-11-11): the post-heal arguments, when the emitter
        // has them. Absent stays absent, so older traces are byte-identical.
        ...(raw.args !== undefined ? { args: raw.args } : {}),
        ...llmCallIdOf(raw),
      }
      return ev
    }

    case "ReasoningIterationProgress": {
      // One finished loop (kernel iteration or plan-execute step), 1-based.
      // The canonical loop count: `traceStats.iterations` counts these.
      const ev: IterationBoundaryEvent = {
        kind: "iteration-exit",
        runId: raw.taskId,
        timestamp: Date.now(),
        iter: raw.iteration,
        seq,
        strategy: raw.strategy,
        maxIterations: raw.maxIterations,
        toolsThisStep: raw.toolsThisStep,
      }
      return ev
    }

    case "StructuredOutputReported": {
      const ev: StructuredOutputReportedTraceEvent = {
        kind: "structured-output-reported",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        ...(raw.strategy !== undefined ? { strategy: raw.strategy } : {}),
        report: raw.report,
      }
      return ev
    }

    case "ToolCallCompleted": {
      // Additive, optional: the kernel stamps the iteration the call ran in.
      // Absent => -1 as before.
      const completedIter = raw.iteration
      const truncate = (v: unknown): { value: unknown; truncated: boolean } => {
        try {
          const s = JSON.stringify(v)
          if (s === undefined) return { value: { replayUnserializable: true }, truncated: true }
          if (s.length > 8 * 1024) return { value: s.slice(0, 8 * 1024), truncated: true }
          return { value: v, truncated: false }
        } catch {
          return { value: { replayUnserializable: true }, truncated: true }
        }
      }
      const r = raw.result !== undefined ? truncate(raw.result) : undefined
      // P-3: structured `{ ok: false }` tool results (object or JSON-stringified,
      // e.g. `manage-agents continue` returning `{ ok: false, reason: "not-found" }`)
      // represent a tool-level failure even when the tool handler resolved without
      // throwing. Record `ok: false` and derive `error` from `result.error ?? result.reason`
      // when `raw.error` is absent, while keeping `result` intact for caller parsing.
      const structuredFailure = parseStructuredFailure(raw.result)
      const derivedError =
        raw.error ||
        (structuredFailure
          ? (nonEmpty(structuredFailure.error) ?? nonEmpty(structuredFailure.reason))
          : undefined)
      const ev: ToolCallEvent = {
        kind: "tool-call-end",
        runId: raw.taskId,
        timestamp: Date.now(),
        iter: completedIter ?? -1,
        seq,
        toolName: raw.toolName,
        durationMs: raw.durationMs,
        ok: structuredFailure ? false : raw.success,
        ...(raw.args !== undefined ? { args: raw.args } : {}),
        ...(r ? { result: r.value, resultTruncated: r.truncated || raw.resultTruncated === true } : {}),
        ...(derivedError ? { error: derivedError } : {}),
        ...llmCallIdOf(raw),
        ...(raw.notExecuted === true ? { notExecuted: true } : {}),
        ...(raw.failureKind !== undefined ? { failureKind: raw.failureKind } : {}),
        ...(raw.initiator !== undefined ? { initiator: raw.initiator } : {}),
        ...(raw.replaced !== undefined ? { replaced: raw.replaced } : {}),
      }
      return ev
    }

    case "AssumptionRecordedEmitted": {
      const ev: AssumptionRecordedEvent = {
        kind: "assumption-recorded",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        assumption: raw.assumption,
        rationale: raw.rationale,
      }
      return ev
    }

    case "CuratorDecisionEmitted": {
      const ev: CuratorDecisionEvent = {
        kind: "curator-decision",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        action: raw.action,
        targetRef: raw.targetRef,
        rationale: raw.rationale,
      }
      return ev
    }

    case "ToolSurfaceResolvedEmitted": {
      const ev: ToolSurfaceResolvedEvent = {
        kind: "tool-surface-resolved",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        visible: raw.visible,
        callable: raw.callable,
        reasons: raw.reasons,
        // Shape-checked: a malformed allocation is dropped, never handed to readers.
        ...(isToolSurfaceAllocation(raw.allocation) ? { allocation: raw.allocation } : {}),
      }
      return ev
    }

    case "ContractCompiledEmitted": {
      const ev: ContractCompiledEvent = {
        kind: "contract-compiled",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        requirements: raw.requirements,
        deliverables: raw.deliverables,
        horizon: raw.horizon,
        ...(raw.currentTurn !== undefined ? { currentTurn: raw.currentTurn } : {}),
      }
      return ev
    }

    case "AssessmentEmitted": {
      const ev: AssessmentEvent = {
        kind: "assessment",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        phase: raw.phase,
        band: raw.band,
        evidenceDelta: raw.evidenceDelta,
        requirementsSatisfied: raw.requirementsSatisfied,
        requirementsOutstanding: raw.requirementsOutstanding,
        deliverablesProduced: raw.deliverablesProduced,
        deliverablesMissing: raw.deliverablesMissing,
        burnRatio: raw.burnRatio,
      }
      return ev
    }

    case "ProjectionRenderedEmitted": {
      const ev: ProjectionRenderedEvent = {
        kind: "projection-rendered",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        sections: raw.sections,
        refs: raw.refs,
        droppedRefs: raw.droppedRefs,
        chars: raw.chars,
        // R4: carry the capability window + per-result compression detail so the
        // budget-inversion class is visible via `rax diagnose replay`, not just
        // the live console line.
        ...(raw.window !== undefined ? { window: raw.window } : {}),
        ...(raw.tier !== undefined ? { tier: raw.tier } : {}),
        ...(raw.compressions !== undefined ? { compressions: raw.compressions } : {}),
      }
      return ev
    }

    case "ControlResolutionEmitted": {
      const ev: ControlResolutionEvent = {
        kind: "control-resolution",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        action: raw.action,
        reason: raw.reason,
        proposals: raw.proposals,
      }
      return ev
    }

    case "HarnessSignalInjectedEmitted": {
      const ev: HarnessSignalInjectedEvent = {
        kind: "harness-signal-injected",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        signalKind: raw.signalKind,
        origin: raw.origin,
        contentPreview: raw.contentPreview,
        contentLen: raw.contentLen,
        metadata: raw.metadata,
        signalId: raw.signalId,
        targetTool: raw.targetTool,
        targetPolicy: raw.targetPolicy,
      }
      return ev
    }

    case "SignalRenderedEmitted": {
      const ev: SignalRenderedEvent = {
        kind: "signal-rendered",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        signalId: raw.signalId,
        renderedInIter: raw.renderedInIter,
        renderedSection: raw.renderedSection,
        ...llmCallIdOf(raw),
      }
      return ev
    }

    case "SignalEffectEmitted": {
      const ev: SignalEffectEvent = {
        kind: "signal-effect",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        signalId: raw.signalId,
        response: raw.response,
        observedTool: raw.observedTool,
        observedSubject: raw.observedSubject,
        detail: raw.detail,
      }
      return ev
    }

    case "LedgerEntryAppended": {
      // Wave C.2 slice 3 — the run ledger reaches the trace stream. The batch
      // is published once per kernel iteration boundary; each entry carries its
      // own ledger `seq` + `kind`, so we surface the whole batch and take this
      // event's `iter` from the entries' shared `iteration` (they are appended
      // within one transition). Trace `seq` is the caller's monotonic counter.
      const first = raw.entries[0] as { iteration?: unknown } | undefined
      const iter = typeof first?.iteration === "number" ? first.iteration : -1
      const ev: LedgerEntryTraceEvent = {
        kind: "ledger-entry",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter,
        seq,
        entries: raw.entries,
      }
      return ev
    }

    case "ChecklistInferred": {
      const ev: ChecklistInferredTraceEvent = {
        kind: "checklist-inferred",
        runId: raw.taskId,
        timestamp: raw.timestamp,
        iter: raw.iteration,
        seq,
        itemId: raw.itemId,
        groupKey: raw.groupKey,
        evidence: raw.evidence,
      }
      return ev
    }

    case "EnvironmentChanged": {
      const ev: EnvironmentUpdatedTraceEvent = {
        kind: "environment-updated",
        runId: raw.sessionId,
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        changes: raw.changes.map((c) => ({ kind: c.kind, summary: c.summary })),
      }
      return ev
    }

    case "BotHomeFact": {
      const ev: BotHomeFactEvent = {
        kind: "bot-home-fact",
        runId: raw.runId ?? raw.agentId ?? "bot-facts",
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        agentId: raw.agentId,
        action: raw.action,
        ...(raw.schemaVersion !== undefined ? { schemaVersion: raw.schemaVersion } : {}),
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
      }
      return ev
    }

    case "WorkItemFact": {
      const ev: WorkItemFactEvent = {
        kind: "work-item-fact",
        runId: raw.runId ?? raw.agentId ?? "bot-facts",
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        agentId: raw.agentId,
        workItemId: raw.workItemId,
        action: raw.action,
        ...(raw.fromStatus !== undefined ? { fromStatus: raw.fromStatus } : {}),
        toStatus: raw.toStatus,
        ...(raw.version !== undefined ? { version: raw.version } : {}),
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        ...(raw.actor !== undefined ? { actor: raw.actor } : {}),
        ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
      }
      return ev
    }

    case "WakeupBoundaryFact": {
      const ev: WakeupBoundaryFactEvent = {
        kind: "wakeup-boundary-fact",
        runId: raw.runId ?? raw.agentId ?? "bot-facts",
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        ...(raw.agentId !== undefined ? { agentId: raw.agentId } : {}),
        ...(raw.messageId !== undefined ? { messageId: raw.messageId } : {}),
        ...(raw.senderId !== undefined ? { senderId: raw.senderId } : {}),
        ...(raw.kind !== undefined ? { wakeupKind: raw.kind } : {}),
        outcome: raw.outcome,
        ...(raw.hopCount !== undefined ? { hopCount: raw.hopCount } : {}),
        ...(raw.trust !== undefined ? { trust: raw.trust } : {}),
        ...(raw.origin !== undefined ? { origin: raw.origin } : {}),
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        ...(raw.field !== undefined ? { field: raw.field } : {}),
        ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
      }
      return ev
    }

    case "DecisionGateFact": {
      const ev: DecisionGateFactEvent = {
        kind: "decision-gate-fact",
        runId: raw.runId ?? raw.agentId ?? "bot-facts",
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        ...(raw.agentId !== undefined ? { agentId: raw.agentId } : {}),
        gateId: raw.gateId,
        workItemId: raw.workItemId,
        gateKind: raw.kind,
        action: raw.action,
        ...(raw.decision !== undefined ? { decision: raw.decision } : {}),
        ...(raw.decidedBy !== undefined ? { decidedBy: raw.decidedBy } : {}),
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
      }
      return ev
    }

    case "WaitServiceFact": {
      const ev: WaitServiceFactEvent = {
        kind: "wait-service-fact",
        runId: raw.runId ?? raw.agentId ?? "bot-facts",
        timestamp: raw.timestamp,
        iter: -1,
        seq,
        ...(raw.agentId !== undefined ? { agentId: raw.agentId } : {}),
        waitId: raw.waitId,
        ...(raw.dedupKey !== undefined ? { dedupKey: raw.dedupKey } : {}),
        ...(raw.eventName !== undefined ? { eventName: raw.eventName } : {}),
        ...(raw.workItemId !== undefined ? { workItemId: raw.workItemId } : {}),
        action: raw.action,
        ...(raw.deadlineAt !== undefined ? { deadlineAt: raw.deadlineAt } : {}),
        ...(raw.wakeupId !== undefined ? { wakeupId: raw.wakeupId } : {}),
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
      }
      return ev
    }

    default:
      return null
  }
}
