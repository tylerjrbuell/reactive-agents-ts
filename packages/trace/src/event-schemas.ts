// packages/trace/src/event-schemas.ts
//
// One Effect Schema per trace-event kind, checked at load (`parseTrace`) so a
// line whose payload does not match its `kind` (wrong field type, malformed
// nested shape) is skipped and counted, never handed to a reader such as
// `analyzeCause` as if it were well-formed (09-UNIFIED-PROGRAM §6.9).
//
// The TypeScript types in `events.ts`, `signal-events.ts` and core stay the
// one declaration of each shape. Every schema here is annotated with the type
// it validates (`Schema.Schema<T>`), and `Schema.Schema` is invariant in its
// type parameter, so a schema that is looser or stricter than its type is a
// compile error. A field added to or changed on an event type breaks the
// build here until the schema follows it.
//
// Excess properties are allowed: a newer writer may add an optional field
// that an older reader does not know, and the line still loads.

import { Either, ParseResult, Schema } from "effect"
import {
  ContentPartSummarySchema,
  type ContextAttribution,
  type ContextWindowSize,
  type LlmCallPurpose,
  type ProviderTimingsReport,
  type Rationale,
  type RunAbortReason,
  type StructuredAttemptReport,
  type StructuredOutputReport,
  type ToolCallFailureKind,
  type ToolCallReplacedReason,
  type ToolSchemaManifest,
  type ToolSurfaceAllocation,
} from "@reactive-agents/core"
import type { ContractRef, RunOutcome, TraceEvent } from "./events.js"
import type { ToolSurfaceChange } from "./context-attribution.js"
import type { RunSignalTally } from "./signal-events.js"

const S = Schema
const opt = Schema.optional
const Str = Schema.String
const Num = Schema.Number
const Bool = Schema.Boolean
const Strings = Schema.Array(Schema.String)
const Rec = Schema.Record({ key: Schema.String, value: Schema.Unknown })

/** Base fields every event carries (`TraceEventBase`). */
const base = {
  runId: Str,
  timestamp: Num,
  iter: Num,
  seq: Num,
  rootRunId: opt(Str),
  parentRunId: opt(Str),
  depth: opt(Num),
}

// ─── Nested shapes (each pinned to the type it validates) ─────────────────────

const RationaleSchema: Schema.Schema<Rationale> = S.Struct({
  why: Str,
  refs: opt(Strings),
  alternatives: opt(S.Array(S.Struct({ option: Str, rejectedBecause: Str }))),
  confidence: opt(Num),
})

const RunAbortReasonSchema: Schema.Schema<RunAbortReason> = S.Literal("timeout", "user-stop", "terminate", "abort", "guardrail")

const ToolCallFailureKindSchema: Schema.Schema<ToolCallFailureKind> = S.Literal("not-executed", "failed", "timed-out", "refused")

const ToolCallReplacedReasonSchema: Schema.Schema<ToolCallReplacedReason> = S.Literal(
  "duplicate-replay",
  "duplicate-refusal",
  "repetition-guard",
  "write-before-read",
  "tool-policy",
)

const LlmCallPurposeSchema: Schema.Schema<LlmCallPurpose> = S.Literal("think", "plan", "synthesize", "extract", "classify", "verify")

const Severity = S.Literal("pass", "warn", "reject", "escalate")

const RunSignalTallySchema: Schema.Schema<RunSignalTally> = S.Struct({
  opened: Num,
  rendered: Num,
  remediated: Num,
  ignored: Num,
  contradicted: Num,
  ambiguous: Num,
  unobserved: Num,
})

