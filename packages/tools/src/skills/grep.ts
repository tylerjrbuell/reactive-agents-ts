import { Effect } from "effect";
import { errorMessage } from "@reactive-agents/core";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { ToolDefinition } from "../types.js";
import { ToolExecutionError, toToolError } from "../errors.js";
import { isRealpathWithinRoot, isSecretPathReal, isWithinRoot } from "./file-root.js";
import { checkPathAccess, currentPathScope, rootsAdvice } from "./path-policy.js";

// Directories no grep should ever descend into by default — build output,
// dependency trees, and VCS internals are noise for a content search and can
// be enormous (node_modules alone routinely dwarfs the rest of a repo).
const DEFAULT_EXCLUDE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", ".cache",
]);

/** Hard ceiling on files scanned regardless of `maxMatches` — defense against
 * a pathological tree (e.g. an accidentally-broad glob over a huge repo)
 * turning one tool call into a multi-minute filesystem walk. */
const MAX_FILES_SCANNED = 5_000;

/** Files above this size are skipped — almost certainly binary or a lockfile,
 * neither of which a line-oriented text search should read. */
const MAX_FILE_BYTES = 2_000_000;

function isExcludedPath(rel: string): boolean {
  return rel.split(path.sep).some((seg) => DEFAULT_EXCLUDE_DIRS.has(seg));
}

export const grepTool: ToolDefinition = {
  name: "grep",
  description:
    "Search file CONTENTS for a regex pattern across many files in one call — the tool to reach " +
    "for instead of reading files one at a time to find where something is defined, used, or " +
    "mentioned. Scoped to a directory and an optional glob file filter. " +
    "Skips node_modules/.git/dist/build/coverage automatically. " +
    "Returns matched lines grouped by file, capped at maxMatches.",
  parameters: [
    {
      name: "pattern",
      type: "string",
      description:
        "JavaScript regex pattern to search for. An invalid regex, or one with metacharacters " +
        "that matches nothing, is searched as a literal string instead (the result notes it). " +
        "Examples: 'function\\\\s+handleClick', 'TODO', 'export (const|function) grepTool'.",
      required: true,
    },
    {
      name: "path",
      type: "string",
      description: "Directory to search, relative to the working root. Default: '.' (the whole root).",
      required: false,
      default: ".",
    },
    {
      name: "glob",
      type: "string",
      description:
        "Glob filter for which files to search, e.g. '**/*.ts', 'src/**/*.{ts,tsx}', '*.md'. " +
        "Default: '**/*' (all non-excluded files).",
      required: false,
      default: "**/*",
    },
    {
      name: "caseSensitive",
      type: "boolean",
      description: "Case-sensitive match. Default: false.",
      required: false,
      default: false,
    },
    {
      name: "maxMatches",
      type: "number",
      description: "Maximum matched lines to return before truncating. Default: 200.",
      required: false,
      default: 200,
    },
  ],
  returnType:
    "{ matches: { file: string, line: number, text: string }[], totalMatches: number, filesScanned: number, truncated: boolean, note?: string }",
  category: "file",
  riskLevel: "low",
  timeoutMs: 15_000,
  requiresApproval: false,
  mutatesExternalState: false,
  source: "builtin",
  // Read-only — never produces a durable artifact.
  produces: "none",
};

