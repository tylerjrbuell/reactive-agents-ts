/**
 * kernel/state/guidance-channel.ts — the ONE guidance channel (Plan 9 Phase 4,
 * stage 3: `wiki/Planning/Implementation-Plans/2026-11-04-architecture-convergence-program.md`).
 *
 * Harness guidance (required-tools pressure, loop nudge, ICS / oracle steers,
 * error recovery, act reminders, quality-gate hints, evidence gaps, gather
 * dedup, triage steer, environment notice, todo reminder) used to be ad-hoc
 * `PendingGuidance` field writes, rendered by three separate string builders
 * (`buildGuidanceText` + `appendEnvironmentUpdate` + `appendChecklistReminder`)
 * plus a hand-copied field list in think.ts. This module is now the single
 * home for all of it:
 *
 *  - the record   : {@link PendingGuidance} (one optional field per kind);
 *  - the currency : {@link GuidanceSignal} (a tagged union over the kinds);
 *  - producers    : {@link guidanceOf} / {@link contributeGuidance} /
 *                   {@link appendGuidanceText} / {@link textSignal};
 *  - the renderer : {@link renderGuidance} (one ordered rule table) and
 *                   {@link guidanceBlockParts} (the `Guidance:` block format,
 *                   as text parts; think.ts joins them);
 *  - accounting   : {@link guidanceTurnCost} (deterministic per-turn token
 *                   estimate, recorded on `KernelMeta.guidanceCost`; measured,
 *                   NOT enforced — enforcement is the lift-gated T4 item).
 *
 * Byte contract: the rendered text and line order are exactly what the three
 * old builders produced (equivalence-gated by the replay goldens and by
 * `tests/kernel/guidance-channel.test.ts`, which carries the frozen legacy
 * renderer as its oracle). Deterministic (golden rule 5): no LLM, no clock.
 */
import { Effect } from "effect";
import { estimateTokenCount, messageContentToString, type LLMMessage } from "@reactive-agents/llm-provider";
import type { TextPart } from "@reactive-agents/core";
import type { PendingSignalRef } from "./signal-ledger.js";
import type { ToolRecoveryDecision } from "./tool-recovery.js";

// ── The record ───────────────────────────────────────────────────────────────

/**
 * Typed harness signals collected during act/guard phases for the next think
 * turn. Rendered by {@link renderGuidance} into the `Guidance:` block (a
 * trailing request-only user message, see think.ts). Every field is optional;
 * producers set only what applies, through the producer API below.
 */
export interface PendingGuidance {
  /** Required tool names flagged by a quota-violation escalation (not normal pending state). */
  readonly requiredToolsPending?: readonly string[];
  /** True when loop detection fired and the agent is repeating without progress. */
  readonly loopDetected?: boolean;
  /**
   * Loop guidance's facts for a loop that is not on one tool (repeated or
   * consecutive thoughts, stale evidence, a meta-tool repeat): what the
   * detector saw and the warning count. Not a tool-recovery instruction; a
   * loop on a tool goes into {@link PendingGuidance.toolRecovery} instead.
   */
  readonly loopWarning?: string;
  /** Guidance produced by the ICS coordinator (synthesis/strategy signals). */
  readonly icsGuidance?: string;
  /** Guidance from the oracle / quality gate (e.g. readyToAnswer nudge). */
  readonly oracleGuidance?: string;
  /**
   * The model's last call did not run: it named a tool off its surface, or its
   * call text for a known tool could not be parsed (the resolver's reparse
   * hint). Produced only by `lastCallNotRunHint` / `unavailableToolHint`
   * (reason/unavailable-tool-hint.ts). A FACT about the previous turn, not a
   * steer: its own kind, so a writer of `errorRecovery` cannot replace it.
   */
  readonly toolUnavailable?: string;
  /**
   * The ONE recovery decision after a tool failure (tool-recovery.ts). The
   * kernel's recovery steer and the RI controller's tool-failure redirect
   * both write it, each folding its facts into the turn's prior decision
   * (`resolveToolRecovery`), so a turn renders one retry-or-switch line and
   * no `errorRecovery` writer replaces it.
   */
  readonly toolRecovery?: ToolRecoveryDecision;
  /** Recovery hint when tool failures or errors occurred on the previous round. */
  readonly errorRecovery?: string;
  /** Post-act harness reminder (e.g. "you must still call X", "required tools satisfied"). */
  readonly actReminder?: string;
  /** Adapter quality-check hint rendered before accepting a prose final answer. */
  readonly qualityGateHint?: string;
  /** Evidence grounding redirect when claims lack tool support. */
  readonly evidenceGap?: string;
  /** Advisory gather-dedup nudge (C3) — a repeated (tool, args) gather was
   *  detected; hands back the existing recallable ref instead of re-fetching. */
  readonly gatherDedup?: string;
  /** E3 triage pace-action steer — names the OUTSTANDING requirements when the
   *  run enters the triage band (burnRatio ≥ 0.80). Set only under the
   *  long-horizon profile; absent → byte-identical. */
  readonly triageSteer?: string;
  /** One-shot between-turn environment notice (reflect/environment-update.ts). */
  readonly environmentUpdate?: string;
  /** Opt-in todo reminder (V5 M3-midrun, reflect/checklist-reminder.ts). */
  readonly checklistReminder?: string;
  /** Turn-0 Pre-Act Orientation (trailing request-only; keeps systemPrompt KV-cache prefix stable). */
  readonly preActOrientation?: string;
  /** Pending signal refs riding alongside the fields above (2026-10-25). */
  readonly pendingSignals?: readonly PendingSignalRef[];
}

