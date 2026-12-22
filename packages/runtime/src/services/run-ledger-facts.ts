/**
 * run-ledger-facts.ts — Durable RunLedger facts on the C1 RunStore (Train 4 Slice 2).
 *
 * Persists Effect.Schema-validated, replayable `WorkItem`, `DecisionGate`, and
 * `StimulusEvaluated` facts inside the existing `runs.db` SQLite database.
 */
import { Data, Effect, ParseResult, Schema } from "effect";
import { randomUUID } from "node:crypto";
import type { DatabaseLike } from "@reactive-agents/runtime-shim";
import { emitDecisionGateAnswered, emitDecisionGateCancelled, emitDecisionGateOpened, emitWorkItemCreated, emitWorkItemTransitioned } from "./bot-fact-emitter.js";

// ─── WorkItem Schemas & State Machine ───

/** All valid {@link WorkItem} lifecycle statuses. */
export const WORK_ITEM_STATUSES = [
  "planned",
  "in_progress",
  "waiting",
  "needs_you",
  "done",
  "cancelled",
] as const;

/** Effect Schema for {@link WorkItemStatus}. */
export const WorkItemStatusSchema = Schema.Literal(...WORK_ITEM_STATUSES);
/** Lifecycle status of a durable {@link WorkItem}. */
export type WorkItemStatus = typeof WorkItemStatusSchema.Type;

/** Effect Schema for a durable, replayable {@link WorkItem}. */
export const WorkItemSchema = Schema.Struct({
  workItemId: Schema.NonEmptyTrimmedString,
  agentId: Schema.NonEmptyTrimmedString,
  title: Schema.NonEmptyTrimmedString,
  description: Schema.optional(Schema.String),
  status: WorkItemStatusSchema,
  version: Schema.Int.pipe(Schema.greaterThanOrEqualTo(1)),
  runId: Schema.optional(Schema.NonEmptyTrimmedString),
  metadata: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
});
/** Durable work item tracked in the C1 RunStore. */
export type WorkItem = typeof WorkItemSchema.Type;

/** Effect Schema for an append-only {@link WorkItemTransition} fact. */
export const WorkItemTransitionSchema = Schema.Struct({
  workItemId: Schema.NonEmptyTrimmedString,
  fromStatus: Schema.NullOr(WorkItemStatusSchema),
  toStatus: WorkItemStatusSchema,
  version: Schema.Int.pipe(Schema.greaterThanOrEqualTo(1)),
  reason: Schema.optional(Schema.String),
  runId: Schema.optional(Schema.NonEmptyTrimmedString),
  actor: Schema.optional(Schema.String),
  timestamp: Schema.Finite,
});
/** Append-only state transition record for a {@link WorkItem}. */
export type WorkItemTransition = typeof WorkItemTransitionSchema.Type;

/** Allowed state transitions for {@link WorkItem} (`done` and `cancelled` are terminal). */
export const ALLOWED_WORK_ITEM_TRANSITIONS: Readonly<
  Record<WorkItemStatus, readonly WorkItemStatus[]>
> = {
  planned: ["in_progress", "waiting", "needs_you", "cancelled"],
  in_progress: ["waiting", "needs_you", "done", "cancelled"],
  waiting: ["in_progress", "needs_you", "done", "cancelled"],
  needs_you: ["in_progress", "waiting", "done", "cancelled"],
  done: [],
  cancelled: [],
};

/** Check whether transitioning a {@link WorkItem} from `from` to `to` is valid. */
export function isValidWorkItemTransition(from: WorkItemStatus, to: WorkItemStatus): boolean {
  return ALLOWED_WORK_ITEM_TRANSITIONS[from].includes(to);
}

// ─── DecisionGate Schemas ───

/** All valid {@link DecisionGate} kinds. */
export const DECISION_GATE_KINDS = ["approval", "interaction", "decision"] as const;
/** Effect Schema for {@link DecisionGateKind}. */
export const DecisionGateKindSchema = Schema.Literal(...DECISION_GATE_KINDS);
/** Category of a {@link DecisionGate}. */
export type DecisionGateKind = typeof DecisionGateKindSchema.Type;

/** All valid {@link DecisionGate} lifecycle statuses. */
export const DECISION_GATE_STATUSES = ["pending", "answered", "cancelled"] as const;
/** Effect Schema for {@link DecisionGateStatus}. */
export const DecisionGateStatusSchema = Schema.Literal(...DECISION_GATE_STATUSES);
/** Lifecycle status of a {@link DecisionGate}. */
export type DecisionGateStatus = typeof DecisionGateStatusSchema.Type;

/** Effect Schema for binary approval choices on a {@link DecisionGate}. */
export const DecisionGateApprovalChoiceSchema = Schema.Literal("approved", "denied");
/** Binary approval choice (`"approved" | "denied"`). */
export type DecisionGateApprovalChoice = typeof DecisionGateApprovalChoiceSchema.Type;

