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
export const ToolFailureKindSchema = Schema.Literal("not-executed", "failed", "timed-out");

/** `true` only when `A` and `B` are the same union (no missing or extra member). */
type SameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Compile-time pin: the build fails if the schema literals drift from `ToolCallFailureKind`. */
type AssertTrue<T extends true> = T;
export type ToolFailureKindSchemaMatchesCore = AssertTrue<
  SameUnion<typeof ToolFailureKindSchema.Type, ToolFailureKind>
>;

const KINDS: ReadonlySet<string> = new Set<string>(ToolFailureKindSchema.literals);

/**
 * The `failureKind` a handler payload carries, or `undefined` when the payload
 * is not an object or carries no valid kind.
 */
export function failureKindOf(result: unknown): ToolFailureKind | undefined {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return undefined;
  const kind = (result as Record<string, unknown>).failureKind;
  return typeof kind === "string" && KINDS.has(kind) ? (kind as ToolFailureKind) : undefined;
}
