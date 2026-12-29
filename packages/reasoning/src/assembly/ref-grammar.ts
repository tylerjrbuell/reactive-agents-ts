// File: src/assembly/ref-grammar.ts
//
// The ONE ref grammar (Wave C / task C3, audit 03-#14 + H2 generalization).
//
// Before this module three grammars for "point at stored evidence" lived in
// three places and drifted:
//   1. projector previews   — result-store.ts rendered `recall("<ref>", …)` and
//                             `result_ref="<ref>"` markers inline.
//   2. the recall gate      — think-guards.ts owned `SURFACED_RECALL_KEY`
//                             (`/recall\("[^"]+"/`), the matcher that decides
//                             whether `recall` is offered to the model.
//   3. from_step            — plan.ts / blueprint each carried their own copy of
//                             `/\{\{from_step:(s\d+)(?::summary|:full)?\}\}/g`.
//
// H2 (2026-07-08 sweep) aligned ONE path — the scratchpad-backed preview — so the
// projector emitted a `recall("<ref>"…)` marker the gate could see. C3
// generalizes that fix: this module is the SINGLE place that MINTS a recall
// pointer (`renderRecallHint`) and the SINGLE matcher the gate uses
// (`SURFACED_RECALL_REF`). Because both come from here, the invariant is true by
// construction: EVERY recall pointer the projector renders is matched by the gate
// (see ref-grammar.test.ts round-trip property). Combined with result-store only
// rendering a recall pointer for RECALLABLE refs, every recall ref emitted into a
// prompt is resolvable — no dead pointers (the disease H2 partially fixed).
//
// Pure — no deps, no state, no I/O. Regexes with the `g` flag are exposed as
// FACTORIES (fresh RegExp per call) so a shared `lastIndex` never leaks between
// callers.

// ─── Recallable-ref namespace ────────────────────────────────────────────────
//
// The `recall` meta-tool resolves against the live run scratchpad. Only keys in
// this namespace (`_tool_result_N`, minted when a tool result is auto-stored)
// are resolvable by it. Content-hash refs minted by `ResultStore.put` (`res_*`)
// live only in the per-render store — they are NOT recallable and MUST NOT be
// rendered as a recall pointer (that recreates the blind-recall lure).

/** Prefix of the recallable (scratchpad-backed) ref namespace. */
export const SCRATCHPAD_REF_PREFIX = "_tool_result_";

/** Mint the Nth canonical recallable ref. The single mint site for these keys. */
export const mintScratchpadRef = (n: number): string => `${SCRATCHPAD_REF_PREFIX}${n}`;

/** True iff `ref` belongs to the recallable (scratchpad) namespace — i.e. the
 *  `recall` meta-tool can resolve it. Non-recallable refs (`res_*`) must never
 *  be surfaced as a recall pointer. */
export const isRecallableRef = (ref: string): boolean =>
  ref.startsWith(SCRATCHPAD_REF_PREFIX);

// ─── Recall pointer: mint + match (the H2 vocabulary, generalized) ────────────

/** How a surfaced recall pointer tells the model to re-read the stored data. */
export type RecallMode = "full" | "segment" | "query";

/**
 * Render the canonical recall pointer for `ref`. THE ONE MINTER — every
 * `recall("…")` pointer the projector puts into a prompt comes from here, so the
 * gate matcher below always matches it (round-trip invariant).
 *   - "full"    → `recall({"key": "<ref>", "full": true})`
 *   - "segment" → `recall({"key": "<ref>", "start": <start>, "maxChars": 2000})` (start defaults to 0)
 *   - "query"   → `recall({"key": "<ref>", "query": "<term>"})`
 */
export const renderRecallHint = (ref: string, mode: RecallMode = "full", start = 0): string =>
  mode === "segment"
    ? `recall({"key": "${ref}", "start": ${start}, "maxChars": 2000})`
    : mode === "query"
      ? `recall({"key": "${ref}", "query": "<term>"})`
      : `recall({"key": "${ref}", "full": true})`;

/**
 * THE ONE recall-instruction gate (truthfulness audit 2026-11-06, item 3).
 * Returns the recall pointer only when the model can act on it: `recall` is on
 * this turn's callable surface AND `ref` is recall-resolvable. Otherwise
 * `undefined`, and the caller names the stored key without telling the model
 * to call recall. Before this, previews, the compaction stub and the
 * gather-dedup nudge rendered `recall("…")` while recall was off the wire
 * (73 real-model runs).
 */
