// File: src/assembly/compaction.ts
//
// The ONE compaction path (Wave C / task C4, audit 03-F4).
//
// Compaction is a RE-PROJECTION of the message window, never an in-place rewrite
// of history (DAG law). This module owns the single algorithm the assembly
// pipeline uses when the projected thread overflows the recency window. It
// replaces the old blind "cut the thread in half + stub-that-lies" logic with:
//
//   1. PROTECTED entry classes (declared ONCE, here) that compaction must never
//      drop: the goal, preserved observations (`preserveOnCompaction`, audit
//      03-F4 — now LIVE), and the most-recent evidence. Handoffs + the
//      contract's outstanding requirements are protected structurally by living
//      in the (never-compacted) system prompt today; when Wave D moves them into
//      the projected window they classify as `handoff` / `contract-outstanding`
//      here and are covered by the same declaration.
//   2. HONEST stubs: a dropped exchange is replaced by a stub that ENUMERATES
//      the recallable refs of what it dropped (via ref-grammar `renderRecallHint`
//      so each is matched by the recall gate + resolvable in the store) — no more
//      "summarized" lies that pointed at nothing (audit 03-F4). Since
//      2026-12-01 the stub also carries one digest line per dropped tool
//      result (small results whole), so no result leaves the window without
//      a trace the model can act on.
//   3. A post-compaction SIZE self-check: the window must strictly shrink; if it
//      does not (everything protected, nothing droppable), a no-shrink event is
//      raised so the caller can signal instead of silently no-op'ing.
//
// Pure — no Effect, no state, no I/O. The caller (compactHistoryStage) records
// the trace + the `compaction-marker` ledger fact from the returned refs.

import { COMPACTION_STUB_PREFIX, isRecallableRef, recallHintIfCallable } from "./ref-grammar.js";
import { contentText, type MessageContent } from "@reactive-agents/core";
import { contentChars } from "./content-chars.js";

/** The provider-boundary message shape compaction operates on (mutable working copy). */
export interface CompactMessage {
  role: string;
  /** Typed parts (Plan 9 Phase 4); text-only content is one string. */
  content: MessageContent;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: unknown;
  /** A steering message (user input applied mid-run): never dropped. */
  steering?: true;
}

/** Per-tool-result facts compaction needs, keyed by tool-call id (from the EventLog). */
export interface ResultInfo {
  /** The store/scratchpad ref this result is stored under. */
  readonly ref: string;
  /** `preserveOnCompaction` — carried from the observation (audit 03-F4). */
  readonly preserve: boolean;
}

export interface CompactionInput {
  readonly messages: readonly CompactMessage[];
  /** Total-thread char budget above which compaction is attempted. */
  readonly limitChars: number;
  /** callId → {ref, preserve}. Empty when the caller has no EventLog correlation. */
  readonly resultInfo: ReadonlyMap<string, ResultInfo>;
  /**
   * Whether `recall` is on the offered tool surface (truth item 3). `false`
   * renders the stub's dropped refs as stored keys without the recall
   * instruction. Absent ⇒ legacy behavior (recall pointers).
   */
  readonly recallCallable?: boolean;
  /**
   * When true, the run is suspended awaiting human tool approval; compaction is
   * deferred until the approval resolves so pending tool-call IDs and rationale
   * are never summarized away mid-gate (GH #327).
   */
  readonly pendingApproval?: boolean;
}

/** The protected entry classes compaction must never drop (declared ONCE). */
export type ProtectedClass =
  | "goal"
  | "preserved"
  | "recent-evidence"
  | "handoff"
  | "contract-outstanding"
  | "pending-approval";

export interface CompactionResult {
  readonly messages: CompactMessage[];
  /** Every ref (recallable or not) dropped this compaction — for the ledger marker. */
  readonly droppedRefs: readonly string[];
  /** True iff compaction was attempted (thread was over `limitChars`). */
  readonly attempted: boolean;
  /** True iff the window strictly shrank (chars). */
  readonly shrank: boolean;
  /** True iff compaction was attempted but the window did NOT shrink. */
  readonly noShrinkEvent: boolean;
  /** How many exchanges were dropped. */
  readonly droppedBlocks: number;
  /** True iff compaction was deferred (e.g. pending human approval, GH #327). */
  readonly deferred?: boolean;
  /** Reason compaction was deferred when `deferred` is true. */
  readonly deferredReason?: "pending-approval";
}

