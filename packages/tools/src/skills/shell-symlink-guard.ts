/**
 * Read-only shell symlink confinement. The lexical path guard
 * (./shell-path-guard.ts) never touches the disk, so `cat link` passes when
 * `link` sits inside the working directory and points outside it. This guard
 * runs after it, only for the read-only shell, and closes the two ways a
 * symlink reaches outside the allowed roots:
 *
 * 1. A path the command NAMES (operand, redirect input, `--opt=value`, a glob
 *    match) is resolved through symlinks with {@link realpathNearestSync}
 *    (chains, relative links, `link/../x`) and must land inside an allowed
 *    root. Paths the lexical guard already placed outside every root (`/dev/null`,
 *    scratch files, `gh api` endpoints) were judged there and are skipped.
 * 2. A flag that makes a program FOLLOW symlinks it meets while walking a
 *    tree is neutralised before the command runs, without walking the tree
 *    (a large repo or `node_modules` costs nothing):
 *    - `grep -R` / `--dereference-recursive` is rewritten to `-r` /
 *      `--recursive`, which skips symlinks met during the walk;
 *    - `diff -r` gets `--no-dereference`;
 *    - `rg -L/--follow`, `find -L/-follow`, `ls/du/stat/file -L` and
 *      `--dereference` are refused.
 *
 * Sync I/O (lstat/readlink/readdir), no Effect: it runs inside the pure-looking
 * input check, like `realpathSync` in ./shell-path-guard.ts.
 */
import { readdirSync } from "node:fs";
import * as path from "node:path";

import { isWithinRoot, realpathNearestSync } from "./file-root.js";
import { containingRoot, type AllowedRoot } from "./path-policy.js";
import { shellWords, splitCommandSegments } from "./shell-command-segments.js";

/** Outcome of {@link checkShellSymlinks}: the command to run, or the refusal. */
export type ShellSymlinkVerdict =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly error: string };

/** Per program: short-flag letters that take a value (the rest of the cluster is that value) and the follow letter. */
const FOLLOW_SHORT: Readonly<Record<string, { readonly valueFlags: string; readonly follow: string }>> = {
  rg: { valueFlags: "efgmABCjMtTEdr", follow: "L" },
  ls: { valueFlags: "wTI", follow: "L" },
  du: { valueFlags: "dBtX", follow: "L" },
  stat: { valueFlags: "c", follow: "L" },
  file: { valueFlags: "fFmeP", follow: "L" },
};
const FOLLOW_LONG: Readonly<Record<string, ReadonlySet<string>>> = {
  rg: new Set(["--follow"]),
  ls: new Set(["--dereference"]),
  du: new Set(["--dereference"]),
  stat: new Set(["--dereference"]),
  file: new Set(["--dereference"]),
};
const GREP_PROGRAMS: ReadonlySet<string> = new Set(["grep", "egrep", "fgrep"]);
const GREP_VALUE_FLAGS = "efmABCdD";
const COMMAND_PREFIX = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"]);

interface WordSpan {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
}

/** Whitespace-delimited words of one segment with their offsets (quotes and backslashes respected). */
function wordSpans(segment: string): WordSpan[] {
  const spans: WordSpan[] = [];
  let start = -1;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i <= segment.length; i++) {
    const ch = segment[i];
    const blank = ch === undefined || (quote === null && /\s/.test(ch));
    if (blank) {
      if (start !== -1) spans.push({ start, end: i, raw: segment.slice(start, i) });
      start = -1;
      continue;
    }
    if (start === -1) start = i;
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === "\\") i++;
    else if (ch === "'" || ch === '"') quote = ch;
  }
  return spans;
}

