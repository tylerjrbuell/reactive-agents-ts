import { Data } from "effect";

export class EvalError extends Data.TaggedError("EvalError")<{
  readonly message: string;
  readonly caseId?: string;
  readonly cause?: unknown;
}> {}

export class BenchmarkError extends Data.TaggedError("BenchmarkError")<{
  readonly message: string;
  readonly suiteId: string;
}> {}

export class DatasetError extends Data.TaggedError("DatasetError")<{
  readonly message: string;
  readonly path?: string;
  readonly cause?: unknown;
}> {}

/**
 * An improvement ledger file exists but could not be read, parsed as JSON or
 * validated against the ledger schema. Callers must surface this and stop: saving
 * after a failed load would overwrite the recorded history (GH #359).
 */
export class GateLedgerLoadError extends Data.TaggedError("GateLedgerLoadError")<{
  /** Names the path and the read, parse or decode reason. */
  readonly message: string;
  /** Filesystem path of the ledger that failed to load. */
  readonly path: string;
  readonly cause?: unknown;
}> {}

export type EvalErrors = EvalError | BenchmarkError | DatasetError | GateLedgerLoadError;