/** Max refs enumerated inside a single stub (keeps the stub itself bounded). */
const MAX_STUB_REFS = 20;

/**
 * Digest bounds for dropped tool results (2026-12-01, trace
 * 01M8QY1A1FV32WYG3PXK4KHGF1: a dropped 315-char price result left no trace in
 * the window and the model called the tool six times). A result up to
 * SMALL_RESULT_CHARS is kept whole (about 100 tokens); a larger one keeps its
 * first DIGEST_CHARS chars on one line (about 200 chars with its key, a
 * fraction of the 1,200+ chars an older projected result takes). The stub's
 * digests together take at most a quarter of the message budget; past that a
 * line names only the tool, the size and the key.
 */
const SMALL_RESULT_CHARS = 400;
const DIGEST_CHARS = 120;
const DIGEST_SHARE = 0.25;
const MIN_DIGEST_TOTAL_CHARS = 1000;

const totalChars = (messages: readonly CompactMessage[]): number =>
  // Text chars plus a fixed cost per media part (MEDIA_PART_CHARS, stage D2).
  messages.reduce((n, m) => n + contentChars(m.content ?? ""), 0);

// ─── Block model ──────────────────────────────────────────────────────────────
//
// A block is the atomic unit compaction keeps-or-drops. Keeping WHOLE blocks is
// what preserves native-FC thread validity: an assistant tool-call turn always
// travels with its tool_result answers, so a kept tool_result is never orphaned
// and a dropped tool_use never leaves a dangling answer.

interface Block {
  readonly msgs: CompactMessage[];
  /** Refs of tool_results in this block (recallable or not). */
  readonly refs: string[];
  /** Recallable refs only — the ones a stub may enumerate resolvably. */
  readonly recallableRefs: string[];
  /** The block's tool results as the model saw them, for the stub's digest lines. */
  readonly results: DroppedResult[];
  isGoal: boolean;
  /** A steering message: user input applied mid-run, protected like the goal. */
  isSteering?: boolean;
  hasPreserve: boolean;
  hasEvidence: boolean;
  /** True when an assistant turn has toolCalls without matching tool_results yet (GH #327). */
  hasPendingToolCalls?: boolean;
}

/** One tool result a dropped block carried. */
interface DroppedResult {
  readonly tool: string;
  /** Whitespace-collapsed text of the result. */
  readonly text: string;
  /** The ref it is stored under, when the EventLog correlates one. */
  readonly ref?: string;
}

const oneLine = (content: MessageContent): string => contentText(content).replace(/\s+/g, " ").trim();

/** The key suffix of a digest line: a recall pointer when callable, else the stored key. */
function keySuffix(ref: string | undefined, recallCallable: boolean): string {
  if (ref === undefined) return "";
  const pointer = recallHintIfCallable(ref, "full", recallCallable);
  if (pointer) return ` ${pointer}`;
  return isRecallableRef(ref) ? ` [stored as ${ref}]` : "";
}

/**
 * One line per dropped tool result: whole when small, else a bounded head plus
 * the size. `compactOnly` drops the content (the stub's digest budget is spent).
 */
function digestLine(r: DroppedResult, recallCallable: boolean, compactOnly = false): string {
  const key = keySuffix(r.ref, recallCallable);
  if (compactOnly) return `- ${r.tool}: (${r.text.length} chars)${key}`;
  const body =
    r.text.length <= SMALL_RESULT_CHARS ? r.text : `${r.text.slice(0, DIGEST_CHARS)}… (${r.text.length} chars)`;
  return `- ${r.tool}: ${body}${key}`;
}

/**
 * Digest lines for the dropped results, oldest first, within `budgetChars`.
 * Small results claim the budget first: an exact value (a price, an id) is
 * what a model re-fetches when it is gone, and it costs at most
 * SMALL_RESULT_CHARS. Larger results get their one-line head from what is left.
 */