export const grepHandler = (
  args: Record<string, unknown>,
): Effect.Effect<unknown, ToolExecutionError> =>
  // The run's roots, read on the fiber before any await (path-policy.ts PathScope).
  Effect.flatMap(currentPathScope, (scope) => Effect.tryPromise({
    try: async () => {
      const patternStr = args.pattern as string;
      if (!patternStr || typeof patternStr !== "string") {
        throw new Error("pattern parameter must be a non-empty string");
      }
      const scopePath = typeof args.path === "string" && args.path.length > 0 ? args.path : ".";
      const globPattern = typeof args.glob === "string" && args.glob.length > 0 ? args.glob : "**/*";
      const caseSensitive = args.caseSensitive === true;
      const maxMatches =
        typeof args.maxMatches === "number" && args.maxMatches > 0
          ? Math.floor(args.maxMatches)
          : 200;

      // Security: same sandbox confinement as file-read/file-write — a relative
      // scope resolves against (and is confined to) the active file root.
      const primary = scope.fileRoot;
      // Policy (./path-policy.ts): the root plus any additional roots; `~` = home.
      // Separator-aware (a sibling `/work-secret` is not inside `/work`) and
      // symlink-aware (a link leaving the roots is refused).
      const roots = scope.roots;
      const decision = await checkPathAccess(scopePath, "read", roots);
      const resolvedScope = decision.path;
      // The glob is matched under the scope; it must not climb out of it or name an absolute path.
      const escape = !decision.ok
        ? decision.reason === "secret"
          ? `${scopePath} is a credential path and is not searched`
          : `${scopePath} resolves to ${resolvedScope}${decision.homeExpanded ? " (~ is the user's home directory)" : ""} outside of ${primary}` +
            `${roots.length > 1 ? " and the additional roots" : ""}. ${rootsAdvice(roots)}`
        : path.isAbsolute(globPattern) || globPattern.split(/[\\/]+/).includes("..")
          ? `glob "${globPattern}" must stay inside the search path (no ".." segments, no absolute paths)`
          : null;
      if (escape !== null || !decision.ok) throw new Error(`Path traversal detected: ${escape}`);
      // Hits are shown relative to the primary root (as before); under another root, absolute.
      const allowedBase = decision.root.path;
      const display = isWithinRoot(primary, resolvedScope) ? primary : undefined;

      const flags = caseSensitive ? "" : "i";
      const scan = (regex: RegExp) =>
        scanFiles(regex, { resolvedScope, globPattern, allowedBase, display, maxMatches });

      // Heal 1: a pattern that does not compile as a regex (`foo(`) is searched
      // as a literal, and the result says so.
      let regex: RegExp;
      try {
        regex = new RegExp(patternStr, flags);
      } catch (e) {
        const reason = errorMessage(e);
        return {
          ...(await scan(literalRegex(patternStr, flags))),
          note: `pattern is not a valid regex (${reason}); it was searched as a literal string`,
        };
      }

      // Heal 2: a pattern with regex metacharacters that matches nothing
      // (`a.b(c)` meant literally) is retried once as a literal.
      const first = await scan(regex);
      if (first.totalMatches === 0 && REGEX_META.test(patternStr)) {
        const literal = await scan(literalRegex(patternStr, flags));
        if (literal.totalMatches > 0) {
          return {
            ...literal,
            note: "the pattern matched nothing as a regex; these are its matches as a literal string",
          };
        }
      }
      return first;
    },
    catch: toToolError("grep", "Grep search"),
  }));

/** Regex metacharacters: a pattern containing one may have been meant literally. */
const REGEX_META = /[.*+?^${}()|[\]\\]/;

/** A regex matching `text` literally. */
function literalRegex(text: string, flags: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
}

interface ScanScope {
  readonly resolvedScope: string;
  readonly globPattern: string;
  readonly allowedBase: string;
  /** Hits are shown relative to this; `undefined` = absolute paths. */
  readonly display: string | undefined;
  readonly maxMatches: number;
}

interface ScanResult {
  readonly matches: { file: string; line: number; text: string }[];
  readonly totalMatches: number;
  readonly filesScanned: number;
  readonly truncated: boolean;
}

/** Scan the files under `resolvedScope` matching `globPattern` for `regex`. */
async function scanFiles(
  regex: RegExp,
  { resolvedScope, globPattern, allowedBase, display, maxMatches }: ScanScope,
): Promise<ScanResult> {
  const glob = new Bun.Glob(globPattern);
  const matches: { file: string; line: number; text: string }[] = [];
  let filesScanned = 0;
  let truncated = false;

  outer: for await (const rel of glob.scan({ cwd: resolvedScope, onlyFiles: true, dot: false })) {
    if (isExcludedPath(rel)) continue;
    if (filesScanned >= MAX_FILES_SCANNED) {
      truncated = true;
      break;
    }
    filesScanned++;

    const abs = path.join(resolvedScope, rel);
    // A symlink inside the root may point outside it: skip such hits.
    if (!(await isRealpathWithinRoot(allowedBase, abs))) continue;
    if (await isSecretPathReal(allowedBase, abs)) continue; // credential files are never searched
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(abs);
    } catch {
      continue;
    }
    if (stat.size > MAX_FILE_BYTES) continue;

    let content: string;
    try {
      content = await fs.readFile(abs, "utf-8");
    } catch {
      continue; // binary or unreadable — skip rather than fail the whole search
    }

    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!regex.test(lines[i])) continue;
      matches.push({
        file: display === undefined ? abs : path.relative(display, abs),
        line: i + 1,
        text: lines[i].trim().slice(0, 300),
      });
      if (matches.length >= maxMatches) {
        truncated = true;
        break outer;
      }
    }
  }

  return {
    matches,
    totalMatches: matches.length,
    filesScanned,
    truncated,
  };
}
