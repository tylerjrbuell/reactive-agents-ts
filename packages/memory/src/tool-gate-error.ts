// Tool-gate empty-argument refusals: transient messages emitted by the decide
// gate when a turn sends tool calls with empty `{}` arguments for tools whose
// schemas require parameters.
//
// Formats emitted by `packages/reasoning/src/kernel/capabilities/decide/empty-args-batch.ts`:
// - `<tool> was not run: it had no arguments (required: <params>).`
// - `Tool <tool>: <tool> was not run: it had no arguments (required: <params>).`
// - `Your last calls had no arguments, so none ran: call <tool> with <params>, e.g. <tool>({...}).`
//
// Such a refusal is a transient per-turn fault, never a durable fact. Stored
// and recalled across runs, prior refusals amplify empty-arg looping (cortex
// trace investigation, item 97).
//
// One classifier, used at both memory boundaries: extraction drops refusals
// before they are stored, and recall drops or scrubs any already stored. It is
// deterministic and narrow so legitimate prose ("The migration was not run in
// staging", "The helper takes no arguments"), genuine tool execution errors
// (`ENOENT`, `Command exited with code 1`, `404 Not Found`), and domain facts
// pass through untouched.

/**
 * Per-call empty-arg refusal emitted by the decide gate (optionally prefixed
 * with `Tool <name>: ` when wrapped by memory flush).
 */
const PER_CALL_EMPTY_ARGS_REFUSAL =
  /\b[\w.:/-]+\s+was not run:\s+it had no arguments(?:\s*\(required:\s*[^)]+\))?/i;

/** Batch corrective guidance emitted by the decide gate for empty-arg turns. */
const BATCH_EMPTY_ARGS_GUIDANCE =
  /\bYour last calls had no arguments,\s+so none ran:\s+call\s+[\w.:/-]+\s+with\b/i;

const classify = (sentence: string): boolean => {
  const trimmed = sentence.trim();
  if (trimmed.length === 0) return false;
  return (
    PER_CALL_EMPTY_ARGS_REFUSAL.test(trimmed) ||
    BATCH_EMPTY_ARGS_GUIDANCE.test(trimmed)
  );
};

/**
 * Split memory text into sentences (terminal punctuation or line breaks).
 * Avoids splitting on `e.g.` or `i.e.` so batch guidance sentences containing
 * `e.g. tool({...}).` stay intact as a single sentence.
 */
const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<!\b(?:e\.g|i\.e)\.)(?<=[.!?])\s+|\n+/i)
    .filter((s) => s.trim().length > 0);

/**
 * True when one sentence is a blocked empty-arg tool-gate refusal or its
 * corresponding batch corrective guidance.
 *
 * @param sentence - one sentence of memory text
 */
export const isToolGateRefusal = (sentence: string): boolean =>
  classify(sentence);

/**
 * True when any sentence of `text` is a blocked empty-arg tool-gate refusal.
 *
 * @param text - memory content (one or more sentences)
 */
export const containsToolGateRefusal = (text: string): boolean =>
  sentencesOf(text).some(classify);

/**
 * Remove blocked empty-arg tool-gate refusal sentences from `text`, keeping
 * the rest. Used where one record mixes refusals with other content (episode
 * transcripts).
 *
 * @param text - memory content
 * @returns the remaining text and how many sentences were removed
 */
export const stripToolGateRefusals = (
  text: string,
): { readonly text: string; readonly removed: number } => {
  const sentences = sentencesOf(text);
  const kept = sentences.filter((s) => !classify(s));
  const removed = sentences.length - kept.length;
  return removed === 0 ? { text, removed: 0 } : { text: kept.join(" "), removed };
};

/**
 * Recall-side filter for semantic entries: drop each entry whose content
 * holds a blocked empty-arg tool-gate refusal (covers databases poisoned
 * before the extraction filter existed).
 *
 * @returns the entries to recall and the ids that were dropped
 */
export const filterToolGateRefusals = <
  E extends { readonly id: string; readonly content: string },
>(
  entries: readonly E[],
): { readonly kept: E[]; readonly droppedIds: string[] } => {
  const kept: E[] = [];
  const droppedIds: string[] = [];
  for (const e of entries) {
    if (containsToolGateRefusal(e.content)) droppedIds.push(e.id);
    else kept.push(e);
  }
  return { kept, droppedIds };
};

/**
 * Recall-side filter for episodes: an episode is a transcript, so only its
 * tool-gate refusal sentences are removed; an episode left empty is dropped.
 *
 * @returns the episodes to recall and the ids of episodes that were changed or dropped
 */
export const scrubEpisodesToolGateRefusals = <
  E extends { readonly id: string; readonly content: string },
>(
  episodes: readonly E[],
): { readonly kept: E[]; readonly scrubbedIds: string[] } => {
  const kept: E[] = [];
  const scrubbedIds: string[] = [];
  for (const e of episodes) {
    const { text, removed } = stripToolGateRefusals(e.content);
    if (removed === 0) {
      kept.push(e);
      continue;
    }
    scrubbedIds.push(e.id);
    if (text.trim().length > 0) kept.push({ ...e, content: text });
  }
  return { kept, scrubbedIds };
};