/** Effect Schema for a durable {@link DecisionGate} linked to a {@link WorkItem} and Arc 2 primitives. */
export const DecisionGateSchema = Schema.Struct({
  gateId: Schema.NonEmptyTrimmedString,
  workItemId: Schema.NonEmptyTrimmedString,
  kind: DecisionGateKindSchema,
  prompt: Schema.NonEmptyTrimmedString,
  options: Schema.optional(Schema.Array(Schema.String)),
  status: DecisionGateStatusSchema,
  runId: Schema.optional(Schema.NonEmptyTrimmedString),
  approvalGateId: Schema.optional(Schema.NonEmptyTrimmedString),
  interactionId: Schema.optional(Schema.NonEmptyTrimmedString),
  decision: Schema.optional(DecisionGateApprovalChoiceSchema),
  answer: Schema.optional(Schema.Unknown),
  decidedBy: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  createdAt: Schema.Finite,
  decidedAt: Schema.optional(Schema.Finite),
});
/** Durable human-in-the-loop gate linked to a {@link WorkItem}. */
export type DecisionGate = typeof DecisionGateSchema.Type;

// ─── StimulusEvaluated Schemas ───

/** All 7 deterministic outcomes for a {@link StimulusEvaluated} fact. */
export const STIMULUS_OUTCOMES = [
  "fired",
  "deduped",
  "debounced",
  "edge_suppressed",
  "precheck_skipped",
  "quiet_hours_deferred",
  "cancelled",
] as const;

/** Effect Schema for {@link StimulusOutcome}. */
export const StimulusOutcomeSchema = Schema.Literal(...STIMULUS_OUTCOMES);
/** Outcome of evaluating a trigger/stimulus rule. */
export type StimulusOutcome = typeof StimulusOutcomeSchema.Type;

/** Effect Schema for an immutable {@link StimulusEvaluated} fact. */
export const StimulusEvaluatedSchema = Schema.Struct({
  evaluationId: Schema.NonEmptyTrimmedString,
  ruleId: Schema.NonEmptyTrimmedString,
  entityKey: Schema.NonEmptyTrimmedString,
  stateHash: Schema.NonEmptyTrimmedString,
  outcome: StimulusOutcomeSchema,
  reason: Schema.String,
  timestamp: Schema.Finite,
  workItemId: Schema.optional(Schema.NonEmptyTrimmedString),
  runId: Schema.optional(Schema.NonEmptyTrimmedString),
  metadata: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
});
/** Immutable fact recorded for every trigger/stimulus evaluation. */
export type StimulusEvaluated = typeof StimulusEvaluatedSchema.Type;

// ─── Typed Errors ───

/** Entity identifier reported by {@link RunLedgerValidationError}. */
export type RunLedgerFactEntity = "work_item" | "decision_gate" | "stimulus_evaluated";