/** Every guidance kind: one per renderable `PendingGuidance` field. */
export type GuidanceKind = Exclude<keyof PendingGuidance, "pendingSignals">;
/** Kinds whose payload is a single text line. */
export type GuidanceTextKind = Exclude<GuidanceKind, "requiredToolsPending" | "loopDetected" | "toolRecovery">;

// ── The currency ─────────────────────────────────────────────────────────────

/** One guidance contribution. The union is closed over {@link GuidanceKind}. */
export type GuidanceSignal =
  | { readonly kind: "requiredToolsPending"; readonly tools: readonly string[] }
  | { readonly kind: "loopDetected"; readonly detected: boolean }
  | { readonly kind: "toolRecovery"; readonly decision: ToolRecoveryDecision }
  | { readonly kind: GuidanceTextKind; readonly text: string };

/** A text signal, or none when `text` is absent/empty (compose with spread). */
export function textSignal(kind: GuidanceTextKind, text: string | undefined | null | false): readonly GuidanceSignal[] {
  return text ? [{ kind, text }] : [];
}

// ── Producers ────────────────────────────────────────────────────────────────

type MutableGuidance = { -readonly [K in keyof PendingGuidance]: PendingGuidance[K] };

function foldSignals(into: MutableGuidance, signals: readonly GuidanceSignal[]): MutableGuidance {
  for (const s of signals) {
    if (s.kind === "requiredToolsPending") into.requiredToolsPending = s.tools;
    else if (s.kind === "loopDetected") into.loopDetected = s.detected;
    else if (s.kind === "toolRecovery") into.toolRecovery = s.decision;
    else into[s.kind] = s.text;
  }
  return into;
}

/**
 * A fresh guidance record from `signals`. Later signals of the same kind win.
 * `refs`, when given, become `pendingSignals`. A VALUE builder only: never
 * assign it to `state.pendingGuidance` (it would drop every other pending
 * kind). State writes merge by kind through {@link contributeGuidance} /
 * {@link appendGuidanceText}; only think.ts, the consumer, clears the record
 * (drift pin: tests/kernel/seam-guidance-channel.test.ts).
 */
export function guidanceOf(signals: readonly GuidanceSignal[], refs?: readonly PendingSignalRef[]): PendingGuidance {
  const out = foldSignals({}, signals);
  if (refs !== undefined) out.pendingSignals = refs;
  return out;
}

/**
 * THE state write: merge `signals` into the prior guidance. A writer replaces
 * only the kinds it sets; every other kind survives. `refs`, when
 * given, REPLACE `pendingSignals` — `injectSignal` already returns prior refs
 * plus the new one; when absent, the prior refs survive.
 */
