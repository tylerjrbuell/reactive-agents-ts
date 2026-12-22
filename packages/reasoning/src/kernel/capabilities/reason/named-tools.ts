/**
 * Reason capability: the tools a task names outright.
 *
 * A task that says "list the files using list-directory" has told the harness
 * which tool it wants. Lazy disclosure and classification pruning decide
 * visibility from relevance scores, so a named tool could still be hidden on
 * iteration 0 (a 9B model then answered "no such tool exists"). The tool
 * surface pins every PERMITTED tool this module returns, the way it pins owed
 * tools. Pure, deterministic, zero tokens; it never widens permission (the
 * surface applies the deny-list and a non-empty allowlist).
 *
 * A name matches as a whole token: its hyphen/underscore variant counts
 * (`list-directory` / `list_directory`), the short form after a server prefix
 * (`notion/notion-create-pages` -> `notion-create-pages`) counts when exactly
 * one tool ends with it and it is a compound identifier, and text inside a
 * path, URL or longer hyphen/slash-joined token never counts.
 */
import type { ToolSchema } from "../attend/tool-formatting.js";

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A whole-token matcher for `name`; `-` and `_` are interchangeable. */
const tokenRe = (name: string): RegExp =>
  new RegExp(`(?<![\\w/.:@-])${escapeRe(name).replace(/[-_]/g, "[-_]")}(?![\\w-]|/|\\.\\w)`, "i");

/** The surface-tool names `task` names, in catalog order. */
export function toolsNamedInTask(task: string | undefined, tools: readonly ToolSchema[]): readonly string[] {
  if (task === undefined || task.trim() === "" || tools.length === 0) return [];
  const names = tools.map((t) => t.name);
  const suffixOf = (n: string): string => n.slice(n.lastIndexOf("/") + 1);
  return names.filter((name) => {
    if (tokenRe(name).test(task)) return true;
    const short = suffixOf(name);
    if (short === name || !/[-_]/.test(short)) return false;
    const owners = names.filter((n) => n === short || n.endsWith(`/${short}`));
    return owners.length === 1 && tokenRe(short).test(task);
  });
}
