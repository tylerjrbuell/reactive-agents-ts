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
 * Pure — no Effect, no state. Deterministic (Golden Rule 5).
 */

/** Words per shingle. Long enough that ordinary phrasing rarely repeats. */
const SHINGLE_WORDS = 8;

/** Answers shorter than this are never judged degenerate. */
const MIN_WORDS = 300;

/** Repeated-shingle share at or above which the text is a generation loop. */
const DEGENERATE_SHARE = 0.9;

export interface DegenerateRepetitionResult {
  readonly degenerate: boolean;
  /** Share of shingles seen earlier in the text, 0..1. */
  readonly repeatedShare: number;
  readonly reason: string;
}

/** Returns degenerate=true when the text is dominated by verbatim repetition. */
export function detectDegenerateRepetition(text: string): DegenerateRepetitionResult {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  if (words.length < MIN_WORDS) {
    return { degenerate: false, repeatedShare: 0, reason: "too short to judge" };
  }
  const total = words.length - SHINGLE_WORDS + 1;
  const seen = new Set<string>();
  let repeated = 0;
  for (let i = 0; i < total; i++) {
    const shingle = words.slice(i, i + SHINGLE_WORDS).join(" ");
    if (seen.has(shingle)) repeated++;
    else seen.add(shingle);
  }
  const repeatedShare = repeated / total;
  const degenerate = repeatedShare >= DEGENERATE_SHARE;
  return {
    degenerate,
    repeatedShare,
    reason: degenerate
      ? `output is degenerate repetition (${Math.round(repeatedShare * 100)}% of the text repeats earlier text verbatim) — a generation loop, not an answer`
      : "no degenerate repetition",
  };
}
