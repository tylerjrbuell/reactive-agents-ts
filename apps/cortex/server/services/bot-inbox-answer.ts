/**
 * Narrow DecisionGate answer write path for the Cortex Bot Inbox (UX Slice 3).
 *
 * Reuses the shipped C1 `RunStoreService.answerDecisionGate` over existing
 * `runs.db` ledgers (zero new tables, zero duplicate state) with optional
 * `expectedVersion` optimistic concurrency against the linked `WorkItem.version`.
 */
import { existsSync, statSync } from "node:fs";
import { Effect } from "effect";
import {
  RunStoreLive,
  RunStoreService,
  type DecisionGate,
  type DecisionGateApprovalChoice,
} from "@reactive-agents/runtime";
import {
  discoverRunLedgerDbPaths,
  isDecisionGateKind,
  isDecisionGateStatus,
  isWorkItemStatus,
  type BotInboxOptions,
} from "./bot-inbox.js";

/** Input accepted by {@link answerBotInboxGate}. */
export interface AnswerBotInboxGateInput {
  readonly decision?: DecisionGateApprovalChoice;
  readonly answer?: unknown;
  readonly expectedVersion?: number;
  readonly note?: string;
  readonly decidedBy?: string;
}

/** Result returned by {@link answerBotInboxGate}. */
export type AnswerBotInboxGateResult =
  | {
      readonly ok: true;
      readonly gate: DecisionGate;
      readonly idempotent: boolean;
      readonly workItemVersion?: number;
    }
  | {
      readonly ok: false;
      readonly status: 400 | 404 | 409;
      readonly error: string;
      readonly code: string;
      readonly gate?: DecisionGate;
      readonly expectedVersion?: number;
      readonly actualVersion?: number;
    };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isValidWorkItemVersion(v: unknown): v is { readonly version: number } {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    isNonEmptyString(r.workItemId) &&
    isNonEmptyString(r.agentId) &&
    isNonEmptyString(r.title) &&
    typeof r.status === "string" &&
    isWorkItemStatus(r.status) &&
    isFiniteNumber(r.version) &&
    isFiniteNumber(r.createdAt) &&
    isFiniteNumber(r.updatedAt)
  );
}

function isValidDecisionGate(v: unknown): v is DecisionGate {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    isNonEmptyString(r.gateId) &&
    isNonEmptyString(r.workItemId) &&
    typeof r.kind === "string" &&
    isDecisionGateKind(r.kind) &&
    isNonEmptyString(r.prompt) &&
    typeof r.status === "string" &&
    isDecisionGateStatus(r.status) &&
    isFiniteNumber(r.createdAt)
  );
}

function isDecisionChoice(value: unknown): value is DecisionGateApprovalChoice {
  return value === "approved" || value === "denied";
}

function hasAnswerPayload(input: AnswerBotInboxGateInput): boolean {
  if (input.decision !== undefined) return true;
  if (input.answer === undefined) return false;
  if (typeof input.answer === "string") return input.answer.trim() !== "";
  return true;
}

function isExistingFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function errorMessageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { readonly message?: unknown }).message;
    if (typeof msg === "string" && msg.trim() !== "") return msg;
  }
  return String(err);
}

interface GateLookupHit {
  readonly dbPath: string;
  readonly gate: DecisionGate;
  readonly workItemVersion?: number;
}

function lookupGateInLedger(dbPath: string, gateId: string): Effect.Effect<GateLookupHit | undefined, never> {
  if (!isExistingFile(dbPath)) return Effect.succeed(undefined);
  return Effect.gen(function* () {
    const store = yield* RunStoreService;
    const gate = yield* store.getDecisionGate(gateId);
    if (!gate || !isValidDecisionGate(gate)) return undefined;
    const workItem = yield* store.getWorkItem(gate.workItemId);
    return {
      dbPath,
      gate,
      ...(workItem && isValidWorkItemVersion(workItem) ? { workItemVersion: workItem.version } : {}),
    } satisfies GateLookupHit;
  }).pipe(
    Effect.provide(RunStoreLive(dbPath)),
    Effect.catchAllDefect(() => Effect.succeed(undefined)),
    Effect.catchAll(() => Effect.succeed(undefined)),
  );
}

/**
 * Answer a durable C1 `DecisionGate` through `RunStoreService.answerDecisionGate`.
 *
 * Performs optional optimistic concurrency checking against the linked `WorkItem.version`
 * when `expectedVersion` is supplied, while relying on `RunStore`'s native atomic CAS
 * (`WHERE gate_id = ? AND status = 'pending'`) and idempotent replay semantics.
 */
