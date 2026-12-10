// packages/trace/src/replaced-call.ts
//
// The one reader-side answer to "did the tool run, or did the harness answer
// this call itself?" (a replaced call: ontology, 2026-12-10). Every trace reader
// that counts tool outcomes (cause rules, attribution facts) asks here, so a
// duplicate replay or a guard refusal is never read as a tool failure or as a
// tool that ran.

import type { ToolCallReplacedReason } from "@reactive-agents/core"
import type { ToolCallEvent } from "./events.js"

/**
 * Notice texts the harness wrote for a replaced call before `replaced` was
 * recorded on `ToolCallCompleted` (2026-12-10). Read only when the event has
 * no `replaced` field, so traces recorded before then still classify. Sources:
 * `packages/reasoning/src/kernel/capabilities/act/guard.ts` (repetition guard,
 * duplicate guard, side-effect guard) and `act/batch-read-first.ts`. A missing
 * tool ("is not available in this run") is a hard failure, not a replaced call,
 * and is deliberately absent.
 */
const LEGACY_NOTICES: readonly (readonly [RegExp, ToolCallReplacedReason])[] = [
  [/^⚠️ You have already called /, "repetition-guard"],
  [/^⚠️ BLOCKED: \S+ already executed successfully/, "duplicate-refusal"],
  [/^⚠️ \S+ already ran successfully with these exact arguments/, "duplicate-refusal"],
  [/^Not written: .+ depends on .+, which you read in this same round/, "write-before-read"],
  [/\[Already done — do NOT repeat\./, "duplicate-replay"],
]

/** The text a reader sees for a call: the `result` (string or JSON), then the `error` a failed call carries. */
const noticeTexts = (t: ToolCallEvent): readonly string[] => {
  const r = t.result === undefined ? undefined : typeof t.result === "string" ? t.result : JSON.stringify(t.result)
  return [r, t.error].filter((s): s is string => typeof s === "string" && s.length > 0)
}

/**
 * Why the harness answered this tool call itself instead of running the tool,
 * or `undefined` when the tool ran (or the event says nothing either way).
 * Reads the structured `replaced` field first; only when it is absent does it
 * fall back to matching the harness's notice text, for traces recorded before
 * the field existed.
 *
 * @param t A `tool-call-end` event (a `tool-call-start` has no outcome and yields `undefined`).
 */
export function replacedReasonOf(t: ToolCallEvent): ToolCallReplacedReason | undefined {
  if (t.kind !== "tool-call-end") return undefined
  if (t.replaced !== undefined) return t.replaced
  for (const text of noticeTexts(t)) {
    for (const [re, reason] of LEGACY_NOTICES) if (re.test(text)) return reason
  }
  return undefined
}

/**
 * True when the harness answered this tool call itself (a replaced call): the
 * tool did not run, so the outcome says nothing about the tool or its
 * arguments. See {@link replacedReasonOf}.
 *
 * @param t A `tool-call-end` event.
 */
export const isReplacedCall = (t: ToolCallEvent): boolean => replacedReasonOf(t) !== undefined