const RunOutcomeSchema: Schema.Schema<RunOutcome> = S.Struct({
  status: S.Literal("completed", "partial", "abstained", "failed"),
  terminatedBy: S.NullOr(Str),
  provenance: S.Literal("model-final", "synthesized", "tool-artifact", "sentinel", "none"),
  verdict: S.NullOr(S.Struct({ accepted: Bool, summary: Str })),
  answerSatisfied: S.NullOr(Bool),
  success: Bool,
  authority: opt(Str),
  kernelAuthority: opt(Str),
  deliverable: opt(S.NullOr(S.Struct({ outcome: S.Literal("pass", "block"), reason: Str, accepted: Bool }))),
  verifierVerdict: opt(S.NullOr(S.Struct({ verified: Bool, failedChecks: Strings }))),
  outstanding: opt(Strings),
  errorClass: opt(Str),
  statusReason: opt(Str),
  tolerated: opt(Bool),
  toleratedBy: opt(Str),
})

const StructuredOutputReportSchema: Schema.Schema<StructuredOutputReport> = S.Struct({
  outcome: S.Literal("success", "failure"),
  layer: S.NullOr(S.Literal("native", "prompt", "repaired", "coerced", "retried")),
  native: S.Literal("not-attempted", "succeeded", "failed", "contract-rejected"),
  attempts: Num,
  promptAttempts: Num,
  repairs: S.Array(
    S.Literal(
      "extract-json-block",
      "strip-comments",
      "single-quotes",
      "python-literals",
      "non-finite",
      "unescaped-newlines",
      "trailing-commas",
      "close-unclosed",
    ),
  ),
  coerced: Bool,
  budgetEscalated: Bool,
  fieldErrors: S.Array(S.Struct({ path: Str, message: Str })),
  failure: opt(
    S.Struct({ kind: S.Literal("invalid-json", "schema-mismatch", "empty-output", "llm-error"), message: Str }),
  ),
})

const StructuredAttemptReportSchema: Schema.Schema<StructuredAttemptReport> = S.Struct({
  attempt: Num,
  inputTokens: opt(Num),
  outputTokens: opt(Num),
  stopReason: opt(Str),
  thinkingChars: opt(Num),
  parsed: Bool,
})

const ProviderTimingsReportSchema: Schema.Schema<ProviderTimingsReport> = S.Struct({
  loadMs: opt(Num),
  prefillMs: opt(Num),
  decodeMs: opt(Num),
  totalMs: opt(Num),
})

const TokenSource = S.Literal("provider", "tokenizer", "estimate")
const SectionKind = S.Literal(
  "persona",
  "environment",
  "goal",
  "skills",
  "memory",
  "tool-index",
  "guidance",
  "standing-frame",
  "task",
  "history",
  "tool-results",
  "scratchpad",
  "other",
)

const ContextAttributionSchema: Schema.Schema<ContextAttribution> = S.Struct({
  sections: S.Array(S.Struct({ section: SectionKind, chars: Num, tokens: Num, tokenSource: TokenSource, items: opt(Num) })),
  changes: opt(
    S.Array(
      S.Struct({
        change: S.Literal("dropped", "compacted", "compressed", "spilled"),
        section: SectionKind,
        ref: opt(Str),
        tool: opt(Str),
        charsBefore: opt(Num),
        charsAfter: opt(Num),
      }),
    ),
  ),
  harnessTail: opt(Str),
})

const ContextWindowSizeSchema: Schema.Schema<ContextWindowSize> = S.Struct({
  tokens: Num,
  source: S.Literal("provider", "capability", "declared", "estimated"),
})

const ToolSchemaManifestSchema: Schema.Schema<ToolSchemaManifest> = S.Struct({
  hash: Str,
  tools: S.Array(S.Struct({ name: Str, wireChars: Num, tokens: opt(Num), tokenSource: opt(TokenSource) })),
  bodies: opt(S.Array(S.Struct({ name: Str, schema: S.Unknown }))),
})

const ToolSurfaceAllocationSchema: Schema.Schema<ToolSurfaceAllocation> = S.Struct({
  mode: S.Literal("auto", "all", "disclosed"),
  entries: S.Array(
    S.Struct({
      tool: Str,
      presentation: S.Literal("full", "compact", "index"),
      reason: S.Literal("pinned", "promoted", "ranked", "budget", "index", "floor", "all", "disclosed"),
      tokens: Num,
    }),
  ),
  spent: Num,
  budget: opt(Num),
  overrun: Num,
})

