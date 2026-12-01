/**
 * degenerate-repetition.ts — Always-on structural check for a final answer
 * that is one block of text repeated over and over (a generation loop), not a
 * deliverable.
 *
 * N4 (coding spike 2026-11-30, trace 01M8QKF4925NV5QTXJV377ZDMW): after a
 * `max_tokens` stop, qwen2.5-coder:7b's follow-up produced 13,521 tokens of one
 * file-read + file-write block repeated ~70 times. It passed every verifier
 * check and shipped as a 46 KB "successful" answer.
 *
 * Measure: the share of 8-word shingles that already appeared earlier in the
 * text. A loop of period P words over N words scores about 1 - P/N. Calibrated
 * 2026-11-30 against every tracked text file in this repo (5,497 files of
 * >= 300 words): code, docs and prose top out at 0.39; machine-written bench
 * JSON dumps (repeated keys, varying values) at 0.86. The spike answer scores
 * 0.97. The threshold sits above all of them, and answers under
 * {@link MIN_WORDS} are never judged.
 *
 * Tail window (N4b, audit 2026-12-01-n4-repetition-veto-false-reject): a reply
 * that opens with real text and then loops to the end dilutes the whole-text
 * share (recorded shipped loops 01M6HTJEEGKHFT4KWCAJMCVCP9 at 0.897 and
 * 01M6Y4DHEZ1SNHVF6RQ0DR04VH at 0.786). So the last {@link TAIL_WORDS} words are
 * scored on their own, against the same threshold; either score crossing it
 * makes the reply degenerate. A loop of period P fills the window at 1 - P/1000,
 * so loops of up to ~100 words per period cross 0.9. Calibrated 2026-11-30:
 * tail scores of the three recorded loops are 0.931 / 0.950 / 0.993; the highest
 * legitimate tail is 0.397 over 865 recorded final answers and 0.766 over 6,537
 * tracked repo text files (a bench JSON dump). Replies of at most TAIL_WORDS
 * words have tail == whole text, so their verdict is unchanged.
 *
 * Pure — no Effect, no state. Deterministic (Golden Rule 5).
 */

/** Words per shingle. Long enough that ordinary phrasing rarely repeats. */
const SHINGLE_WORDS = 8;

/** Answers shorter than this are never judged degenerate. */
const MIN_WORDS = 300;

/** Words at the end of the reply scored on their own (the tail window). */
const TAIL_WORDS = 1000;

/** Repeated-shingle share at or above which the text is a generation loop. */
const DEGENERATE_SHARE = 0.9;

export interface DegenerateRepetitionResult {
  readonly degenerate: boolean;
  /** Share of shingles seen earlier in the text, 0..1. */
  readonly repeatedShare: number;
  /** Same share over the last {@link TAIL_WORDS} words only, 0..1. */
  readonly tailRepeatedShare: number;
  readonly reason: string;
}

/** Share of {@link SHINGLE_WORDS}-word shingles that already appeared earlier in `words`. */
function repeatedShingleShare(words: readonly string[]): number {
  const total = words.length - SHINGLE_WORDS + 1;
  if (total <= 0) return 0;
  const seen = new Set<string>();
  let repeated = 0;
  for (let i = 0; i < total; i++) {
    const shingle = words.slice(i, i + SHINGLE_WORDS).join(" ");
    if (seen.has(shingle)) repeated++;
    else seen.add(shingle);
  }
  return repeated / total;
}

/**
 * Returns degenerate=true when the text, or its last {@link TAIL_WORDS} words,
 * is dominated by verbatim repetition.
 */
export function detectDegenerateRepetition(text: string): DegenerateRepetitionResult {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  if (words.length < MIN_WORDS) {
    return { degenerate: false, repeatedShare: 0, tailRepeatedShare: 0, reason: "too short to judge" };
  }
  const repeatedShare = repeatedShingleShare(words);
  const tailRepeatedShare = words.length > TAIL_WORDS ? repeatedShingleShare(words.slice(-TAIL_WORDS)) : repeatedShare;
  const wholeLoops = repeatedShare >= DEGENERATE_SHARE;
  const tailLoops = tailRepeatedShare >= DEGENERATE_SHARE;
  const degenerate = wholeLoops || tailLoops;
  return {
    degenerate,
    repeatedShare,
    tailRepeatedShare,
    reason: !degenerate
      ? "no degenerate repetition"
      : wholeLoops
        ? `output is degenerate repetition (${Math.round(repeatedShare * 100)}% of the text repeats earlier text verbatim) — a generation loop, not an answer`
        : `output ends in degenerate repetition (${Math.round(tailRepeatedShare * 100)}% of its last ${TAIL_WORDS} words repeat earlier text verbatim) — a generation loop, not an answer`,
  };
}