export function contributeGuidance(
  prior: PendingGuidance | undefined,
  signals: readonly GuidanceSignal[],
  refs?: readonly PendingSignalRef[],
): PendingGuidance {
  const out = foldSignals({ ...(prior ?? {}) }, signals);
  if (refs !== undefined) out.pendingSignals = refs;
  return out;
}

/** Append a line to a text kind (newline-joined), keeping every other field. */
export function appendGuidanceText(prior: PendingGuidance | undefined, kind: GuidanceTextKind, text: string): PendingGuidance {
  const existing = prior?.[kind];
  return contributeGuidance(prior, [{ kind, text: existing ? `${existing}\n${text}` : text }]);
}

// ── The renderer ─────────────────────────────────────────────────────────────

/** Default loop-detected line (overridable through the `nudge.loop-detected` transform). */
export const LOOP_DETECTED_DEFAULT =
  "Loop detected: you are repeating the same tool calls. Try a different approach or synthesize what you have.";

/** Render-time inputs that are not guidance state (harness transform output). */
export interface GuidanceRenderOptions {
  /** Replaces {@link LOOP_DETECTED_DEFAULT} (the `nudge.loop-detected` transform result). */
  readonly loopDetectedMessage?: string;
}

type RenderRule = (g: PendingGuidance, o: GuidanceRenderOptions) => string | undefined;
const textRule = (kind: GuidanceTextKind): RenderRule => (g) => g[kind] || undefined;

/**
 * One render rule per kind. The mapped type makes this exhaustive: a new
 * `PendingGuidance` field without a rule fails typecheck.
 */
const RENDER_RULES: { readonly [K in GuidanceKind]: RenderRule } = {
  requiredToolsPending: (g) =>
    g.requiredToolsPending && g.requiredToolsPending.length > 0
      ? `REQUIRED tools not yet called: ${g.requiredToolsPending.join(", ")}. Call these before giving a final answer.`
      : undefined,
  loopDetected: (g, o) => (g.loopDetected ? (o.loopDetectedMessage ?? LOOP_DETECTED_DEFAULT) : undefined),
  loopWarning: textRule("loopWarning"),
  icsGuidance: textRule("icsGuidance"),
  oracleGuidance: textRule("oracleGuidance"),
  triageSteer: textRule("triageSteer"),
  toolUnavailable: textRule("toolUnavailable"),
  toolRecovery: (g) => g.toolRecovery?.text || undefined,
  errorRecovery: textRule("errorRecovery"),
  actReminder: textRule("actReminder"),
  qualityGateHint: textRule("qualityGateHint"),
  gatherDedup: textRule("gatherDedup"),
  evidenceGap: (g) =>
    g.evidenceGap
      ? `Your answer contains claims not supported by tool results: ${g.evidenceGap}. Revise using only data from the Observations above.`
      : undefined,
  environmentUpdate: textRule("environmentUpdate"),
  checklistReminder: textRule("checklistReminder"),
  preActOrientation: textRule("preActOrientation"),
};

/** Render order of the `Guidance:` lines (pinned; covers every kind once). */
export const GUIDANCE_RENDER_ORDER: readonly GuidanceKind[] = [
  "requiredToolsPending",
  "loopDetected",
  "loopWarning",
  "icsGuidance",
  "oracleGuidance",
  "triageSteer",
  "toolUnavailable",
  "toolRecovery",
  "errorRecovery",
  "actReminder",
  "qualityGateHint",
  "gatherDedup",
  "evidenceGap",
  "environmentUpdate",
  "checklistReminder",
  "preActOrientation",
];

/** One rendered `Guidance:` line and the kind that produced it. */
export interface GuidanceLine {
  readonly kind: GuidanceKind;
  readonly line: string;
}

/**
 * The rendered block as text parts (empty when no kind is active) plus its
 * lines. Parts, not a string (Plan 9 Phase 4 stage D2): think.ts is the one
 * place they are joined into the turn's text (`contentText`, join rule `""`).
 */
