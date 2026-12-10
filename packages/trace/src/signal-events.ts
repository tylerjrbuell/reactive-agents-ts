// packages/trace/src/signal-events.ts
//
// Signal-chain trace events (harness signal opened, rendered, effect) and the
// per-run signal tally. Split out of events.ts to keep it under the file-size
// ceiling; events.ts re-exports every type here, so import paths are unchanged.

import type { TraceEventBase } from "./events.js"

/**
 * A harness-injected step (recovery nudge, dispatcher message, guard redirect).
 * Distinguishes harness-authored content from model-produced content in the
 * trace. Origin captures the source site (e.g. "think-guards.ts:213") so
 * trace consumers can navigate from the event to the code that emitted it.
 */
export interface HarnessSignalInjectedEvent extends TraceEventBase {
  readonly kind: "harness-signal-injected"
  readonly signalKind: "redirect" | "nudge" | "block" | "completion-gap" | "rule-violation" | "dispatcher-status" | "loop-graceful" | "other"
  readonly origin: string                   // "<file>:<line>" or named site
  readonly contentPreview: string           // first 240 chars
  readonly contentLen: number
  readonly metadata?: Record<string, unknown>
  // ─── Signal consumption edge (2026-10-25) ───
  // Per-signal identity + targeting. `signalId` is REQUIRED on every NEW
  // event (the emit-side helper always stamps the ledger id) but MUST be
  // tolerated absent by readers: it is deliberately NOT in
  // the load schema's required fields so pre-instrumentation JSONL lines and
  // pre-upgrade bus events still load (fill-in `""` in the normalize bridge,
  // never a fabricated id). Readers must treat `""`/absent as
  // "pre-instrumentation", never as an id, and must not use it in joins
  // without a non-empty guard. `targetTool`/`targetPolicy` are additive
  // optional for the same reason.
  /**
   * Ledger id for this signal (`sig-<iter>-<n>`, per-signal; Task 2's
   * signal-ledger owns the format). Join key against `signal-rendered` and
   * `signal-effect` events. Absent / `""` on pre-instrumentation events.
   */
  readonly signalId?: string
  /** Tool the signal steered toward or away from, when the signal named one. */
  readonly targetTool?: string
  /** Why the signal targeted that tool (the classifier family), when known. */
  readonly targetPolicy?: SignalTargetPolicy
}

/**
 * Why a harness signal targets a tool — the "family" the effect classifier
 * (`classifySignalEffect`) dispatches on. Open by widening: add members when
 * a new target family appears, never re-purpose an existing one.
 */
export type SignalTargetPolicy =
  | "denied-tool-retry"
  | "alternate-tool"
  | "synthesize"
  | "required-tool"
  | "other"

/**
 * The Projector actually rendered a signal into the model's window
 * (signal consumption edge, 2026-10-25; emitted alongside the
 * `harness-signal-injected` event that opened the signal and keyed by the
 * same `signalId`). Together with `SignalEffectEvent` this closes the
 * opened → rendered → effect chain per signal, so trace consumers can
 * distinguish "signal never reached the model" (blind spot) from "signal
 * reached the model and the model ignored it" (effect), which the
 * 2026-10-24 introspective probes could only approximate by message parsing.
 */
export interface SignalRenderedEvent extends TraceEventBase {
  readonly kind: "signal-rendered"
  /** Same ledger id as the originating `harness-signal-injected` event. */
  readonly signalId: string
  /** The kernel iteration whose window the signal was composed into. */
  readonly renderedInIter: number
  /** Prompt section the signal was rendered into. */
  readonly renderedSection: SignalRenderSection
  /**
   * `callId` of the `llm-exchange` whose request carried the signal
   * (2026-12-01). Absent on older traces.
   */
  readonly llmCallId?: string
}

/**
 * Prompt section a signal was rendered into. Single value today (the system
 * prompt's `Guidance:` section); the union stays open: add members when a
 * second render target appears, never re-purpose this one.
 */
export type SignalRenderSection = "guidance"

/**
 * The model's OBSERVABLE behavior after a signal was rendered (signal
 * consumption edge, 2026-10-25). Emitted once per (signal, pass) when the
 * effect classifier (Task 4) closes the signal.
 *
 * IMPORTANT SEMANTICS (locked by the plan): `response` says whether the
 * model OBEYED the steer, NOT whether the steer's advice was GOOD. A wrong
 * steer that the model followed is still `remediated`; the steer's quality
 * is a separate I5 concern and lives elsewhere (the ledger entry content).
 */
export interface SignalEffectEvent extends TraceEventBase {
  readonly kind: "signal-effect"
  /** Same ledger id as the originating `harness-signal-injected` event. */
  readonly signalId: string
  /**
   * What the model observably did after render:
   *   - `remediated`   : the model acted per the signal's target
   *   - `ignored`      : the model acted, but on something else
   *   - `contradicted` : the model repeated the exact behavior the steer
   *                      redirected it away from
   *   - `ambiguous`    : no act this pass, or evidence inconclusive
   */
  readonly response: "remediated" | "ignored" | "contradicted" | "ambiguous"
  /** Tool the post-render act actually called, when an act happened. */
  readonly observedTool?: string
  /** Convenience echo of the subject the effect classifies against (e.g. target tool name). */
  readonly observedSubject?: string
  /** Why this label was chosen (e.g. "args textually differ from denied payload"). */
  readonly detail?: string
}

/**
 * Per-run consumption tally of the signal chain (signal consumption edge,
 * 2026-10-25; Task 6 builds it from the kernel signal ledger at run end).
 * Counts are number of SIGNALS in each state/effect class; `rendered`
 * counts signals ever stamped, `unobserved` counts signals still open at
 * terminal with no effect classified. `opened >= rendered + unobserved` and
 * `rendered >= remediated + ignored + contradicted + ambiguous`.
 */
export interface RunSignalTally {
  readonly opened: number
  readonly rendered: number
  readonly remediated: number
  readonly ignored: number
  readonly contradicted: number
  readonly ambiguous: number
  readonly unobserved: number
}