function digestLines(results: readonly DroppedResult[], recallCallable: boolean, budgetChars: number): string[] {
  const lines: string[] = results.map((r) => digestLine(r, recallCallable, true));
  let spent = lines.reduce((n, l) => n + l.length, 0);
  const order = results
    .map((r, i) => i)
    .sort((a, b) => Number(results[b]!.text.length <= SMALL_RESULT_CHARS) - Number(results[a]!.text.length <= SMALL_RESULT_CHARS) || a - b);
  for (const i of order) {
    const full = digestLine(results[i]!, recallCallable);
    const extra = full.length - lines[i]!.length;
    if (spent + extra > budgetChars) continue;
    lines[i] = full;
    spent += extra;
  }
  return lines;
}

/**
 * Group a flat message thread into keep-or-drop blocks. An `assistant` turn
 * absorbs the `tool_result` messages that immediately follow it (a parallel
 * batch collapses into one block); every other message is a singleton block.
 * A leading `user` singleton is tagged `isGoal`.
 */
function groupBlocks(
  messages: readonly CompactMessage[],
  resultInfo: ReadonlyMap<string, ResultInfo>,
): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i]!;
    if (m.role === "assistant") {
      const msgs: CompactMessage[] = [m];
      const refs: string[] = [];
      const recallableRefs: string[] = [];
      const results: DroppedResult[] = [];
      let hasPreserve = false;
      let hasEvidence = false;
      const answeredIds = new Set<string>();
      i++;
      while (i < messages.length && messages[i]!.role === "tool_result") {
        const tr = messages[i]!;
        msgs.push(tr);
        hasEvidence = true;
        if (typeof tr.toolCallId === "string") answeredIds.add(tr.toolCallId);
        const info = tr.toolCallId ? resultInfo.get(tr.toolCallId) : undefined;
        if (info) {
          refs.push(info.ref);
          if (isRecallableRef(info.ref)) recallableRefs.push(info.ref);
          if (info.preserve) hasPreserve = true;
        }
        results.push({ tool: tr.toolName ?? "tool", text: oneLine(tr.content ?? ""), ...(info ? { ref: info.ref } : {}) });
        i++;
      }
      const hasPendingToolCalls =
        Array.isArray(m.toolCalls) &&
        m.toolCalls.length > 0 &&
        m.toolCalls.some((tc: unknown) => {
          const id =
            typeof tc === "object" && tc !== null && "id" in tc && typeof (tc as { id?: unknown }).id === "string"
              ? (tc as { id: string }).id
              : undefined;
          return id === undefined || !answeredIds.has(id);
        });
      blocks.push({ msgs, refs, recallableRefs, results, isGoal: false, hasPreserve, hasEvidence, hasPendingToolCalls });
    } else {
      blocks.push({
        msgs: [m],
        refs: [],
        recallableRefs: [],
        results: [],
        isGoal: blocks.length === 0 && m.role === "user",
        isSteering: m.steering === true,
        hasPreserve: false,
        hasEvidence: false,
      });
      i++;
    }
  }
  return blocks;
}

/**
 * Mint the honest compaction stub. With dropped tool results it carries one
 * digest line per result (whole when small) with its key; otherwise it
 * enumerates the recallable dropped refs.
 */
function buildStub(
  droppedBlocks: number,
  recallableRefs: readonly string[],
  results: readonly DroppedResult[],
  recallCallable: boolean,
  digestBudgetChars: number,
): CompactMessage {
  const head = `${COMPACTION_STUB_PREFIX} ${droppedBlocks} earlier exchange(s) dropped to fit the context window.`;
  if (results.length > 0) {
    const lines = digestLines(results, recallCallable, digestBudgetChars);
    return { role: "user", content: `${head} Their tool results, oldest first:\n${lines.join("\n")}]` };
  }
  const uniq = [...new Set(recallableRefs)];
  const shown = uniq.slice(0, MAX_STUB_REFS);
  const more = uniq.length > shown.length ? ` (+${uniq.length - shown.length} more)` : "";
  // Truth item 3: recall pointers only when recall is offered; otherwise name
  // the stored keys and claim nothing about retrieving them.
  const pointers = shown
    .map((r) => recallHintIfCallable(r, "full", recallCallable))
    .filter((p): p is string => p !== undefined)
    .join(", ");
  const retrieval = pointers
    ? ` Their full results remain retrievable by reference: ${pointers}${more}.`
    : shown.length > 0
      ? ` Their results were stored as ${shown.join(", ")}${more}.`
      : "";
  return { role: "user", content: `${head}${retrieval}]` };
}