export interface GuidanceRender {
  readonly parts: readonly TextPart[];
  readonly lines: readonly GuidanceLine[];
}

/**
 * Format lines as the `Guidance:` block's parts; empty when there are none.
 * Joined with `""` they read `Guidance:\n- a\n- b` (the pre-parts bytes).
 */
export function guidanceBlockParts(lines: readonly string[]): readonly TextPart[] {
  if (lines.length === 0) return [];
  return [
    { type: "text", text: "Guidance:\n" },
    ...lines.map((s, i): TextPart => ({ type: "text", text: `${i === 0 ? "" : "\n"}- ${s}` })),
  ];
}

/**
 * The label that opens every harness-written user-role message (the standing
 * frame in the request tail, the `Guidance:` block). Both ride as role `user`
 * (chat templates need it; the system prompt stays byte-stable for the prompt
 * cache), so without a label models read them as the human speaking: qwen4 run
 * 01M94N20KBZXPEPF9SWPAXRF0A thought "The user repeated the question" and "The
 * user is requesting completion" on 7 of 24 turns. One stable line, the same
 * for every model; the block headers below it keep their bytes, so consumers
 * matching `^Guidance:` / `^Outstanding requirements:` per line still match.
 * Kept short (owner decision 2026-12-05): it rides once per turn, about 8
 * tokens; `joinRequestTail` keeps it to one per turn.
 */
export const HARNESS_STATUS_LABEL = "[Harness status; not the user]";

/** `text` as a harness-written user-role message: the label line, then the text. */
export const asHarnessStatus = (text: string): string => `${HARNESS_STATUS_LABEL}\n${text}`;

const LABEL_LINE = `${HARNESS_STATUS_LABEL}\n`;

/**
 * Opens the goal line of the request tail. A tail holding ONLY this line (no
 * frame sections, remaining steps or meter) rides unlabeled to save tokens;
 * this prefix is then how the tail is recognised ({@link isRequestTailText}).
 */
export const GOAL_LINE_PREFIX = "Goal: ";

/**
 * True when a user message's `text` is a request tail the harness rewrites each
 * iteration: the labelled tail, or the unlabeled goal-only tail. The ONE test
 * `endsWithHarnessStatus`, `joinRequestTail` and the G7 prefix checker share.
 */
export const isRequestTailText = (text: string): boolean =>
  text.startsWith(HARNESS_STATUS_LABEL) || text.startsWith(GOAL_LINE_PREFIX);

/** The last message's text when it is a user message, else undefined. */
const lastUserText = (thread: readonly LLMMessage[]): string | undefined => {
  const last = thread[thread.length - 1];
  return last?.role === "user" ? messageContentToString(last.content) : undefined;
};

/**
 * True when `thread` ends with a user message that already carries the
 * harness-status label. The label counts only as its own line (at the start of
 * the message or after a newline), so a task or tool text that merely quotes it
 * mid-line does not suppress the real label.
 */
const endsWithLabel = (thread: readonly LLMMessage[]): boolean => {
  const text = lastUserText(thread);
  return text !== undefined && (text.startsWith(LABEL_LINE) || text.includes(`\n${LABEL_LINE}`));
};

/**
 * True when `thread` ends with the request tail: a labelled user message, or the
 * unlabeled goal-only tail (the `GOAL_LINE_PREFIX` test of {@link isRequestTailText}).
 */
export const endsWithHarnessStatus = (thread: readonly LLMMessage[]): boolean => {
  const text = lastUserText(thread);
  return endsWithLabel(thread) || (text !== undefined && text.startsWith(GOAL_LINE_PREFIX));
};

