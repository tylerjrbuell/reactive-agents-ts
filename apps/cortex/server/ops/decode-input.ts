/**
 * The one decode boundary for `CortexOp` input, shared by the `cortex` chat tool, `/api/ops` and Offer Cards.
 *
 * It fills the op's sender field with the calling Bot's id before decoding, and reports every invalid
 * field at once so a model can fix the whole call in one go.
 */
import { ParseResult, Schema, type Either } from "effect";
import type { AnyCortexOp } from "./types.js";

/** One invalid field of an op input; `path` is empty when the whole input is wrong. */
const CortexOpInputIssueSchema = Schema.Struct({ path: Schema.String, message: Schema.String });
type CortexOpInputIssue = typeof CortexOpInputIssueSchema.Type;

function withCallerBot(op: AnyCortexOp, rawInput: unknown, callerBotId: string | undefined): unknown {
  const field = op.callerBotField;
  if (field === undefined || !callerBotId) return rawInput;
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) return rawInput;
  const given = (rawInput as Readonly<Record<string, unknown>>)[field];
  const omitted = given === undefined || given === null || (typeof given === "string" && given.trim() === "");
  return omitted ? { ...rawInput, [field]: callerBotId } : rawInput;
}

/**
 * Decode `rawInput` against `op.input`, collecting all errors. `callerBotId` must come from server
 * context (`CortexOpDeps.callerBotId`), never from model or request input.
 */
export function decodeCortexOpInput(
  op: AnyCortexOp,
  rawInput: unknown,
  callerBotId?: string,
): Either.Either<unknown, ParseResult.ParseError> {
  return Schema.decodeUnknownEither(op.input, { errors: "all" })(withCallerBot(op, rawInput, callerBotId));
}

/** Every invalid field of a decode failure, one entry per field (a union reports one issue per member). */
export function cortexOpInputIssues(err: ParseResult.ParseError): readonly CortexOpInputIssue[] {
  const byPath = new Map<string, string>();
  for (const issue of ParseResult.ArrayFormatter.formatErrorSync(err)) {
    const path = issue.path.map(String).join(".");
    if (!byPath.has(path)) byPath.set(path, issue.message);
  }
  return [...byPath].map(([path, message]) => ({ path, message }));
}

/** One-line `field: reason; field: reason` summary of a decode failure. */
export function describeCortexOpInputError(err: ParseResult.ParseError): string {
  const issues = cortexOpInputIssues(err);
  if (issues.length === 0) return "invalid input";
  return issues.map(({ path, message }) => (path === "" ? message : `${path}: ${message}`)).join("; ");
}
