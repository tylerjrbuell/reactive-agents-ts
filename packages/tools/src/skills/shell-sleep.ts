/**
 * Literal `sleep` duration parsing shared by the shell effect classifier
 * (`shell-command-effect.ts`) and upfront input policy (`shell-input-denial.ts`).
 *
 * Pure and leaf-only (depends only on `shell-command-segments.ts`).
 */
import { shellWords, splitCommandSegments } from "./shell-command-segments.js";

/** Maximum literal `sleep` duration (seconds) classified as read-only pacing. */
export const MAX_READ_ONLY_SLEEP_SECONDS = 10;

const SLEEP_DURATION_RE = /^(\d+(?:\.\d+)?|\.\d+)([smhd])?$/;
const UNIT_SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86400 };
const CONTROL_PREFIXES: ReadonlySet<string> = new Set([
  "if", "then", "else", "elif", "do", "while", "until", "!", "{",
]);

/**
 * Parse GNU/POSIX literal `sleep` operands (e.g. `["2"]`, `["0.5s"]`, `["2", "3"]`)
 * into total seconds. Returns `null` when operands are empty, contain flags,
 * variables (`$DELAY`), negative numbers, or non-literal tokens.
 */
export function parseLiteralSleepSeconds(args: readonly string[]): number | null {
  if (args.length === 0) return null;
  let total = 0;
  for (const arg of args) {
    const m = SLEEP_DURATION_RE.exec(arg);
    if (m === null) return null;
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    const mult = UNIT_SECONDS[m[2] ?? "s"] ?? 1;
    total += value * mult;
  }
  return Number.isFinite(total) ? total : null;
}

/**
 * Inspect every command segment for a literal `sleep <duration>` whose duration
 * exceeds `timeoutMs`. Returns the offending duration in seconds, or `null` if
 * no segment has a literal sleep exceeding the timeout.
 */
export function findExcessiveLiteralSleep(command: string, timeoutMs: number): number | null {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  const timeoutSec = timeoutMs / 1000;
  for (const seg of splitCommandSegments(command)) {
    const words = shellWords(seg.trim());
    let i = 0;
    while (i < words.length && CONTROL_PREFIXES.has(words[i]!)) i++;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++;
    const cmd = words[i];
    if (cmd === undefined) continue;
    const base = cmd.includes("/") ? cmd.split("/").pop()! : cmd;
    if (base !== "sleep") continue;
    const secs = parseLiteralSleepSeconds(words.slice(i + 1));
    if (secs !== null && secs > timeoutSec) return secs;
  }
  return null;
}