const ToolSurfaceChangeSchema: Schema.Schema<ToolSurfaceChange> = S.Struct({
  trigger: S.Literal("discover-tools", "allocator", "mcp-load", "mcp-drop", "unknown"),
  added: opt(Strings),
  removed: opt(Strings),
})

const ContractRefSchema: Schema.Schema<ContractRef> = S.Struct({
  id: Str,
  kind: Str,
  provenance: opt(
    S.Struct({
      source: S.Literal("task-text", "required-tools", "task-contract", "floor"),
      span: opt(S.Struct({ start: Num, end: Num })),
    }),
  ),
})

// ─── Event schemas ────────────────────────────────────────────────────────────

const PhaseBoundary = S.Struct({ ...base, kind: S.Literal("phase-enter", "phase-exit"), phase: Str, durationMs: opt(Num) })

const IterationBoundary = S.Struct({
  ...base,
  kind: S.Literal("iteration-enter", "iteration-exit"),
  strategy: opt(Str),
  maxIterations: opt(Num),
  toolsThisStep: opt(Strings),
})

const ToolCall = S.Struct({
  ...base,
  kind: S.Literal("tool-call-start", "tool-call-end"),
  toolName: Str,
  args: opt(S.Unknown),
  result: opt(S.Unknown),
  resultTruncated: opt(Bool),
  durationMs: opt(Num),
  ok: opt(Bool),
  error: opt(Str),
  rationale: opt(RationaleSchema),
  llmCallId: opt(Str),
  notExecuted: opt(Bool),
  failureKind: opt(ToolCallFailureKindSchema),
  initiator: opt(S.Literal("harness")),
  replaced: opt(ToolCallReplacedReasonSchema),
})

const LLMExchange = S.Struct({
  ...base,
  kind: S.Literal("llm-exchange"),
  provider: Str,
  model: Str,
  requestKind: S.Literal("complete", "stream", "completeStructured"),
  systemPrompt: S.Union(Str, S.Undefined),
  systemPromptTruncated: opt(Bool),
  systemPromptChars: opt(Num),
  availableSkillsChars: opt(Num),
  messages: S.Array(
    S.Struct({
      role: S.Literal("system", "user", "assistant", "tool"),
      content: Str,
      truncated: opt(Bool),
      parts: opt(S.Array(ContentPartSummarySchema)),
    }),
  ),
  toolSchemaNames: Strings,
  purpose: opt(LlmCallPurposeSchema),
  temperature: opt(Num),
  maxTokens: opt(Num),
  callId: opt(Str),
  promptPrefixHash: opt(Str),
  toolSurfaceHash: opt(Str),
  contextWindow: opt(ContextWindowSizeSchema),
  toolSchemas: opt(ToolSchemaManifestSchema),
  context: opt(ContextAttributionSchema),
  toolIndex: opt(Str),
  toolSurfaceChange: opt(ToolSurfaceChangeSchema),
  response: S.Struct({
    content: Str,
    truncated: opt(Bool),
    toolCalls: opt(S.Array(S.Struct({ name: Str, arguments: opt(S.Unknown) }))),
    stopReason: opt(Str),
    tokensIn: opt(Num),
    tokensOut: opt(Num),
    usage: opt(
      S.Struct({
        inputTokens: opt(Num),
        outputTokens: opt(Num),
        totalTokens: opt(Num),
      }),
    ),
    cacheCreationTokensIn: opt(Num),
    cacheReadTokensIn: opt(Num),
    costUsd: opt(Num),
    durationMs: opt(Num),
    error: opt(S.Struct({ class: Str, message: Str })),
    thinkingChars: opt(Num),
    thinkingPreview: opt(Str),
    attempts: opt(S.Array(StructuredAttemptReportSchema)),
    timings: opt(ProviderTimingsReportSchema),
  }),
})

/** Distributes over the union: the event type whose `kind` admits `K`. */
type EventOfKind<K extends TraceEvent["kind"], E = TraceEvent> = E extends { readonly kind: infer EK }
  ? K extends EK
    ? E
    : never
  : never

