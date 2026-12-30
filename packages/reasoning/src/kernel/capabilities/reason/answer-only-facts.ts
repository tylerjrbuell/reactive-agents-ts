/**
 * Deterministic input-reading facts: which files and prose inputs the task
 * names that no tool call has covered yet. Used by `input-prefetch.ts`.
 */
import { deriveDeliverablePaths } from "../verify/derive-conditions.js";

// Path segments may lead with a dot (`.bench-run-1-ab/`, `~/.config/`, `./.env.local`): zoo-live 2026-11-18.
const FILE_TOKEN =
  /(?:^|[\s"'`(,])((?:(?:~|\.{0,2})\/)?\.?[\w-]+(?:[/.]\.?[\w-]+)*\.[A-Za-z][A-Za-z0-9]{0,4})(?=$|[\s"'`),;:!?]|\.(?:\s|$))/g;

/** Any whitespace-delimited token that looks like a file: a path with an extension, or a common data/code extension. */
const LOOSE_FILE_TOKEN =
  /(?:^|[\s"'`(,])([^\s"'`(),;]*\/[^\s"'`(),;]*\.[A-Za-z][A-Za-z0-9]{0,4}|[^\s"'`(),;/]+\.(?:json|jsonl|csv|tsv|txt|md|ts|tsx|js|py|ya?ml|toml|log|html|xml|pdf|sql|env))(?=$|[\s"'`),;:!?]|\.(?:\s|$))/gi;

/**
 * Fail-closed check: true when every file-looking token the task names (and
 * does not write) is also matched by {@link unreadNamedInputs}' extractor. A
 * task that names files the extractor cannot read must not be taken as "all
 * inputs read" (zoo-live 2026-11-18: zero tokens extracted read as nothing unread).
 */
export function namedInputsExtractable(task: string): boolean {
  const written = new Set(deriveDeliverablePaths(task).map((p) => p.replace(/^\.\//, "")));
  const strict = new Set<string>();
  for (const m of task.matchAll(FILE_TOKEN)) strict.add((m[1] ?? "").replace(/^\.\//, ""));
  for (const m of task.matchAll(LOOSE_FILE_TOKEN)) {
    const token = (m[1] ?? "").replace(/^\.\//, "");
    if (token.length === 0 || written.has(token) || strict.has(token)) continue;
    return false;
  }
  return true;
}

/**
 * Files the task names that no tool call has touched yet. A file the task asks
 * to WRITE is a deliverable (the contract tracks it), not an input to read.
 * Deterministic.
 */
export function unreadNamedInputs(
  task: string,
  steps: readonly { readonly type: string; readonly content: string }[],
): readonly string[] {
  const written = new Set(deriveDeliverablePaths(task).map((p) => p.replace(/^\.\//, "")));
  const touched = steps.filter((s) => s.type === "action" || s.type === "observation").map((s) => s.content);
  const out = new Set<string>();
  for (const m of task.matchAll(FILE_TOKEN)) {
    const path = (m[1] ?? "").replace(/^\.\//, "");
    if (path.length === 0 || written.has(path)) continue;
    const base = path.split("/").pop() ?? path;
    if (!touched.some((c) => c.includes(base))) out.add(path);
  }
  return [...out];
}

/** A read-type verb and the object phrase it governs, up to the clause end. */
const READ_CLAUSE =
  /\b(?:read|open|load|fetch|review|inspect|gather|retrieve|look\s+at)\s+([^.;:\n]*?)(?=,?\s+(?:and\s+then|then|after|before|so|to)\b|[.;:\n]|$)/gi;
/** A counted object starts with a determiner or ordinal ("the first report"), so a second VERB phrase is not one. */
const COUNTED_OBJECT = /^(?:the|a|an|my|our|each|both|this|that|first|second|third|fourth|fifth|\d+)\b/i;

/**
 * Inputs the task names in PROSE ("read the first report and the second report")
 * that no tool call has covered yet: the coordinated objects of a read verb,
 * minus the tool calls made so far. Deterministic; a task with fewer than two
 * counted objects reports 0.
 */
export function unreadProseInputs(task: string, steps: readonly { readonly type: string }[]): number {
  let wanted = 0;
  for (const m of task.matchAll(READ_CLAUSE)) {
    const parts = (m[1] ?? "").split(/\s*(?:,|\band\b)\s*/).filter((p) => p.trim().length > 0);
    if (parts.length >= 2 && parts.every((p) => COUNTED_OBJECT.test(p.trim()))) wanted = Math.max(wanted, parts.length);
  }
  return Math.max(0, wanted - steps.filter((s) => s.type === "action").length);
}
