/**
 * Per-LLM-call context economy (2026-12-01, context economy system map §8):
 * what one request was made of, which tools it shipped, and what the window
 * lost that turn. Carried on `LLMExchangeEmitted` and recorded by `trace` on
 * `llm-exchange`.
 *
 * Lives in `core` for the same reason as `LlmCallPurpose`: the kernel emits
 * it, `llm-provider` threads it through `traceContext`, and `trace` records
 * it. `core` is the only package all of them import, so these shapes are
 * declared ONCE here. `trace` keeps its shape guards and readers.
 *
 * Modality-neutral: sizes are counted over the request as sent (`chars` of
 * the rendered section, `wireChars` of the schema), not over a string turn.
 *
 * Honest-claims rule: a provider reports ONE input count per call. Nothing
 * reports tokens per section, so a section's `tokens` is an estimate or a
 * local tokenizer count and says which in `tokenSource`.
 */

/**
 * Where a token figure came from.
 * - `provider`: the provider's own usage count (only ever a whole-call total).
 * - `tokenizer`: a local tokenizer for the model's encoding.
 * - `estimate`: chars divided by a chars-per-token rate.
 */
export type TokenCountSource = "provider" | "tokenizer" | "estimate";

/**
 * A part of one request. Open by widening: add a member when a new part
 * appears, never re-purpose one. `tool-schemas` is NOT a section: schemas ride
 * on {@link ToolSchemaManifest}, measured from the wire bodies.
 */
export type ContextSectionKind =
  | "persona"
  | "environment"
  | "goal"
  | "skills"
  | "memory"
  | "tool-index"
  | "guidance"
  | "standing-frame"
  | "task"
  | "history"
  | "tool-results"
  | "scratchpad"
  | "other";

/** Size of one section of one request. */
export interface ContextSectionSize {
  /** Which part of the request this is. */
  readonly section: ContextSectionKind;
  /** Exact rendered chars of the section as sent. */
  readonly chars: number;
  /** Token size; see `tokenSource` for whether it is measured or estimated. */
  readonly tokens: number;
  /** Where `tokens` came from. Never `provider` (no provider counts per section). */
  readonly tokenSource: TokenCountSource;
  /** Countable items in the section (messages, results, skills, memories). Absent when the section has no items. */
  readonly items?: number;
}

/** Wire size of one tool schema as sent to the provider. */
export interface ToolSchemaWireSize {
  /** Tool name as sent on the wire. */
  readonly name: string;
  /** `JSON.stringify` length of the provider-wire schema (exact). */
  readonly wireChars: number;
  /** Token size of the schema. Absent when the producer did not count it (readers fall back to `wireChars / 4`). */
  readonly tokens?: number;
  /** Where `tokens` came from. Absent exactly when `tokens` is absent. */
  readonly tokenSource?: TokenCountSource;
}

/**
 * The tool schemas one call shipped. `bodies` is present only when `hash`
 * differs from the previous exchange's manifest hash in the same run, which
 * bounds trace size: a run with a stable surface records the bodies once.
 */
export interface ToolSchemaManifest {
  /** Stable hash over the ordered wire schema BODIES (not names only, unlike `toolSurfaceHash`). */
  readonly hash: string;
  /** Per-tool wire sizes, in the order sent. Empty when the call shipped no tools. */
  readonly tools: readonly ToolSchemaWireSize[];
  /** Full wire schemas. Absent when `hash` equals the previous exchange's hash in the run (resolve from that exchange). */
  readonly bodies?: readonly { readonly name: string; readonly schema: unknown }[];
}

/** What happened to an item of context before this call. */
export type ContextItemChangeKind =
  /** Left the window entirely (compaction dropped the message or result). */
  | "dropped"
  /** Replaced by a stub or digest line (compaction). */
  | "compacted"
  /** Shown as a preview + ref; the full value is recallable. */
  | "compressed"
  /** Written out of the window to storage (scratchpad / recall store). */
  | "spilled";

/** One item that was dropped, compacted, compressed or spilled for this call. */
export interface ContextItemChange {
  /** What happened to the item. */
  readonly change: ContextItemChangeKind;
  /** Section the item belonged to. */
  readonly section: ContextSectionKind;
  /** Recall ref of the item. Absent when the item has none (e.g. a dropped plain message). */
  readonly ref?: string;
  /** Tool whose result it was. Absent for non-result items. */
  readonly tool?: string;
  /** Size of the item before the change. Absent when the producer did not measure it. */
  readonly charsBefore?: number;
  /** Size left in the window after the change (0 for `dropped`). Absent when not measured. */
  readonly charsAfter?: number;
}

/**
 * The kernel's account of one request: per-section sizes and what the window
 * lost this iteration. Only the kernel's own think path can fill it (it alone
 * knows which bytes are persona vs guidance), so un-mediated calls carry none.
 */
export interface ContextAttribution {
  /** Sizes of the parts of the request, in request order. */
  readonly sections: readonly ContextSectionSize[];
  /** Items that left or shrank in the window before this call. Absent when none changed or the producer does not track it. */
  readonly changes?: readonly ContextItemChange[];
}

/** Context window as resolved for the call, with where the number came from. */
export interface ContextWindowSize {
  /** Window size in tokens (positive). */
  readonly tokens: number;
  /** `provider` = the exact num_ctx the provider received; `capability` = the framework's model row; `declared` = `.withModel({ numCtx })`. */
  readonly source: "provider" | "capability" | "declared";
}