/**
 * The schema for each trace-event kind. The mapped type pins every entry to
 * exactly its event type, and a kind added to the `TraceEvent` union without
 * a schema here is a compile error.
 */
const SCHEMA_BY_KIND: { readonly [K in TraceEvent["kind"]]: Schema.Schema<EventOfKind<K>> } = {
  "run-started": S.Struct({
    ...base,
    kind: S.Literal("run-started"),
    task: Str,
    model: Str,
    provider: Str,
    seed: opt(Num),
    taskTruncated: opt(Bool),
    config: Rec,
    origin: opt(Str),
    isContinuation: opt(Bool),
    continuedFrom: opt(Str),
  }),
  "run-completed": S.Struct({
    ...base,
    kind: S.Literal("run-completed"),
    status: S.Literal("success", "failure", "cancelled"),
    output: opt(Str),
    outputTruncated: opt(Bool),
    error: opt(Str),
    terminatedBy: opt(Str),
    totalTokens: Num,
    totalCostUsd: Num,
    costComplete: opt(Bool),
    durationMs: Num,
    signals: opt(RunSignalTallySchema),
    outcome: opt(RunOutcomeSchema),
  }),
  "run-aborted": S.Struct({
    ...base,
    kind: S.Literal("run-aborted"),
    causeClass: S.Literal("failure", "defect", "interrupt"),
    reason: opt(RunAbortReasonSchema),
    error: opt(Str),
    durationMs: Num,
  }),
  "run-paused": S.Struct({
    ...base,
    kind: S.Literal("run-paused"),
    gate: S.Literal("approval", "interaction"),
    toolName: opt(Str),
    interactionKind: opt(Str),
    iteration: Num,
    durationMs: Num,
  }),
  "run-cost-finalized": S.Struct({ ...base, kind: S.Literal("run-cost-finalized"), totalCostUsd: Num, costComplete: Bool }),
  "phase-enter": PhaseBoundary,
  "phase-exit": PhaseBoundary,
  "iteration-enter": IterationBoundary,
  "iteration-exit": IterationBoundary,
  "structured-output-reported": S.Struct({
    ...base,
    kind: S.Literal("structured-output-reported"),
    strategy: opt(Str),
    report: StructuredOutputReportSchema,
  }),
  "entropy-scored": S.Struct({
    ...base,
    kind: S.Literal("entropy-scored"),
    composite: Num,
    sources: S.Struct({
      token: S.NullOr(Num),
      structural: Num,
      semantic: S.NullOr(Num),
      behavioral: Num,
      contextPressure: Num,
    }),
    sourcesPresent: Num,
    confidence: S.Literal("high", "medium", "low"),
    trajectoryShape: Str,
    modelTier: S.Literal("frontier", "local", "unknown"),
  }),
  "decision-evaluated": S.Struct({
    ...base,
    kind: S.Literal("decision-evaluated"),
    decisionType: Str,
    confidence: Num,
    reason: Str,
    rationale: opt(RationaleSchema),
  }),
  "intervention-dispatched": S.Struct({
    ...base,
    kind: S.Literal("intervention-dispatched"),
    decisionType: Str,
    patchKind: Str,
    cost: S.Struct({ tokensEstimated: Num, latencyMsEstimated: Num }),
    telemetry: Rec,
  }),
  "intervention-suppressed": S.Struct({
    ...base,
    kind: S.Literal("intervention-suppressed"),
    decisionType: Str,
    reason: S.Literal(
      "below-entropy-threshold",
      "below-iteration-threshold",
      "over-budget",
      "max-fires-exceeded",
      "mode-advisory",
      "mode-off",
      "no-handler",
    ),
  }),
  "state-patch-applied": S.Struct({ ...base, kind: S.Literal("state-patch-applied"), patchKind: Str, diff: Rec }),
  "tool-call-start": ToolCall,
  "tool-call-end": ToolCall,
  "message-appended": S.Struct({
    ...base,
    kind: S.Literal("message-appended"),
    role: S.Literal("user", "assistant", "tool", "system"),
    tokenCount: Num,
  }),
  "strategy-switched": S.Struct({
    ...base,
    kind: S.Literal("strategy-switched"),
    from: Str,
    to: Str,
    reason: Str,
    rationale: opt(RationaleSchema),
  }),
  "kernel-state-snapshot": S.Struct({
    ...base,
    kind: S.Literal("kernel-state-snapshot"),
    status: S.Literal("thinking", "acting", "observing", "done", "failed", "evaluating", "paused"),
    toolsUsed: Strings,
    scratchpadKeys: Strings,
    stepsCount: Num,
    stepsByType: S.Record({ key: Str, value: Num }),
    outputPreview: S.NullOr(Str),
    outputLen: Num,
    messagesCount: Num,
    tokens: Num,
    cost: Num,
    llmCalls: Num,
    // Required keys whose value may be `undefined`: JSON drops them, so a
    // missing key is read as `undefined` (see the `exact: false` validators).
    terminatedBy: S.Union(Str, S.Undefined),
    pendingGuidance: S.Union(Rec, S.Undefined),
    terminationRationale: opt(RationaleSchema),
  }),
  "verifier-verdict": S.Struct({
    ...base,
    kind: S.Literal("verifier-verdict"),
    action: Str,
    terminal: Bool,
    source: opt(S.Literal("kernel", "runtime")),
    verified: Bool,
    severity: opt(Severity),
    summary: Str,
    checks: S.Array(S.Struct({ name: Str, passed: Bool, reason: opt(Str), severity: opt(Severity) })),
  }),
  "guard-fired": S.Struct({
    ...base,
    kind: S.Literal("guard-fired"),
    guard: Str,
    outcome: S.Literal("pass", "redirect", "terminate", "block", "warn"),
    reason: Str,
    metadata: opt(Rec),
  }),
  "llm-exchange": LLMExchange,
  "content-part-degraded": S.Struct({
    ...base,
    kind: S.Literal("content-part-degraded"),
    part: ContentPartSummarySchema,
    role: S.Literal("user", "assistant", "tool"),
    reason: Str,
  }),
  "harness-signal-injected": S.Struct({
    ...base,
    kind: S.Literal("harness-signal-injected"),
    signalKind: S.Literal(
      "redirect",
      "nudge",
      "block",
      "completion-gap",
      "rule-violation",
      "dispatcher-status",
      "loop-graceful",
      "other",
    ),
    origin: Str,
    contentPreview: Str,
    contentLen: Num,
    metadata: opt(Rec),
    signalId: opt(Str),
    targetTool: opt(Str),
    targetPolicy: opt(S.Literal("denied-tool-retry", "alternate-tool", "synthesize", "required-tool", "other")),
  }),
  "signal-rendered": S.Struct({
    ...base,
    kind: S.Literal("signal-rendered"),
    signalId: Str,
    renderedInIter: Num,
    renderedSection: S.Literal("guidance"),
    llmCallId: opt(Str),
  }),
  "signal-effect": S.Struct({
    ...base,
    kind: S.Literal("signal-effect"),
    signalId: Str,
    response: S.Literal("remediated", "ignored", "contradicted", "ambiguous"),
    observedTool: opt(Str),
    observedSubject: opt(Str),
    detail: opt(Str),
  }),
  "assumption-recorded": S.Struct({
    ...base,
    kind: S.Literal("assumption-recorded"),
    assumption: Str,
    rationale: RationaleSchema,
  }),
  "curator-decision": S.Struct({
    ...base,
    kind: S.Literal("curator-decision"),
    action: S.Literal("kept", "dropped", "compressed", "marked-untrusted"),
    targetRef: Str,
    rationale: RationaleSchema,
  }),
  "tool-surface-resolved": S.Struct({
    ...base,
    kind: S.Literal("tool-surface-resolved"),
    visible: Strings,
    callable: Strings,
    reasons: S.Array(S.Struct({ tool: Str, reason: Str })),
    allocation: opt(ToolSurfaceAllocationSchema),
  }),
  "contract-compiled": S.Struct({
    ...base,
    kind: S.Literal("contract-compiled"),
    requirements: S.Array(ContractRefSchema),
    deliverables: S.Array(ContractRefSchema),
    horizon: Str,
    currentTurn: opt(S.Struct({ offset: Num, historyStripped: Bool })),
  }),
  assessment: S.Struct({
    ...base,
    kind: S.Literal("assessment"),
    phase: Str,
    band: Str,
    evidenceDelta: Num,
    requirementsSatisfied: Num,
    requirementsOutstanding: Num,
    deliverablesProduced: Num,
    deliverablesMissing: Num,
    burnRatio: Num,
  }),
  "projection-rendered": S.Struct({
    ...base,
    kind: S.Literal("projection-rendered"),
    sections: Strings,
    refs: Strings,
    droppedRefs: Strings,
    chars: Num,
    window: opt(Num),
    tier: opt(Str),
    compressions: opt(S.Array(S.Struct({ tool: Str, rawChars: Num, shownChars: Num, budget: Num }))),
  }),
  "control-resolution": S.Struct({
    ...base,
    kind: S.Literal("control-resolution"),
    action: Str,
    reason: Str,
    proposals: S.Array(S.Struct({ source: Str, action: Str })),
  }),
  "ledger-entry": S.Struct({ ...base, kind: S.Literal("ledger-entry"), entries: S.Array(Rec) }),
  "checklist-inferred": S.Struct({
    ...base,
    kind: S.Literal("checklist-inferred"),
    itemId: Str,
    groupKey: Str,
    evidence: S.Struct({ seq: Num, kind: S.Literal("tool-result", "artifact", "requirement"), detail: Str }),
  }),
  "environment-updated": S.Struct({
    ...base,
    kind: S.Literal("environment-updated"),
    changes: S.Array(S.Struct({ kind: Str, summary: Str })),
  }),
  "eval-graded": S.Struct({
    ...base,
    kind: S.Literal("eval-graded"),
    score: Num,
    passed: Bool,
    threshold: opt(Num),
    checks: S.Array(S.Struct({ name: Str, passed: Bool, detail: opt(Str) })),
    grader: Str,
    taskId: Str,
    suiteHash: opt(Str),
    source: opt(S.Literal("bench", "trace-regrade")),
  }),
  "bot-home-fact": S.Struct({
    ...base,
    kind: S.Literal("bot-home-fact"),
    agentId: Str,
    action: S.Literal("compiled", "resolved", "loaded", "written", "rejected"),
    schemaVersion: opt(Num),
    reason: opt(Str),
    metadata: opt(Rec),
  }),
  "work-item-fact": S.Struct({
    ...base,
    kind: S.Literal("work-item-fact"),
    agentId: Str,
    workItemId: Str,
    action: S.Literal("created", "transitioned", "completed", "cancelled"),
    fromStatus: opt(S.NullOr(Str)),
    toStatus: Str,
    version: opt(Num),
    reason: opt(Str),
    actor: opt(Str),
    metadata: opt(Rec),
  }),
  "wakeup-boundary-fact": S.Struct({
    ...base,
    kind: S.Literal("wakeup-boundary-fact"),
    agentId: opt(Str),
    messageId: opt(Str),
    senderId: opt(Str),
    wakeupKind: opt(Str),
    outcome: S.Literal("started", "completed", "deduped", "budgeted", "rejected"),
    hopCount: opt(Num),
    trust: opt(Str),
    origin: opt(Str),
    reason: opt(Str),
    field: opt(Str),
    metadata: opt(Rec),
  }),
  "decision-gate-fact": S.Struct({
    ...base,
    kind: S.Literal("decision-gate-fact"),
    agentId: opt(Str),
    gateId: Str,
    workItemId: Str,
    gateKind: S.Literal("approval", "interaction", "decision"),
    action: S.Literal("opened", "answered", "cancelled", "expired"),
    decision: opt(S.Literal("approved", "denied")),
    decidedBy: opt(Str),
    reason: opt(Str),
    metadata: opt(Rec),
  }),
  "wait-service-fact": S.Struct({
    ...base,
    kind: S.Literal("wait-service-fact"),
    agentId: opt(Str),
    waitId: Str,
    dedupKey: opt(Str),
    eventName: opt(Str),
    workItemId: opt(Str),
    action: S.Literal("registered", "woken", "deduped", "expired", "cancelled"),
    deadlineAt: opt(Num),
    wakeupId: opt(Str),
    reason: opt(Str),
    metadata: opt(Rec),
  }),
}

