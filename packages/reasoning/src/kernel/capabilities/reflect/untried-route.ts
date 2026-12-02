/**
 * Untried route — a route the model named in its own words and has not tried:
 * an existing workspace file it never passed to a tool, or a callable tool it
 * never called. Read by the reactive observer when a tool is on a failure
 * streak and handed to the controller (`untriedRoute`), so the tool-failure
 * redirect points at that route before any early stop ends the run.
 *
 * H3 v0.20 HEAD (2026-12-02, cogito:8b rw-9, runs 01M8TMZ9BTN7EAEP3SSKD8ZY64
 * and 01M8TP4AA038DZ8VZ5526K544R): `file-read` on a URL failed twice with the
 * same call, the model's own text named `fallback-prices.json` as its fallback,
 * and the early stop ended the run at iteration 4 of 15 without pointing at it.
 *
 * Keyed on the failure class (a repeated failure plus a named, untried route),
 * never on a tool or file name: candidates come only from the model's text, a
 * file counts only when it exists under the active file root, and a tool only
 * when it is on the callable surface. Meta tools are excluded (their names are
 * ordinary words, e.g. "recall").
 */
import { contentText } from "@reactive-agents/core";
import type { KernelMessage } from "../../state/kernel-message.js";
import { META_TOOLS } from "../../state/kernel-constants.js";
import { nodeFileExists } from "../verify/file-truth.js";

/** Most path-like tokens checked on disk per evaluation (bounds the fs work). */
const MAX_PATH_CANDIDATES = 24;

/** A file-like token: a name with a 1-8 character extension, no URL scheme. */
const FILE_LIKE = /^[\w~./\\-]*[A-Za-z0-9_-]\.[A-Za-z][A-Za-z0-9]{0,7}$/;

/** Characters that wrap a path in prose or code (quotes, brackets, backticks, punctuation). */
const WRAPPERS = /^[\s"'`([{<]+|[\s"'`)\]}>.,;:!?]+$/g;

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The first untried route the model named, or undefined. Files come first
 * (a named resource is the more specific route), then tools.
 *
 * - Model text: every assistant message's text in the conversation, plus the
 *   model's thoughts (`thoughts`): a text-only reply the exit gate denied is
 *   recorded as a thought step, not kept in the conversation.
 * - Tried: every assistant tool call (its name, and its arguments as text).
 * - A file is untried when no call's arguments mention its basename.
 */
export function namedUntriedRoute(args: {
  readonly messages: readonly KernelMessage[];
  readonly thoughts?: readonly string[];
  readonly failingTool: string | undefined;
  readonly callableTools: readonly string[];
  readonly fileExists?: (path: string) => boolean;
}): string | undefined {
  const fileExists = args.fileExists ?? ((p: string) => nodeFileExists(p));
  const texts: string[] = (args.thoughts ?? []).filter((t) => t.trim().length > 0);
  const triedTools = new Set<string>();
  const triedArgs: string[] = [];
  for (const m of args.messages) {
    if (m.role !== "assistant") continue;
    const text = contentText(m.content);
    if (text.trim().length > 0) texts.push(text);
    for (const call of m.toolCalls ?? []) {
      triedTools.add(call.name);
      triedArgs.push(JSON.stringify(call.arguments ?? {}));
    }
  }
  if (texts.length === 0) return undefined;
  const said = texts.join("\n");
  const triedText = triedArgs.join("\n");

  const seen = new Set<string>();
  for (const raw of said.split(/\s+/)) {
    if (seen.size >= MAX_PATH_CANDIDATES) break;
    const token = raw.replace(WRAPPERS, "");
    if (token.length === 0 || token.length > 260 || token.includes("://") || !FILE_LIKE.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    if (triedText.includes(basename(token))) continue;
    if (fileExists(token)) return token;
  }

  for (const tool of args.callableTools) {
    if (tool === args.failingTool || triedTools.has(tool) || META_TOOLS.has(tool)) continue;
    if (new RegExp(`(^|[^\\w-])${escapeRegExp(tool)}($|[^\\w-])`).test(said)) return tool;
  }
  return undefined;
}