const isPlainFlag = (raw: string): boolean => /^-[^'"\\]*$/.test(raw);

/** Short-flag cluster letters up to (not including) the first value-taking letter. */
function clusterFlags(cluster: string, valueFlags: string): string {
  for (let i = 0; i < cluster.length; i++) if (valueFlags.includes(cluster[i]!)) return cluster.slice(0, i);
  return cluster;
}

type SegmentResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

const refusal = (program: string, flag: string): SegmentResult => ({
  ok: false,
  error: `Read-only shell: "${program} ${flag}" follows symlinks while it walks a tree and could read outside the working directory. Drop the flag (${program} does not follow symlinks without it) or name the files directly.`,
});

/** Neutralise (or refuse) the symlink-following flags of one command segment. */
function neutraliseSegment(segment: string): SegmentResult {
  const spans = wordSpans(segment);
  let idx = 0;
  while (idx < spans.length && (COMMAND_PREFIX.has(spans[idx]!.raw) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(spans[idx]!.raw))) idx++;
  const progSpan = spans[idx];
  if (progSpan === undefined) return { ok: true, text: segment };
  const program = (shellWords(progSpan.raw)[0] ?? "").split("/").pop() ?? "";
  const known = GREP_PROGRAMS.has(program) || program === "diff" || program === "find" || program in FOLLOW_SHORT;
  if (!known) return { ok: true, text: segment };

  const edits: Array<{ start: number; end: number; text: string }> = [];
  let skipNext = false;
  let recursiveDiff = false;
  for (let i = idx + 1; i < spans.length; i++) {
    const span = spans[i]!;
    const word = shellWords(span.raw)[0] ?? "";
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (word === "--") break;
    if (program === "find") {
      if (word === "-L" || word === "-follow") return refusal(program, word);
      continue;
    }
    if (!word.startsWith("-") || word === "-") continue;
    const long = word.startsWith("--");
    const plain = isPlainFlag(span.raw);
    if (GREP_PROGRAMS.has(program)) {
      if (long) {
        const name = word.split("=")[0]!;
        if (name === "--regexp" || name === "--file") skipNext = !word.includes("=");
        if (name.length >= 4 && "--dereference-recursive".startsWith(name)) {
          if (!plain) return refusal(program, word);
          edits.push({ start: span.start, end: span.start + name.length, text: "--recursive" });
        }
        continue;
      }
      const letters = clusterFlags(word.slice(1), GREP_VALUE_FLAGS);
      // `-e`/`-f` as the cluster's last letter: the next word is a pattern or file, not a flag.
      if (letters.length === word.length - 2 && /[ef]/.test(word[word.length - 1]!)) skipNext = true;
      if (letters.includes("R")) {
        if (!plain) return refusal(program, word);
        edits.push({ start: span.start, end: span.end, text: `-${letters.replace(/R/g, "r")}${word.slice(1 + letters.length)}` });
      }
      continue;
    }
    if (program === "diff") {
      if (long ? word.length >= 5 && "--recursive".startsWith(word) :word.slice(1).includes("r") || word.slice(1).includes("R")) recursiveDiff = true;
      continue;
    }
    const table = FOLLOW_SHORT[program]!;
    if (long) {
      if (FOLLOW_LONG[program]?.has(word.split("=")[0]!)) return refusal(program, word);
    } else if (clusterFlags(word.slice(1), table.valueFlags).includes(table.follow)) {
      return refusal(program, word);
    }
  }
  if (recursiveDiff) edits.push({ start: progSpan.end, end: progSpan.end, text: " --no-dereference" });
  let text = segment;
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  return { ok: true, text };
}

/** `-x`-style short value glued on (`-flink`) and `--opt=value` carry a path; positional words are paths themselves. */
function pathWordsOf(word: string): string[] {
  const parts = word.split(/[<>]+/).filter((p) => p !== "");
  const out: string[] = [];
  for (const part of parts) {
    if (!part.startsWith("-") || part === "-") {
      out.push(part);
      continue;
    }
    const eq = part.indexOf("=");
    if (eq !== -1) out.push(part.slice(eq + 1));
    else if (!part.startsWith("--") && part.length > 2) out.push(part.slice(2));
  }
  return out.filter((p) => p !== "");
}

const GLOB_CHARS = /[*?[]/;

/** Regex for one glob path component, or `null` when it is not a usable pattern. */
function globComponent(pattern: string): RegExp | null {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") source += "[^/]*";
    else if (ch === "?") source += "[^/]";
    else if (ch === "[") {
      const close = pattern.indexOf("]", i + 2);
      if (close === -1) source += "\\[";
      else {
        const body = pattern.slice(i + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\");
        source += `[${body}]`;
        i = close;
      }
    } else source += ch.replace(/[.+^${}()|\\\]]/g, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}

/** Every concrete path a word can name: the word itself, or its glob matches (dotfiles only for a leading `.`). */
function expandWord(word: string, base: string, depth = 0): string[] {
  if (!GLOB_CHARS.test(word) || depth > 16) return [word];
  const parts = word.split("/");
  const at = parts.findIndex((p) => GLOB_CHARS.test(p));
  const prefix = parts.slice(0, at).join("/");
  const dirRaw = word.startsWith("/") && prefix === "" ? "/" : prefix === "" ? "." : prefix;
  const pattern = globComponent(parts[at]!);
  if (pattern === null) return [word];
  let names: string[];
  try {
    names = readdirSync(realpathNearestSync(dirRaw, base));
  } catch {
    return [word];
  }
  const rest = parts.slice(at + 1);
  const out: string[] = [];
  for (const name of names) {
    if (name.startsWith(".") && !parts[at]!.startsWith(".")) continue;
    if (!pattern.test(name)) continue;
    const joined = [...(prefix === "" && !word.startsWith("/") ? [] : [prefix]), name, ...rest].join("/");
    out.push(...expandWord(joined, base, depth + 1));
  }
  return out;
}

/**
 * Check `command` (already through the lexical path guard) for symlink
 * escapes and return the command to run, or the refusal.
 */
export function checkShellSymlinks(
  command: string,
  sandboxDir: string,
  roots: ReadonlyArray<AllowedRoot>,
): ShellSymlinkVerdict {
  let run = command;
  for (const segment of splitCommandSegments(command)) {
    const result = neutraliseSegment(segment);
    if (!result.ok) return result;
    if (result.text === segment) continue;
    if (!run.includes(segment)) return { ok: false, error: "Read-only shell: the command could not be checked for symlinks. Simplify it." };
    run = run.split(segment).join(result.text);
  }

  const realRoots = roots.map((r) => realpathNearestSync(r.path));
  for (const segment of splitCommandSegments(run)) {
    for (const word of shellWords(segment)) {
      for (const candidate of pathWordsOf(word)) {
        for (const concrete of expandWord(candidate, sandboxDir)) {
          const lexical = path.resolve(sandboxDir, concrete);
          if (containingRoot(roots, lexical) === undefined) continue;
          const real = realpathNearestSync(concrete, sandboxDir);
          if (!realRoots.some((root) => isWithinRoot(root, real))) {
            return {
              ok: false,
              error: `Read-only shell: "${concrete}" is a symlink (or sits behind one) that leads to ${real}, outside the sandbox (${sandboxDir}). Symlinks that leave the allowed roots are not followed.`,
            };
          }
        }
      }
    }
  }
  return { ok: true, command: run };
}