/** Typed error raised when a RunLedger fact fails schema or input validation. */
export class RunLedgerValidationError extends Data.TaggedError("RunLedgerValidationError")<{
  readonly entity: RunLedgerFactEntity;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Typed error raised when a referenced {@link WorkItem} does not exist. */
export class WorkItemNotFoundError extends Data.TaggedError("WorkItemNotFoundError")<{
  readonly workItemId: string;
  readonly message: string;
}> {}

/** Typed error raised when creating a {@link WorkItem} with an existing id. */
export class WorkItemAlreadyExistsError extends Data.TaggedError("WorkItemAlreadyExistsError")<{
  readonly workItemId: string;
  readonly message: string;
}> {}

/** Typed error raised on a {@link WorkItem} optimistic concurrency (`expectedVersion`) conflict. */
export class WorkItemVersionConflictError extends Data.TaggedError("WorkItemVersionConflictError")<{
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;
  readonly message: string;
}> {}

/** Typed error raised when a {@link WorkItem} transition is disallowed by the state machine. */
export class WorkItemInvalidTransitionError extends Data.TaggedError(
  "WorkItemInvalidTransitionError",
)<{
  readonly workItemId: string;
  readonly fromStatus: WorkItemStatus;
  readonly toStatus: WorkItemStatus;
  readonly message: string;
}> {}

/** Typed error raised when a referenced {@link DecisionGate} does not exist. */
export class DecisionGateNotFoundError extends Data.TaggedError("DecisionGateNotFoundError")<{
  readonly gateId: string;
  readonly message: string;
}> {}

/** Structured conflict reason reported by {@link DecisionGateConflictError}. */
export type DecisionGateConflictReason =
  | "active-gate-exists"
  | "duplicate-gate-id"
  | "already-answered-differently"
  | "already-answered"
  | "gate-cancelled";

/** Typed error raised when opening, answering, or cancelling a {@link DecisionGate} conflicts. */
export class DecisionGateConflictError extends Data.TaggedError("DecisionGateConflictError")<{
  readonly reason: DecisionGateConflictReason;
  readonly gateId: string;
  readonly workItemId?: string;
  readonly existingGateId?: string;
  readonly message: string;
}> {}

// ─── Store Input / Output / Filter Types ───

/** Input accepted by {@link RunLedgerFactsStore.createWorkItem}. */
export interface CreateWorkItemInput {
  readonly workItemId: string;
  readonly agentId: string;
  readonly title: string;
  readonly description?: string;
  readonly status?: WorkItemStatus;
  readonly runId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly actor?: string;
  readonly reason?: string;
  readonly timestamp?: number;
}

/** Optional filters accepted by {@link RunLedgerFactsStore.listWorkItems}. */
export interface ListWorkItemsFilter {
  readonly agentId?: string;
  readonly status?: WorkItemStatus;
  readonly runId?: string;
}

/** Input accepted by {@link RunLedgerFactsStore.transitionWorkItem}. */
export interface TransitionWorkItemInput {
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly toStatus: WorkItemStatus;
  readonly reason?: string;
  readonly runId?: string;
  readonly actor?: string;
  readonly title?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly timestamp?: number;
}

/** Input accepted by {@link RunLedgerFactsStore.openDecisionGate}. */
export interface OpenDecisionGateInput {
  readonly gateId: string;
  readonly workItemId: string;
  readonly kind: DecisionGateKind;
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly runId?: string;
  readonly approvalGateId?: string;
  readonly interactionId?: string;
  readonly timestamp?: number;
}

/** Optional filters accepted by {@link RunLedgerFactsStore.listDecisionGates}. */
export interface ListDecisionGatesFilter {
  readonly workItemId?: string;
  readonly status?: DecisionGateStatus;
  readonly runId?: string;
}

/** Input accepted by {@link RunLedgerFactsStore.answerDecisionGate}. */
export interface AnswerDecisionGateInput {
  readonly gateId: string;
  readonly decision?: DecisionGateApprovalChoice;
  readonly answer?: unknown;
  readonly decidedBy?: string;
  readonly reason?: string;
  readonly timestamp?: number;
}

/** Result returned by {@link RunLedgerFactsStore.answerDecisionGate}. */
export interface AnswerDecisionGateResult {
  readonly gate: DecisionGate;
  readonly idempotent: boolean;
}

/** Input accepted by {@link RunLedgerFactsStore.recordStimulusEvaluated}. */
export interface RecordStimulusEvaluatedInput {
  readonly evaluationId?: string;
  readonly ruleId: string;
  readonly entityKey: string;
  readonly stateHash: string;
  readonly outcome: StimulusOutcome;
  readonly reason: string;
  readonly timestamp?: number;
  readonly workItemId?: string;
  readonly runId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Optional filters accepted by {@link RunLedgerFactsStore.listStimulusEvaluations}. */
export interface ListStimulusEvaluationsFilter {
  readonly ruleId?: string;
  readonly entityKey?: string;
  readonly outcome?: StimulusOutcome | readonly StimulusOutcome[];
  readonly workItemId?: string;
  readonly runId?: string;
  readonly since?: number;
  readonly until?: number;
  readonly limit?: number;
}

/** Durable RunLedger facts operations mixed into {@link RunStore} over `runs.db`. */
export interface RunLedgerFactsStore {
  /** Create a new {@link WorkItem} at version 1 and append its initial transition row. */
  readonly createWorkItem: (
    input: CreateWorkItemInput,
  ) => Effect.Effect<WorkItem, RunLedgerValidationError | WorkItemAlreadyExistsError>;
  /** Fetch a {@link WorkItem} by id, or `undefined` if unknown. */
  readonly getWorkItem: (workItemId: string) => Effect.Effect<WorkItem | undefined, never>;
  /** List {@link WorkItem} rows ordered by `updated_at DESC, work_item_id ASC`. */
  readonly listWorkItems: (filter?: ListWorkItemsFilter) => Effect.Effect<readonly WorkItem[], never>;
  /** Transition a {@link WorkItem} with optimistic concurrency and state-machine validation. */
  readonly transitionWorkItem: (
    input: TransitionWorkItemInput,
  ) => Effect.Effect<
    WorkItem,
    | RunLedgerValidationError
    | WorkItemNotFoundError
    | WorkItemVersionConflictError
    | WorkItemInvalidTransitionError
  >;
  /** Replay all {@link WorkItemTransition} rows for a work item ordered by `version ASC`. */
  readonly listWorkItemTransitions: (
    workItemId: string,
  ) => Effect.Effect<readonly WorkItemTransition[], never>;
  /** Open a new pending {@link DecisionGate} with single-active-question semantics. */
  readonly openDecisionGate: (
    input: OpenDecisionGateInput,
  ) => Effect.Effect<
    DecisionGate,
    RunLedgerValidationError | WorkItemNotFoundError | DecisionGateConflictError
  >;
  /** Fetch a {@link DecisionGate} by id, or `undefined` if unknown. */
  readonly getDecisionGate: (gateId: string) => Effect.Effect<DecisionGate | undefined, never>;
  /** Fetch the single active (`pending`) {@link DecisionGate} for a work item, if any. */
  readonly getActiveDecisionGate: (workItemId: string) => Effect.Effect<DecisionGate | undefined, never>;
  /** List {@link DecisionGate} rows ordered by `created_at ASC, gate_id ASC`. */
  readonly listDecisionGates: (
    filter?: ListDecisionGatesFilter,
  ) => Effect.Effect<readonly DecisionGate[], never>;
  /** Answer a pending {@link DecisionGate} idempotently and sync linked Arc 2 rows. */
  readonly answerDecisionGate: (
    input: AnswerDecisionGateInput,
  ) => Effect.Effect<
    AnswerDecisionGateResult,
    RunLedgerValidationError | DecisionGateNotFoundError | DecisionGateConflictError
  >;
  /** Cancel a pending {@link DecisionGate} (idempotent if already cancelled). */
  readonly cancelDecisionGate: (
    gateId: string,
    reason?: string,
    timestamp?: number,
  ) => Effect.Effect<DecisionGate, DecisionGateNotFoundError | DecisionGateConflictError>;
  /** Persist an immutable {@link StimulusEvaluated} fact. */
  readonly recordStimulusEvaluated: (
    input: RecordStimulusEvaluatedInput,
  ) => Effect.Effect<StimulusEvaluated, RunLedgerValidationError>;
  /** Query {@link StimulusEvaluated} facts ordered deterministically by `timestamp ASC, rowid ASC`. */
  readonly listStimulusEvaluations: (
    filter?: ListStimulusEvaluationsFilter,
  ) => Effect.Effect<readonly StimulusEvaluated[], never>;
}

// ─── Internal Row Shapes & Helpers ───

interface WorkItemRow {
  work_item_id: string; agent_id: string; title: string; description: string | null;
  status: string; version: number; run_id: string | null; metadata_json: string | null;
  created_at: number; updated_at: number;
}
interface WorkItemTransitionRow {
  work_item_id: string; from_status: string | null; to_status: string; version: number;
  reason: string | null; run_id: string | null; actor: string | null; timestamp: number;
}
interface DecisionGateRow {
  gate_id: string; work_item_id: string; kind: string; prompt: string; options_json: string | null;
  status: string; run_id: string | null; approval_gate_id: string | null;
  interaction_id: string | null; decision: string | null; answer_json: string | null;
  decided_by: string | null; reason: string | null; created_at: number; decided_at: number | null;
}
interface StimulusEvaluationRow {
  evaluation_id: string; rule_id: string; entity_key: string; state_hash: string; outcome: string;
  reason: string; timestamp: number; work_item_id: string | null; run_id: string | null;
  metadata_json: string | null;
}

export const PositiveIntSchema = Schema.Int.pipe(Schema.greaterThanOrEqualTo(1));

export function decodeFact<A, I>(
  schema: Schema.Schema<A, I, never>,
  value: unknown,
  entity: RunLedgerFactEntity,
): Effect.Effect<A, RunLedgerValidationError> {
  return Schema.decodeUnknown(schema, { errors: "all" })(value).pipe(
    Effect.mapError(
      (parseErr) =>
        new RunLedgerValidationError({
          entity,
          message: `Invalid ${entity}: ${ParseResult.TreeFormatter.formatErrorSync(parseErr)}`,
          cause: parseErr,
        }),
    ),
  );
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) sorted[key] = canonicalizeValue(entry);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(canonicalizeValue(value));
}

function parseJsonRecord(json: string | null): Record<string, unknown> | undefined {
  return json === null ? undefined : (JSON.parse(json) as Record<string, unknown>);
}

function buildWhere(pairs: ReadonlyArray<readonly [string, string | number | undefined]>): {
  where: string;
  params: Array<string | number>;
} {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  for (const [sql, val] of pairs) {
    if (val !== undefined) {
      clauses.push(sql);
      params.push(val);
    }
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

function workItemFromRow(row: WorkItemRow): WorkItem {
  const metadata = parseJsonRecord(row.metadata_json);
  return {
    workItemId: row.work_item_id, agentId: row.agent_id, title: row.title,
    ...(row.description !== null ? { description: row.description } : {}),
    status: row.status as WorkItemStatus, version: row.version,
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function transitionFromRow(row: WorkItemTransitionRow): WorkItemTransition {
  return {
    workItemId: row.work_item_id,
    fromStatus: row.from_status === null ? null : (row.from_status as WorkItemStatus),
    toStatus: row.to_status as WorkItemStatus, version: row.version,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(row.actor !== null ? { actor: row.actor } : {}),
    timestamp: row.timestamp,
  };
}

function decisionGateFromRow(row: DecisionGateRow): DecisionGate {
  const options = row.options_json !== null ? (JSON.parse(row.options_json) as readonly string[]) : undefined;
  const answer = row.answer_json !== null ? (JSON.parse(row.answer_json) as unknown) : undefined;
  return {
    gateId: row.gate_id, workItemId: row.work_item_id,
    kind: row.kind as DecisionGateKind, prompt: row.prompt,
    ...(options !== undefined ? { options } : {}),
    status: row.status as DecisionGateStatus,
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(row.approval_gate_id !== null ? { approvalGateId: row.approval_gate_id } : {}),
    ...(row.interaction_id !== null ? { interactionId: row.interaction_id } : {}),
    ...(row.decision !== null ? { decision: row.decision as DecisionGateApprovalChoice } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(row.decided_by !== null ? { decidedBy: row.decided_by } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
  };
}

function stimulusFromRow(row: StimulusEvaluationRow): StimulusEvaluated {
  const metadata = parseJsonRecord(row.metadata_json);
  return {
    evaluationId: row.evaluation_id, ruleId: row.rule_id, entityKey: row.entity_key,
    stateHash: row.state_hash, outcome: row.outcome as StimulusOutcome,
    reason: row.reason, timestamp: row.timestamp,
    ...(row.work_item_id !== null ? { workItemId: row.work_item_id } : {}),
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

// ─── SQLite DDL ───

/** Create the RunLedger fact tables idempotently inside `runs.db`. */
export function initRunLedgerFactsSchema(db: DatabaseLike): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_items (
      work_item_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, title TEXT NOT NULL,
      description TEXT, status TEXT NOT NULL, version INTEGER NOT NULL,
      run_id TEXT, metadata_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_work_items_agent_status ON work_items (agent_id, status);
    CREATE INDEX IF NOT EXISTS idx_work_items_run ON work_items (run_id);

    CREATE TABLE IF NOT EXISTS work_item_transitions (
      work_item_id TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL,
      version INTEGER NOT NULL, reason TEXT, run_id TEXT, actor TEXT,
      timestamp INTEGER NOT NULL, PRIMARY KEY (work_item_id, version)
    );

    CREATE TABLE IF NOT EXISTS decision_gates (
      gate_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, kind TEXT NOT NULL,
      prompt TEXT NOT NULL, options_json TEXT, status TEXT NOT NULL, run_id TEXT,
      approval_gate_id TEXT, interaction_id TEXT, decision TEXT, answer_json TEXT,
      decided_by TEXT, reason TEXT, created_at INTEGER NOT NULL, decided_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_decision_gates_work_item_status ON decision_gates (work_item_id, status);
    CREATE INDEX IF NOT EXISTS idx_decision_gates_run ON decision_gates (run_id);

    CREATE TABLE IF NOT EXISTS stimulus_evaluations (
      evaluation_id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, entity_key TEXT NOT NULL,
      state_hash TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL,
      timestamp INTEGER NOT NULL, work_item_id TEXT, run_id TEXT, metadata_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_stimulus_evaluations_rule_ts ON stimulus_evaluations (rule_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_stimulus_evaluations_entity_ts ON stimulus_evaluations (entity_key, timestamp);
    CREATE INDEX IF NOT EXISTS idx_stimulus_evaluations_outcome_ts ON stimulus_evaluations (outcome, timestamp);
    CREATE INDEX IF NOT EXISTS idx_stimulus_evaluations_work_item_ts ON stimulus_evaluations (work_item_id, timestamp);
  `);
}

// ─── Store Factory ───

const WORK_ITEM_COLS =
  "work_item_id, agent_id, title, description, status, version, run_id, metadata_json, created_at, updated_at";
const TRANSITION_COLS =
  "work_item_id, from_status, to_status, version, reason, run_id, actor, timestamp";
const DECISION_GATE_COLS =
  "gate_id, work_item_id, kind, prompt, options_json, status, run_id, approval_gate_id, interaction_id, decision, answer_json, decided_by, reason, created_at, decided_at";
const STIMULUS_COLS =
  "evaluation_id, rule_id, entity_key, state_hash, outcome, reason, timestamp, work_item_id, run_id, metadata_json";

/** Construct the {@link RunLedgerFactsStore} operations bound to an open `runs.db` handle. */
export function makeRunLedgerFactsStore(db: DatabaseLike): RunLedgerFactsStore {
  const now = (): number => Date.now();

  const readWorkItemRow = (workItemId: string): WorkItemRow | undefined =>
    (db.query(`SELECT ${WORK_ITEM_COLS} FROM work_items WHERE work_item_id = ?`).get(workItemId) as
      | WorkItemRow
      | null
      | undefined) ?? undefined;

  const readDecisionGateRow = (gateId: string): DecisionGateRow | undefined =>
    (db.query(`SELECT ${DECISION_GATE_COLS} FROM decision_gates WHERE gate_id = ?`).get(gateId) as
      | DecisionGateRow
      | null
      | undefined) ?? undefined;

  const readActiveGateRow = (workItemId: string): DecisionGateRow | undefined =>
    (db
      .query(
        `SELECT ${DECISION_GATE_COLS} FROM decision_gates WHERE work_item_id = ? AND status = 'pending' ORDER BY created_at ASC, gate_id ASC LIMIT 1`,
      )
      .get(workItemId) as DecisionGateRow | null | undefined) ?? undefined;

  const appendTransition = (t: WorkItemTransition): void => {
    db.query(`INSERT INTO work_item_transitions (${TRANSITION_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      t.workItemId, t.fromStatus, t.toStatus, t.version,
      t.reason ?? null, t.runId ?? null, t.actor ?? null, t.timestamp,
    );
  };

  return {
    createWorkItem: (input) =>
      Effect.gen(function* () {
        const ts = input.timestamp ?? now();
        const item = yield* decodeFact(
          WorkItemSchema,
          {
            workItemId: input.workItemId, agentId: input.agentId, title: input.title,
            ...(input.description !== undefined ? { description: input.description } : {}),
            status: input.status ?? "planned", version: 1,
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
            createdAt: ts, updatedAt: ts,
          },
          "work_item",
        );
        const initialTransition = yield* decodeFact(
          WorkItemTransitionSchema,
          {
            workItemId: item.workItemId, fromStatus: null, toStatus: item.status, version: 1,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            ...(item.runId !== undefined ? { runId: item.runId } : {}),
            ...(input.actor !== undefined ? { actor: input.actor } : {}),
            timestamp: ts,
          },
          "work_item",
        );
        if (readWorkItemRow(item.workItemId) !== undefined) {
          return yield* Effect.fail(new WorkItemAlreadyExistsError({
            workItemId: item.workItemId, message: `WorkItem "${item.workItemId}" already exists.`,
          }));
        }
        db.query(`INSERT INTO work_items (${WORK_ITEM_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          item.workItemId, item.agentId, item.title, item.description ?? null, item.status,
          item.version, item.runId ?? null,
          item.metadata !== undefined ? JSON.stringify(item.metadata) : null,
          item.createdAt, item.updatedAt,
        );
        appendTransition(initialTransition);
        yield* emitWorkItemCreated(item, ts, input.reason, input.actor);
        return item;
      }),

    getWorkItem: (workItemId) =>
      Effect.sync(() => {
        const row = readWorkItemRow(workItemId);
        return row !== undefined ? workItemFromRow(row) : undefined;
      }),

    listWorkItems: (filter) =>
      Effect.sync(() => {
        const { where, params } = buildWhere([
          ["agent_id = ?", filter?.agentId],
          ["status = ?", filter?.status],
          ["run_id = ?", filter?.runId],
        ]);
        const rows = db
          .query(`SELECT ${WORK_ITEM_COLS} FROM work_items ${where} ORDER BY updated_at DESC, work_item_id ASC`)
          .all(...params) as WorkItemRow[];
        return rows.map(workItemFromRow);
      }),

    transitionWorkItem: (input) =>
      Effect.gen(function* () {
        const expectedVersion = yield* decodeFact(PositiveIntSchema, input.expectedVersion, "work_item");
        const toStatus = yield* decodeFact(WorkItemStatusSchema, input.toStatus, "work_item");
        const ts = yield* decodeFact(Schema.Finite, input.timestamp ?? now(), "work_item");

        const currentRow = readWorkItemRow(input.workItemId);
        if (currentRow === undefined) {
          return yield* Effect.fail(new WorkItemNotFoundError({
            workItemId: input.workItemId, message: `WorkItem "${input.workItemId}" not found.`,
          }));
        }
        const current = workItemFromRow(currentRow);
        if (current.version !== expectedVersion) {
          return yield* Effect.fail(new WorkItemVersionConflictError({
            workItemId: current.workItemId, expectedVersion, actualVersion: current.version,
            message: `WorkItem "${current.workItemId}" version conflict: expected ${expectedVersion}, actual ${current.version}.`,
          }));
        }
        if (!isValidWorkItemTransition(current.status, toStatus)) {
          return yield* Effect.fail(new WorkItemInvalidTransitionError({
            workItemId: current.workItemId, fromStatus: current.status, toStatus,
            message: `Invalid WorkItem transition for "${current.workItemId}": "${current.status}" -> "${toStatus}".`,
          }));
        }

        const nextVersion = expectedVersion + 1;
        const nextDescription = input.description ?? current.description;
        const nextRunId = input.runId ?? current.runId;
        const nextMetadata = input.metadata ?? current.metadata;
        const nextItem = yield* decodeFact(
          WorkItemSchema,
          {
            workItemId: current.workItemId, agentId: current.agentId,
            title: input.title ?? current.title,
            ...(nextDescription !== undefined ? { description: nextDescription } : {}),
            status: toStatus, version: nextVersion,
            ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
            ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
            createdAt: current.createdAt, updatedAt: ts,
          },
          "work_item",
        );
        const transition = yield* decodeFact(
          WorkItemTransitionSchema,
          {
            workItemId: nextItem.workItemId, fromStatus: current.status,
            toStatus: nextItem.status, version: nextVersion,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
            ...(input.actor !== undefined ? { actor: input.actor } : {}),
            timestamp: ts,
          },
          "work_item",
        );

        const res = db
          .query(
            `UPDATE work_items SET title = ?, description = ?, status = ?, version = version + 1, run_id = ?, metadata_json = ?, updated_at = ? WHERE work_item_id = ? AND version = ?`,
          )
          .run(
            nextItem.title, nextItem.description ?? null, nextItem.status, nextItem.runId ?? null,
            nextItem.metadata !== undefined ? JSON.stringify(nextItem.metadata) : null,
            nextItem.updatedAt, nextItem.workItemId, expectedVersion,
          );
        if (res.changes !== 1) {
          const latest = readWorkItemRow(nextItem.workItemId);
          return yield* Effect.fail(new WorkItemVersionConflictError({
            workItemId: nextItem.workItemId, expectedVersion,
            actualVersion: latest?.version ?? current.version,
            message: `WorkItem "${nextItem.workItemId}" version conflict during update: expected ${expectedVersion}, actual ${latest?.version ?? current.version}.`,
          }));
        }
        appendTransition(transition);
        yield* emitWorkItemTransitioned(nextItem, current.status, ts, input.reason, input.actor);
        return nextItem;
      }),

    listWorkItemTransitions: (workItemId) =>
      Effect.sync(() => {
        const rows = db
          .query(`SELECT ${TRANSITION_COLS} FROM work_item_transitions WHERE work_item_id = ? ORDER BY version ASC`)
          .all(workItemId) as WorkItemTransitionRow[];
        return rows.map(transitionFromRow);
      }),

    openDecisionGate: (input) =>
      Effect.gen(function* () {
        const ts = input.timestamp ?? now();
        const gate = yield* decodeFact(
          DecisionGateSchema,
          {
            gateId: input.gateId, workItemId: input.workItemId, kind: input.kind, prompt: input.prompt,
            ...(input.options !== undefined ? { options: input.options } : {}),
            status: "pending",
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.approvalGateId !== undefined ? { approvalGateId: input.approvalGateId } : {}),
            ...(input.interactionId !== undefined ? { interactionId: input.interactionId } : {}),
            createdAt: ts,
          },
          "decision_gate",
        );
        const workItemRow = readWorkItemRow(gate.workItemId);
        if (workItemRow === undefined) {
          return yield* Effect.fail(new WorkItemNotFoundError({
            workItemId: gate.workItemId, message: `WorkItem "${gate.workItemId}" not found.`,
          }));
        }
        const existingById = readDecisionGateRow(gate.gateId);
        if (existingById !== undefined) {
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "duplicate-gate-id", gateId: gate.gateId, workItemId: gate.workItemId,
            existingGateId: existingById.gate_id, message: `DecisionGate "${gate.gateId}" already exists.`,
          }));
        }
        const active = readActiveGateRow(gate.workItemId);
        if (active !== undefined) {
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "active-gate-exists", gateId: gate.gateId, workItemId: gate.workItemId,
            existingGateId: active.gate_id,
            message: `WorkItem "${gate.workItemId}" already has an active pending DecisionGate "${active.gate_id}".`,
          }));
        }
        db.query(
          `INSERT INTO decision_gates (${DECISION_GATE_COLS}) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL)`,
        ).run(
          gate.gateId, gate.workItemId, gate.kind, gate.prompt,
          gate.options !== undefined ? JSON.stringify(gate.options) : null,
          gate.runId ?? null, gate.approvalGateId ?? null, gate.interactionId ?? null, gate.createdAt,
        );
        yield* emitDecisionGateOpened(gate, workItemRow.agent_id, ts);
        return gate;
      }),

    getDecisionGate: (gateId) =>
      Effect.sync(() => {
        const row = readDecisionGateRow(gateId);
        return row !== undefined ? decisionGateFromRow(row) : undefined;
      }),

    getActiveDecisionGate: (workItemId) =>
      Effect.sync(() => {
        const row = readActiveGateRow(workItemId);
        return row !== undefined ? decisionGateFromRow(row) : undefined;
      }),

    listDecisionGates: (filter) =>
      Effect.sync(() => {
        const { where, params } = buildWhere([
          ["work_item_id = ?", filter?.workItemId],
          ["status = ?", filter?.status],
          ["run_id = ?", filter?.runId],
        ]);
        const rows = db
          .query(`SELECT ${DECISION_GATE_COLS} FROM decision_gates ${where} ORDER BY created_at ASC, gate_id ASC`)
          .all(...params) as DecisionGateRow[];
        return rows.map(decisionGateFromRow);
      }),

    answerDecisionGate: (input) =>
      Effect.gen(function* () {
        if (input.decision !== undefined) {
          yield* decodeFact(DecisionGateApprovalChoiceSchema, input.decision, "decision_gate");
        }
        const ts = yield* decodeFact(Schema.Finite, input.timestamp ?? now(), "decision_gate");
        const row = readDecisionGateRow(input.gateId);
        if (row === undefined) {
          return yield* Effect.fail(new DecisionGateNotFoundError({
            gateId: input.gateId, message: `DecisionGate "${input.gateId}" not found.`,
          }));
        }
        const existing = decisionGateFromRow(row);
        if (existing.status === "cancelled") {
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "gate-cancelled", gateId: existing.gateId, workItemId: existing.workItemId,
            message: `DecisionGate "${existing.gateId}" was cancelled and cannot be answered.`,
          }));
        }
        if (existing.status === "answered") {
          const same =
            existing.decision === input.decision &&
            canonicalJson(existing.answer) === canonicalJson(input.answer);
          if (same) return { gate: existing, idempotent: true };
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "already-answered-differently", gateId: existing.gateId, workItemId: existing.workItemId,
            message: `DecisionGate "${existing.gateId}" was already answered with a different decision or answer.`,
          }));
        }

        const updated = yield* decodeFact(
          DecisionGateSchema,
          {
            ...existing, status: "answered",
            ...(input.decision !== undefined ? { decision: input.decision } : {}),
            ...(input.answer !== undefined ? { answer: input.answer } : {}),
            ...(input.decidedBy !== undefined ? { decidedBy: input.decidedBy } : {}),
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            decidedAt: ts,
          },
          "decision_gate",
        );

        const res = db
          .query(
            `UPDATE decision_gates SET status = 'answered', decision = ?, answer_json = ?, decided_by = ?, reason = ?, decided_at = ? WHERE gate_id = ? AND status = 'pending'`,
          )
          .run(
            updated.decision ?? null,
            updated.answer !== undefined ? JSON.stringify(updated.answer) : null,
            updated.decidedBy ?? null, updated.reason ?? null, ts, updated.gateId,
          );
        if (res.changes !== 1) {
          const latestRow = readDecisionGateRow(updated.gateId);
          const latest = latestRow !== undefined ? decisionGateFromRow(latestRow) : existing;
          if (
            latest.status === "answered" &&
            latest.decision === input.decision &&
            canonicalJson(latest.answer) === canonicalJson(input.answer)
          ) {
            return { gate: latest, idempotent: true };
          }
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: latest.status === "cancelled" ? "gate-cancelled" : "already-answered-differently",
            gateId: updated.gateId, workItemId: updated.workItemId,
            message: `DecisionGate "${updated.gateId}" changed concurrently before answer could be committed.`,
          }));
        }

        // Sync linked Arc 2 approval primitive when present.
        if (updated.runId !== undefined && updated.approvalGateId !== undefined && updated.decision !== undefined) {
          db.query(
            `UPDATE run_approvals SET status = ?, reason = ?, decided_at = ? WHERE run_id = ? AND gate_id = ? AND status = 'pending'`,
          ).run(updated.decision, updated.reason ?? null, ts, updated.runId, updated.approvalGateId);
        }
        // Sync linked Arc 2 interaction primitive when present.
        if (updated.runId !== undefined && updated.interactionId !== undefined) {
          const valueJson = JSON.stringify(
            updated.answer !== undefined
              ? updated.answer
              : updated.decision !== undefined ? { decision: updated.decision } : null,
          );
          db.query(
            `UPDATE run_interactions SET status = 'answered', value_json = ?, decided_at = ? WHERE run_id = ? AND interaction_id = ? AND status = 'pending'`,
          ).run(valueJson, ts, updated.runId, updated.interactionId);
        }
        yield* emitDecisionGateAnswered(updated, readWorkItemRow(updated.workItemId)?.agent_id, ts);
        return { gate: updated, idempotent: false };
      }),

    cancelDecisionGate: (gateId, reason, timestamp) =>
      Effect.gen(function* () {
        const row = readDecisionGateRow(gateId);
        if (row === undefined) {
          return yield* Effect.fail(new DecisionGateNotFoundError({
            gateId, message: `DecisionGate "${gateId}" not found.`,
          }));
        }
        const existing = decisionGateFromRow(row);
        if (existing.status === "cancelled") return existing;
        if (existing.status === "answered") {
          return yield* Effect.fail(new DecisionGateConflictError({
            reason: "already-answered", gateId: existing.gateId, workItemId: existing.workItemId,
            message: `DecisionGate "${existing.gateId}" is already answered and cannot be cancelled.`,
          }));
        }
        const ts = timestamp ?? now();
        db.query(
          `UPDATE decision_gates SET status = 'cancelled', reason = ?, decided_at = ? WHERE gate_id = ? AND status = 'pending'`,
        ).run(reason ?? null, ts, existing.gateId);
        yield* emitDecisionGateCancelled(existing, readWorkItemRow(existing.workItemId)?.agent_id, ts, reason);
        return {
          ...existing, status: "cancelled",
          ...(reason !== undefined ? { reason } : {}), decidedAt: ts,
        };
      }),

    recordStimulusEvaluated: (input) =>
      Effect.gen(function* () {
        const ts = input.timestamp ?? now();
        const fact = yield* decodeFact(
          StimulusEvaluatedSchema,
          {
            evaluationId: input.evaluationId ?? randomUUID(),
            ruleId: input.ruleId, entityKey: input.entityKey, stateHash: input.stateHash,
            outcome: input.outcome, reason: input.reason, timestamp: ts,
            ...(input.workItemId !== undefined ? { workItemId: input.workItemId } : {}),
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
            ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
          },
          "stimulus_evaluated",
        );
        const dup =
          (db
            .query(`SELECT evaluation_id FROM stimulus_evaluations WHERE evaluation_id = ?`)
            .get(fact.evaluationId) as { evaluation_id: string } | null | undefined) ?? undefined;
        if (dup !== undefined) {
          return yield* Effect.fail(new RunLedgerValidationError({
            entity: "stimulus_evaluated",
            message: `StimulusEvaluated fact "${fact.evaluationId}" already exists (facts are immutable).`,
          }));
        }
        db.query(`INSERT INTO stimulus_evaluations (${STIMULUS_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          fact.evaluationId, fact.ruleId, fact.entityKey, fact.stateHash, fact.outcome,
          fact.reason, fact.timestamp, fact.workItemId ?? null, fact.runId ?? null,
          fact.metadata !== undefined ? JSON.stringify(fact.metadata) : null,
        );
        return fact;
      }),

    listStimulusEvaluations: (filter) =>
      Effect.sync(() => {
        if (filter?.limit !== undefined && filter.limit <= 0) return [];
        const base = buildWhere([
          ["rule_id = ?", filter?.ruleId],
          ["entity_key = ?", filter?.entityKey],
          ["work_item_id = ?", filter?.workItemId],
          ["run_id = ?", filter?.runId],
          ["timestamp >= ?", filter?.since],
          ["timestamp <= ?", filter?.until],
        ]);
        const clauses = base.where ? [base.where.slice("WHERE ".length)] : [];
        const params = [...base.params];
        if (filter?.outcome !== undefined) {
          if (typeof filter.outcome === "string") {
            clauses.push("outcome = ?");
            params.push(filter.outcome);
          } else {
            if (filter.outcome.length === 0) return [];
            clauses.push(`outcome IN (${filter.outcome.map(() => "?").join(", ")})`);
            for (const o of filter.outcome) params.push(o);
          }
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const limitClause = filter?.limit !== undefined ? `LIMIT ${Math.floor(filter.limit)}` : "";
        const rows = db
          .query(`SELECT ${STIMULUS_COLS} FROM stimulus_evaluations ${where} ORDER BY timestamp ASC, rowid ASC ${limitClause}`)
          .all(...params) as StimulusEvaluationRow[];
        return rows.map(stimulusFromRow);
      }),
  };
}
