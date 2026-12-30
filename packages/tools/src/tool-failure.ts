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
 *   (unsupported language, shell input sent to a code tool,
 *   a missing runtime). Repeating the same call cannot succeed.
 * - `"refused"`: a policy, authorization, sandbox, or path-confinement guard
 *   refused the call before performing the work.
 * - `"failed"`: the work ran and failed (syntax error reported by the
 *   interpreter, runtime error, non-zero exit, missing library).
 * - `"timed-out"`: the work ran and was killed at its timeout.
 *
 * The union has one home: core's `ToolCallFailureKind` (the type the
 * `ToolCallCompleted` event carries). This module re-exports it under the
 * tools name and pins the schema to it at compile time.
 */
import { Schema } from "effect";
import type { ToolCallFailureKind } from "@reactive-agents/core";

/** Why a tool call failed; see the module comment for each value. Same type as core's `ToolCallFailureKind`. */
export type ToolFailureKind = ToolCallFailureKind;

/** Schema for {@link ToolFailureKind}; its literals must equal core's union (checked below). */
export const ToolFailureKindSchema = Schema.Literal("not-executed", "refused", "failed", "timed-out");

/** `true` only when `A` and `B` are the same union (no missing or extra member). */
type SameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Compile-time pin: the build fails if the schema literals drift from `ToolCallFailureKind`. */
type AssertTrue<T extends true> = T;
export type ToolFailureKindSchemaMatchesCore = AssertTrue<
  SameUnion<typeof ToolFailureKindSchema.Type, ToolFailureKind>
>;

const KINDS: ReadonlySet<string> = new Set<string>(ToolFailureKindSchema.literals);

/** Attach a typed {@link ToolFailureKind} to a refusal/error object in place. */
export function withFailureKind<E extends object>(
  error: E,
  failureKind: ToolFailureKind,
): E & { readonly failureKind: ToolFailureKind } {
  return Object.assign(error, { failureKind });
}

/**
 * The `failureKind` a handler payload or error carries, or `undefined` when
 * the value is not an object or carries no valid kind. Inspects `.cause`
 * chains and recognizes `ToolAuthorizationError` as `"refused"`.
 */
export function failureKindOf(result: unknown): ToolFailureKind | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
  const record = result as Record<string, unknown>;
  const kind = record.failureKind;
  if (typeof kind === "string" && KINDS.has(kind)) return kind as ToolFailureKind;
  if (record._tag === "ToolAuthorizationError") return "refused";
  if (record.cause !== undefined && record.cause !== result) return failureKindOf(record.cause);
  return undefined;
}