// ─── Validation ───────────────────────────────────────────────────────────────

/**
 * Why a JSONL line was not loaded as a trace event.
 * - `invalid-json`: the line is not JSON.
 * - `not-an-event`: not an object, or a base field (`runId`, `timestamp`,
 *   `iter`, `seq`, `kind`) is missing or has the wrong type.
 * - `unknown-kind`: `kind` is not a trace-event kind this reader knows.
 * - `schema:<kind>`: the payload does not match that kind's schema.
 * - `duplicate-seq`: a second copy of an event already loaded (same run, same `seq`).
 */
export type TraceSkipReason =
  | "invalid-json"
  | "not-an-event"
  | "unknown-kind"
  | "duplicate-seq"
  | `schema:${TraceEvent["kind"]}`

/** Result of checking one parsed JSONL value against the trace-event schemas. */
export type TraceEventCheck =
  | { readonly ok: true; readonly event: TraceEvent }
  | {
      readonly ok: false
      readonly reason: Exclude<TraceSkipReason, "invalid-json" | "duplicate-seq">
      /** First schema issue as `path: message`; present for `schema:<kind>` only. */
      readonly detail?: string
    }

// `exact: false`: a missing key is read as `undefined`, which is how JSON
// stores a required field whose value is `undefined` (e.g. `terminatedBy`).
// The pinned map above is what proves each schema matches its type; here the
// schemas are only run, so they are widened to one element type.
const SCHEMAS: ReadonlyMap<string, Schema.Schema.AnyNoContext> = new Map(Object.entries(SCHEMA_BY_KIND))
const IS_BY_KIND = new Map<string, (u: unknown) => u is TraceEvent>(
  [...SCHEMAS].map(([kind, schema]) => [kind, Schema.is(schema, { exact: false })]),
)

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)