/**
 * Compact a message thread by re-projection with protected entry classes.
 *
 * Under the budget → no-op (untouched thread, `attempted:false`). Over budget →
 * drop non-protected exchanges oldest-first until under budget (or nothing more
 * is droppable), replacing them with ONE honest stub that enumerates the dropped
 * recallable refs. Protected classes (goal, `preserveOnCompaction`, most-recent
 * evidence) always survive. If the window could not shrink, `noShrinkEvent` is
 * set so the caller signals rather than silently no-op'ing.
 */
export function compact(input: CompactionInput): CompactionResult {
  const { messages, limitChars, resultInfo } = input;

  // Defer compaction while the run is suspended awaiting human tool approval
  // (GH #327) so pending tool-call IDs and rationale are never summarized away
  // mid-gate. Compaction resumes automatically once the approval resolves.
  if (input.pendingApproval === true) {
    return {
      messages: [...messages],
      droppedRefs: [],
      attempted: false,
      shrank: false,
      noShrinkEvent: false,
      droppedBlocks: 0,
      deferred: true,
      deferredReason: "pending-approval",
    };
  }

  const before = totalChars(messages);

  if (before <= limitChars) {
    return {
      messages: [...messages],
      droppedRefs: [],
      attempted: false,
      shrank: false,
      noShrinkEvent: false,
      droppedBlocks: 0,
    };
  }

  const blocks = groupBlocks(messages, resultInfo);

  // ── Declare protection (the ONE place protected classes are decided) ─────────
  //
  // recent-evidence: the last evidence block and everything after it. This keeps
  // the freshest tool results (the ones the model is acting on now) plus any
  // trailing turns.
  let lastEvidenceIdx = -1;
  for (let b = 0; b < blocks.length; b++) if (blocks[b]!.hasEvidence) lastEvidenceIdx = b;

  const isProtected = (b: number): boolean => {
    const blk = blocks[b]!;
    if (blk.isGoal) return true; // goal
    if (blk.isSteering === true) return true; // steering: genuine user input, never dropped
    if (blk.hasPreserve) return true; // preserveOnCompaction (LIVE — audit 03-F4)
    if (blk.hasPendingToolCalls === true) return true; // unanswered tool_use (pending approval, GH #327)
    if (lastEvidenceIdx >= 0 && b >= lastEvidenceIdx) return true; // recent-evidence
    return false;
  };

  // ── Drop non-protected blocks oldest-first until under budget ─────────────────
  // A dropped block frees its chars minus the digest lines it leaves behind.
  const recallCallable = input.recallCallable ?? true;
  const digestBudgetChars = Math.max(MIN_DIGEST_TOTAL_CHARS, Math.floor(limitChars * DIGEST_SHARE));
  const dropped = new Set<number>();
  let running = before;
  for (let b = 0; b < blocks.length && running > limitChars; b++) {
    if (isProtected(b)) continue;
    dropped.add(b);
    const digestCost = blocks[b]!.results.reduce((n, r) => n + digestLine(r, recallCallable).length + 1, 0);
    running -= totalChars(blocks[b]!.msgs) - digestCost;
  }

  // ── Rebuild the window: one stub at the first dropped position ────────────────
  const droppedRefs: string[] = [];
  const droppedRecallable: string[] = [];
  const droppedResults: DroppedResult[] = [];
  for (const b of dropped) {
    droppedRefs.push(...blocks[b]!.refs);
    droppedRecallable.push(...blocks[b]!.recallableRefs);
    droppedResults.push(...blocks[b]!.results);
  }

  const out: CompactMessage[] = [];
  let stubInserted = false;
  for (let b = 0; b < blocks.length; b++) {
    if (dropped.has(b)) {
      if (!stubInserted) {
        out.push(buildStub(dropped.size, droppedRecallable, droppedResults, recallCallable, digestBudgetChars));
        stubInserted = true;
      }
      continue;
    }
    out.push(...blocks[b]!.msgs);
  }

  const after = totalChars(out);
  const shrank = after < before;
  return {
    messages: out,
    droppedRefs,
    attempted: true,
    shrank,
    noShrinkEvent: !shrank,
    droppedBlocks: dropped.size,
  };
}