export const answerBotInboxGate = (
  gateId: string,
  input: AnswerBotInboxGateInput,
  opts: BotInboxOptions = {},
): Effect.Effect<AnswerBotInboxGateResult, never> =>
  Effect.gen(function* () {
    const id = gateId.trim();
    if (!id) {
      return {
        ok: false,
        status: 400,
        code: "invalid-gate-id",
        error: "Decision gate ID is required.",
      } satisfies AnswerBotInboxGateResult;
    }

    if (input.decision !== undefined && !isDecisionChoice(input.decision)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-decision",
        error: 'Invalid decision. Expected "approved" or "denied".',
      } satisfies AnswerBotInboxGateResult;
    }

    if (
      input.expectedVersion !== undefined &&
      (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1)
    ) {
      return {
        ok: false,
        status: 400,
        code: "invalid-expected-version",
        error: "Invalid expectedVersion. Expected a positive integer.",
      } satisfies AnswerBotInboxGateResult;
    }

    if (!hasAnswerPayload(input)) {
      return {
        ok: false,
        status: 400,
        code: "missing-answer",
        error: "Provide a decision (approved/denied) or a non-empty answer.",
      } satisfies AnswerBotInboxGateResult;
    }

    const dbPaths = discoverRunLedgerDbPaths(opts);
    let target: GateLookupHit | undefined;

    for (const dbPath of dbPaths) {
      const hit = yield* lookupGateInLedger(dbPath, id);
      if (!hit) continue;
      if (
        !target ||
        (target.gate.status === "pending" && hit.gate.status !== "pending") ||
        (hit.gate.decidedAt ?? hit.gate.createdAt) > (target.gate.decidedAt ?? target.gate.createdAt)
      ) {
        target = hit;
      }
    }

    if (!target) {
      return {
        ok: false,
        status: 404,
        code: "not-found",
        error: `Decision gate "${id}" not found.`,
      } satisfies AnswerBotInboxGateResult;
    }

    if (
      input.expectedVersion !== undefined &&
      target.workItemVersion !== undefined &&
      target.workItemVersion !== input.expectedVersion
    ) {
      return {
        ok: false,
        status: 409,
        code: "version-conflict",
        error: `Gate changed (expected version ${input.expectedVersion}, actual ${target.workItemVersion}). Refresh to load the latest state.`,
        gate: target.gate,
        expectedVersion: input.expectedVersion,
        actualVersion: target.workItemVersion,
      } satisfies AnswerBotInboxGateResult;
    }

    const note = input.note?.trim();
    const decidedBy = input.decidedBy?.trim() || "operator";

    return yield* Effect.gen(function* () {
      const store = yield* RunStoreService;
      const result = yield* store.answerDecisionGate({
        gateId: id,
        ...(input.decision !== undefined ? { decision: input.decision } : {}),
        ...(input.answer !== undefined ? { answer: input.answer } : {}),
        ...(note ? { reason: note } : {}),
        decidedBy,
      });
      const latestItem = yield* store.getWorkItem(result.gate.workItemId);
      const workItemVersion =
        latestItem && isValidWorkItemVersion(latestItem) ? latestItem.version : target.workItemVersion;
      return {
        ok: true,
        gate: result.gate,
        idempotent: result.idempotent,
        ...(workItemVersion !== undefined ? { workItemVersion } : {}),
      } satisfies AnswerBotInboxGateResult;
    }).pipe(
      Effect.provide(RunStoreLive(target.dbPath)),
      Effect.catchTag("DecisionGateNotFoundError", (err) =>
        Effect.succeed<AnswerBotInboxGateResult>({
          ok: false,
          status: 404,
          code: "not-found",
          error: err.message,
        }),
      ),
      Effect.catchTag("DecisionGateConflictError", (err) =>
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          const latestGate = yield* store.getDecisionGate(id);
          const latestItem = latestGate ? yield* store.getWorkItem(latestGate.workItemId) : undefined;
          return {
            ok: false,
            status: 409,
            code: err.reason,
            error: err.message,
            ...(latestGate && isValidDecisionGate(latestGate) ? { gate: latestGate } : { gate: target.gate }),
            ...(latestItem && isValidWorkItemVersion(latestItem) ? { actualVersion: latestItem.version } : {}),
          } satisfies AnswerBotInboxGateResult;
        }).pipe(
          Effect.provide(RunStoreLive(target.dbPath)),
          Effect.catchAll(() =>
            Effect.succeed<AnswerBotInboxGateResult>({
              ok: false,
              status: 409,
              code: err.reason,
              error: err.message,
              gate: target.gate,
            }),
          ),
        ),
      ),
      Effect.catchTag("RunLedgerValidationError", (err) =>
        Effect.succeed<AnswerBotInboxGateResult>({
          ok: false,
          status: 400,
          code: "validation-error",
          error: err.message,
        }),
      ),
      Effect.catchAllDefect((defect) =>
        Effect.succeed<AnswerBotInboxGateResult>({
          ok: false,
          status: 409,
          code: "ledger-error",
          error: errorMessageOf(defect),
          gate: target.gate,
        }),
      ),
    );
  });
