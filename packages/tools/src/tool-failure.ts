/**
 * Typed failure kind of a tool call that reports failure in its payload.
 *
 * A handler that resolves normally but did not do its job returns
 * `{ success: false, failureKind, error, ... }`. `ToolService.execute` turns
 * that into a failed `ToolOutput` and copies the kind to
 * `ToolOutput.failureKind`, so the kernel can tell the cases apart without
 * knowing the tool:
 *
 * - `"not-executed"`: the input never reached an interpreter or backend
 *   (unsupported language, shell input sent to a code tool, refused input,
 *   a missing runtime). Repeating the same call cannot succeed.
 * - `"failed"`: the work ran and failed (syntax error reported by the
 *   interpreter, runtime error, non-zero exit, missing library).
 * - `"timed-out"`: the work ran and was killed at its timeout.
 */
import { Schema } from "effect";

/** Schema for {@link ToolFailureKind}. */
export const ToolFailureKindSchema = Schema.Literal("not-executed", "failed", "timed-out");

/** Why a tool call failed; see the module comment for each value. */
export type ToolFailureKind = typeof ToolFailureKindSchema.Type;

const KINDS: ReadonlySet<string> = new Set<ToolFailureKind>(["not-executed", "failed", "timed-out"]);

/**
 * The `failureKind` a handler payload carries, or `undefined` when the payload
 * is not an object or carries no valid kind.
 */
export function failureKindOf(result: unknown): ToolFailureKind | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
  const kind = (result as Record<string, unknown>).failureKind;
  return typeof kind === "string" && KINDS.has(kind) ? (kind as ToolFailureKind) : undefined;
}