const isKnownKind = (kind: string): kind is TraceEvent["kind"] => IS_BY_KIND.has(kind)

const firstIssue = (kind: TraceEvent["kind"], x: unknown): string | undefined => {
  const schema = SCHEMAS.get(kind)
  if (schema === undefined) return undefined
  const result = ParseResult.validateEither(schema, { exact: false, errors: "first" })(x)
  if (Either.isRight(result)) return undefined
  const [issue] = ParseResult.ArrayFormatter.formatIssueSync(result.left)
  return issue === undefined ? undefined : `${issue.path.join(".")}: ${issue.message}`
}

/**
 * Check one parsed JSONL value: base fields, a known `kind`, then that kind's
 * schema (field types and nested shapes). On failure, says why.
 *
 * @param x A value parsed from one JSONL line.
 */
export function checkTraceEvent(x: unknown): TraceEventCheck {
  if (!isRecord(x)) return { ok: false, reason: "not-an-event" }
  if (
    typeof x.runId !== "string" ||
    typeof x.timestamp !== "number" ||
    typeof x.iter !== "number" ||
    typeof x.seq !== "number" ||
    typeof x.kind !== "string"
  ) {
    return { ok: false, reason: "not-an-event" }
  }
  const kind = x.kind
  const is = IS_BY_KIND.get(kind)
  if (is === undefined || !isKnownKind(kind)) return { ok: false, reason: "unknown-kind" }
  if (!is(x)) return { ok: false, reason: `schema:${kind}`, detail: firstIssue(kind, x) }
  return { ok: true, event: x }
}

/**
 * Type-narrowing helper: true when `x` is a trace event whose payload matches
 * its kind's schema (base fields, known `kind`, field types, nested shapes).
 */
export function isTraceEvent(x: unknown): x is TraceEvent {
  return checkTraceEvent(x).ok
}