export const recallHintIfCallable = (
  ref: string,
  mode: RecallMode,
  recallCallable: boolean,
  /** "segment" only: the char offset the read starts at (where shown text ended). */
  start = 0,
): string | undefined =>
  recallCallable && isRecallableRef(ref) ? renderRecallHint(ref, mode, start) : undefined;

/**
 * Prefix of the harness compaction stub (compaction.ts). The stub is a `user`
 * message, so the recall-overflow gate recognizes it by this prefix: a stub
 * that lists recall pointers keeps recall callable, as a truncated tool result
 * does.
 */
export const COMPACTION_STUB_PREFIX = "[history compacted:";

/**
 * THE ONE MATCHER the recall-overflow gate uses. Matches ANY harness-surfaced
 * recall pointer inside a tool_result, in any argument shape. Kept as a single
 * source so the gate and the minter can never drift (think-guards imports this).
 */
export const SURFACED_RECALL_REF = /recall\((?:\{"key"\s*:\s*)?"[^"]+"/;

/**
 * Matches a recallable stored ref (`result_ref="_tool_result_..."`) rendered
 * by the projector even when the `recall("...")` hint was suppressed because
 * `recall` was not yet on the wire. Prevents the recall-overflow circular
 * deadlock (efficiency hunt #228) without unlocking non-recallable `res_*` refs.
 */
export const STORED_RECALLABLE_REF = new RegExp(`result_ref="${SCRATCHPAD_REF_PREFIX}[^"]+"`);

/** Extract every surfaced recall ref KEY from text (any namespace). */
export const surfacedRecallRefs = (text: string): readonly string[] =>
  [...text.matchAll(/recall\((?:\{"key"\s*:\s*)?"([^"]+)"/g)].map((m) => m[1]!);

/**
 * Scratchpad-scoped surfaced-ref matcher (global). Used by the resolver in
 * state-queries.ts, which can only resolve keys that are actually in the
 * scratchpad — hence the narrower namespace capture. Built from the prefix so it
 * tracks the grammar. Returns a FRESH RegExp (stateful `g` flag).
 */
export const scratchpadRecallRefRe = (): RegExp =>
  new RegExp(`recall\\((?:\\{"key"\\s*:\\s*)?"(${SCRATCHPAD_REF_PREFIX}\\d+)"`, "g");

// ─── from_step template grammar (plan-execute / blueprint chained args) ───────

/** Source of the `{{from_step:sN(:summary|:full)?}}` grammar. */
export const FROM_STEP_PATTERN = String.raw`\{\{from_step:(s\d+)(?::summary|:full)?\}\}`;

/** A FRESH global RegExp for the from_step grammar (stateful `g` flag). */
export const fromStepRe = (): RegExp => new RegExp(FROM_STEP_PATTERN, "g");

/**
 * A FRESH global RegExp for ANY `{{from_step:…}}` token, in grammar or not
 * (keyed `:lowstock`, `last`, stray spaces). For safety nets: after resolution,
 * a match means the token would reach a tool as literal text.
 */
export const anyFromStepRe = (): RegExp => /\{\{\s*from_step\s*:[^}]*\}\}/g;

/** A keyed ref `{{from_step:sN:<key>}}` — a suffix outside the grammar. */
const keyedFromStepRe = (): RegExp => /\{\{from_step:(s\d+):(?!(?:summary|full)\}\})[^}]+\}\}/g;

/**
 * Rewrite every keyed ref `{{from_step:sN:<key>}}` in `text` to the bare ref
 * `{{from_step:sN}}`. Planners write keyed refs to name a part of a step's
 * output (H3 2026-11-06: `{{from_step:s2:lowstock}}`); no field access exists,
 * and the bare ref is the grammar's default (whole output of an analysis step,
 * a distilled excerpt of a tool step). Grammar refs are left as they are.
 * Returns the rewritten text and each original keyed ref, in order.
 */
export const normalizeFromStepRefs = (text: string): { readonly text: string; readonly rewritten: readonly string[] } => {
  const rewritten: string[] = [];
  const out = text.replace(keyedFromStepRe(), (match: string, stepId: string) => {
    rewritten.push(match);
    return renderFromStepRef(stepId);
  });
  return { text: out, rewritten };
};

/** Render a from_step reference. The mint counterpart of {@link fromStepRe}. */
export const renderFromStepRef = (
  stepId: string,
  mode?: "summary" | "full",
): string => (mode ? `{{from_step:${stepId}:${mode}}}` : `{{from_step:${stepId}}}`);