/**
 * THE place the turn's trailing harness messages meet the thread: append the
 * request-only `tail` (the Guidance message, a forced tool line) to `thread`.
 * One harness-status message per turn, labelled once: when the thread already
 * ends with the labelled request tail (the standing frame, alone or merged into
 * the task message) and the tail opens with a labelled message, that message
 * joins the trailing one without its label. Otherwise the tail is appended as
 * is. Section bytes (`Outstanding requirements:`, `Guidance:`) are unchanged.
 * `folded` says which happened, so a caller attributing the bytes sent reads
 * the decision made here instead of recomputing it.
 *
 * A goal-only tail is unlabeled, so guidance does NOT fold into it (that would
 * strip the guidance's label, and the guidance would read as the user): it is
 * appended as its own labelled message, and the goal tail stays out of `stable`.
 *
 * `stable` is how many leading request messages repeat byte-for-byte from one
 * iteration to the next: the thread without its trailing request tail
 * (the standing frame, which is rewritten every iteration, alone or merged into
 * the message it ends with), so the whole thread when it carries none. The
 * appended or folded `tail` is never stable either. It is the prompt-cache
 * boundary hint (`CompletionRequest.stableMessageCount`): a cache boundary
 * must sit before the rewritten tail, not on it.
 */
export function joinRequestTail(
  thread: readonly LLMMessage[],
  tail: readonly LLMMessage[],
): { readonly messages: LLMMessage[]; readonly folded: boolean; readonly stable: number } {
  const [head, ...rest] = tail;
  const last = thread[thread.length - 1];
  const stable = endsWithHarnessStatus(thread) ? thread.length - 1 : thread.length;
  if (
    head === undefined || last === undefined || last.role !== "user" ||
    head.role !== "user" || typeof head.content !== "string" || !head.content.startsWith(LABEL_LINE) ||
    !endsWithLabel(thread)
  ) {
    return { messages: [...thread, ...tail], folded: false, stable };
  }
  const body = `\n\n${head.content.slice(LABEL_LINE.length)}`;
  const content = typeof last.content === "string"
    ? `${last.content}${body}`
    : [...last.content, { type: "text" as const, text: body }];
  return { messages: [...thread.slice(0, -1), { ...last, content }, ...rest], folded: true, stable };
}

/** THE renderer: every guidance kind reaches the model through here. */
export function renderGuidance(guidance: PendingGuidance | undefined, options: GuidanceRenderOptions = {}): GuidanceRender {
  const g = guidance ?? {};
  const lines: GuidanceLine[] = [];
  for (const kind of GUIDANCE_RENDER_ORDER) {
    const line = RENDER_RULES[kind](g, options);
    if (line) lines.push({ kind, line });
  }
  return { parts: guidanceBlockParts(lines.map((l) => l.line)), lines };
}

/**
 * Signal render stamp rule: a pending ref counts as rendered only when its
 * field carries non-blank text (array/boolean kinds never stamp).
 */
export function guidanceFieldHasText(guidance: PendingGuidance | undefined, field: keyof PendingGuidance): boolean {
  const v = field === "toolRecovery" ? guidance?.toolRecovery?.text : guidance?.[field];
  return typeof v === "string" && v.trim().length > 0;
}

// ── Accounting (measured, not enforced) ──────────────────────────────────────

/** Guidance cost of one think turn: what the `Guidance:` message cost. */
export interface GuidanceTurnCost {
  readonly iteration: number;
  /** Kinds that rendered a line (empty when posture/transform replaced the block). */
  readonly kinds: readonly GuidanceKind[];
  readonly chars: number;
  /** Deterministic estimate (`estimateTokenCount`, the wire guard's estimator). */
  readonly tokens: number;
}

declare module "./kernel-state.js" {
  interface KernelMeta {
    /**
     * Per-turn guidance cost (Plan 8 T3 measurement). One entry per think turn
     * that sent a `Guidance:` message. Recorded only; no budget is enforced.
     */
    readonly guidanceCost?: readonly GuidanceTurnCost[];
  }
}

/** Measure the guidance message actually sent this turn; undefined when none. */
export function guidanceTurnCost(
  iteration: number,
  sentText: string | null | undefined,
  kinds: readonly GuidanceKind[],
): Effect.Effect<GuidanceTurnCost | undefined> {
  if (!sentText) return Effect.succeed(undefined);
  return estimateTokenCount([{ role: "user", content: sentText }]).pipe(
    Effect.map((tokens) => ({ iteration, kinds, chars: sentText.length, tokens })),
  );
}
