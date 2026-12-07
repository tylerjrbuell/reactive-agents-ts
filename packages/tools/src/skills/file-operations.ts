import { Effect } from "effect";
import { errorMessage } from "@reactive-agents/core";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { ToolDefinition } from "../types.js";
import { ToolExecutionError, toToolError } from "../errors.js";
import {
  capturePathScope,
  checkPathAccess,
  currentPathScope,
  readOnlyRefusal,
  rootsAdvice,
  type PathIntent,
  type PathScope,
} from "./path-policy.js";
import { ROOT_ONLY_ABSOLUTE_RULE } from "./root-advertisement.js";
import { JSON_FILE_EXTENSIONS } from "../healing/json-repair.js";
import {
  DIRECTORY_READ_NOTE,
  decodeFileText,
  readDirectoryListing,
  stripRepeatedRootPrefix,
} from "./file-read-heals.js";
import { existingSuffixUnder, healRootedPath } from "./file-path-heal.js";
import { numberLines, parseReadRange, serveRange, splitLines, wantsLineNumbers } from "./file-read-range.js";

// ─── File-root sandbox ──────────────────────────────────────────────────────
// file-read / file-write resolve RELATIVE paths against — and confine them to —
// the active file root. Default (no root set) is `process.cwd()`. Root carriers
// (ALS + run slot) and why both exist: see ./file-root.ts.
export { withFileRoot, getFileRoot } from "./file-root.js";

// ─── Corrective traversal guard ─────────────────────────────────────────────
// Small local tool-callers routinely invent ABSOLUTE paths ("/home/user/
// logs.txt", "/app/logs.txt") for a file that exists right under the working
// root as "./logs.txt" (issue #201: granite4 burned 2-4 rejected calls per
// run this way, one rep needing 8 iterations to recover). The guard's job is
// unchanged — the call is still refused — but a bare rejection makes the
// model guess again from nothing. The error is corrective instead: it names
// the root, states the relative-path rule, and when a suffix of the rejected
// path actually exists under the root, names that path outright, so the next
// call can be the right one.

// existingSuffixUnder + the read-path heal live in ./file-path-heal.ts.

/**
 * Resolve `filePath` against the active file root and confine it there.
 * Returns the resolved absolute path, or throws a CORRECTIVE traversal error:
 * the rejection names the working root, restates the relative-path rule, and
 * points at the existing in-root path when one matches a suffix of the
 * rejected path. Exported for the corrective-guard tests.
 *
 * Handlers pass the `scope` they resolved on entry ({@link currentPathScope}):
 * the default reads it here, which is only right before the caller's first await.
 */
export async function confinePath(
  filePath: string,
  intent: PathIntent = "write",
  scope: PathScope = capturePathScope(),
): Promise<string> {
  // Policy (./path-policy.ts): the root plus any additional roots; `~` = home.
  const { fileRoot: allowedBase, roots } = scope;
  const decision = await checkPathAccess(filePath, intent, roots);
  if (decision.ok) return decision.path;
  const { reason, path: resolved, homeExpanded } = decision;
  const lexicallyInside = reason !== "outside";
  const suggestion = lexicallyInside ? undefined : await existingSuffixUnder(allowedBase, filePath);
  const basename = path.basename(filePath) || "output.txt";
  const correction = lexicallyInside
    ? "Use a path that does not cross a symbolic link leaving the root."
    : suggestion !== undefined
      ? `"${suggestion}" exists under the root — retry with that exact path.`
      : `Use a relative path instead, e.g. "./${basename}".`;
  const where = lexicallyInside ? "through a symbolic link to a location" : `to ${resolved}${homeExpanded ? " (~ is the user's home directory)" : ""},`;
  throw new Error(reason === "read-only"
    ? readOnlyRefusal(filePath, resolved, decision.root ?? roots[0]!, roots)
    : reason === "secret"
    ? `Access denied: ${filePath} is a credential path (.env, .ssh, .cortex, secret.key, provider-keys.json, ...) ` +
      `and file tools do not read or write these.`
    : `Path traversal detected: ${filePath} resolves ${where} outside the ` +
      `working root ${allowedBase}${roots.length > 1 ? " and the additional roots" : ""}. Relative paths resolve relative to the working root; ` +
      `an absolute path must be inside an allowed root. ${correction} ${rootsAdvice(roots)}`,
  );
}

/**
 * The path rule {@link confinePath} enforces, in model-facing words. Shared
 * by every path-taking file tool so the docs cannot drift from the guard:
 * relative paths resolve against the root; an absolute path passes only when
 * it is inside the root. The root is per run, so it is not named here — the
 * handlers' errors name it. Pinned against the real handler in
 * `tests/builtin-description-truth.test.ts`.
 */
const PATH_RULE =
  "Relative paths resolve against the working root. " +
  // With additional roots, ./root-advertisement.ts rewrites this sentence to name them.
  ROOT_ONLY_ABSOLUTE_RULE +
  "Do not strip the leading '/' from an absolute path: that turns it into a path relative to the root. ";

export const fileReadTool: ToolDefinition = {
  name: "file-read",
  description:
    "Read a file and return its text, one numbered line per line (line number, tab, text). " +
    "Use this to read existing files or to verify what was written, and cite these line numbers when you refer to a line. " +
    "The numbers are display only: they are not part of the file, so never include them in file-edit's old_string or in file-write content. " +
    "Pass offset (first line, counted from 1) and limit (how many lines) to read one range of a large file; " +
    "a range result reports startLine, endLine, totalLines, and nextOffset when the file continues. " +
    "Pass lineNumbers: false for the raw text. " +
    "Fails with an error if the file does not exist. " +
    "A directory path returns its listing instead.",
  parameters: [
    {
      name: "path",
      type: "string",
      description:
        "Path to the file to read. " + PATH_RULE +
        "Examples: './output.txt', './data/report.md', './results/data.json'.",
      required: true,
    },
    {
      name: "encoding",
      type: "string",
      description:
        "Text encoding of the file. Default: 'utf-8'. Only change this for non-UTF-8 files.",
      required: false,
      default: "utf-8",
    },
    {
      name: "offset",
      type: "number",
      description: "First line to read, counted from 1. Omit to start at the top.",
      required: false,
    },
    {
      name: "limit",
      type: "number",
      description: "Number of lines to read from offset. Omit to read to the end of the file.",
      required: false,
    },
    {
      name: "lineNumbers",
      type: "boolean",
      description: "Prefix each line with its line number. Default: true. Pass false for the raw text.",
      required: false,
      default: true,
    },
  ],
  returnType:
    "string — the file's numbered lines; with offset/limit an object { content, startLine, endLine, totalLines, continues, nextOffset? }",
  category: "file",
  riskLevel: "medium",
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "builtin",
  mutatesExternalState: false,
  // Read-only — never produces a durable artifact (audit 01-F1 / C2).
  produces: "none",
  // Sprint 3.4 Scaffold 1 — file-read reads ONE file per call. When a task
  // mentions multiple files, the classifier should multiply minCalls.
  cardinality: "per-entity",
};

export const fileReadHandler = (
  args: Record<string, unknown>,
): Effect.Effect<unknown, ToolExecutionError> =>
  // The run's roots, read on the fiber before any await (see PathScope).
  Effect.flatMap(currentPathScope, (scope) => Effect.tryPromise({
    try: async () => {
      const filePath = args.path as string;

      if (!filePath || typeof filePath !== "string") {
        throw new Error("path parameter must be a non-empty string");
      }

      // Security: resolve RELATIVE paths against the active file root (default
      // process.cwd(); the bench/sandbox sets a temp dir via withFileRoot) and
      // confine the result to it. The rejection is corrective — see confinePath.
      const range = parseReadRange(args);
      const numbered = wantsLineNumbers(args.lineNumbers);
      const root = scope.fileRoot;
      const notes: string[] = [];
      let resolved: string;
      try {
        resolved = await confinePath(filePath, "read", scope);
      } catch (refusal) {
        // Foreign root (./file-path-heal.ts): heal only a path that exists
        // nowhere itself but has a suffix under the root; else refuse as before.
        const healed = await healRootedPath(root, filePath);
        if (healed === undefined) throw refusal;
        resolved = healed.path;
        notes.push(healed.note);
      }

      // Trap heals (./file-read-heals.ts): a path repeating the end of the
      // root is read with the repeat stripped; a directory returns its listing.
      let stat = await fs.stat(resolved).catch(() => undefined);
      if (stat === undefined && notes.length === 0) {
        // Doubled root given as an absolute path inside the root.
        const healed = await healRootedPath(root, filePath);
        if (healed !== undefined) {
          resolved = healed.path;
          stat = await fs.stat(resolved).catch(() => undefined);
          notes.push(healed.note);
        }
      }
      const stripped = stat === undefined ? stripRepeatedRootPrefix(root, filePath) : undefined;
      if (stripped !== undefined) {
        const retry = await confinePath(stripped, "read", scope);
        const retryStat = await fs.stat(retry).catch(() => undefined);
        if (retryStat !== undefined) {
          resolved = retry;
          stat = retryStat;
          notes.push(`"${filePath}" repeats the end of the working root (${root}); read "${stripped}" instead`);
        }
      }
      if (stat?.isDirectory() === true) {
        const entries = await readDirectoryListing(resolved);
        return { note: [DIRECTORY_READ_NOTE, ...notes].join("; "), root, path: resolved, entries };
      }

      // A missing file is not a transient fault. Retrying ENOENT only burned
      // 300ms of backoff before returning the same answer; retry the faults
      // that can actually change (EBUSY / EAGAIN / EMFILE on a busy fs).
      let lastError: Error | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const decoded = decodeFileText(await fs.readFile(resolved), args.encoding);
          if (decoded.note !== undefined) notes.push(decoded.note);
          if (range.offset !== undefined || range.limit !== undefined) {
            const served = serveRange(decoded.text, range, numbered);
            const { note: rangeNote, ...rest } = served;
            const allNotes = [...notes, ...range.notes, ...(rangeNote !== undefined ? [rangeNote] : [])];
            return { ...rest, path: resolved, ...(allNotes.length > 0 ? { note: allNotes.join("; ") } : {}) };
          }
          const text = numbered ? numberLines(splitLines(decoded.text), 1) : decoded.text;
          const allNotes = [...notes, ...range.notes];
          return allNotes.length === 0
            ? text
            : { content: text, path: resolved, note: allNotes.join("; ") };
        } catch (e) {
          lastError = e instanceof Error ? e : new Error(String(e));
          if (!isTransientFsError(lastError) || attempt === 3) break;
          await new Promise((resolve) => setTimeout(resolve, 100 * Math.pow(2, attempt - 1)));
        }
      }

      throw lastError;
    },
    catch: (e) =>
      new ToolExecutionError({
        // `${e}` on an Error yields "Error: ENOENT: ..." — a second "Error:"
        // prefix once wrapped, and a bare errno with no way to act on it.
        // Name the root, because a relative path the model invented is
        // meaningless without knowing what it resolved against.
        message: `File read failed: ${errorMessage(e)} (working root: ${scope.fileRoot})`,
        toolName: "file-read",
        cause: e,
      }),
  }));

const TRANSIENT_FS_CODES = new Set(["EBUSY", "EAGAIN", "EMFILE", "ENFILE"]);

/** ENOENT/EACCES will not change between attempts; contention errors might. */
function isTransientFsError(e: Error): boolean {
  const code = (e as NodeJS.ErrnoException).code;
  return typeof code === "string" && TRANSIENT_FS_CODES.has(code);
}

export const listDirectoryTool: ToolDefinition = {
  name: "list-directory",
  description:
    "List the files and subdirectories at a path. " +
    "Use this BEFORE guessing a path, and immediately after any file-read fails — " +
    "it shows you what actually exists instead of making you guess again. " +
    "Returns { root, path, entries: [{ name, type, bytes }] }.",
  parameters: [
    {
      name: "path",
      type: "string",
      description:
        "Directory to list, relative to the working root. Default: '.' (the root itself). " +
        "Examples: '.', './data', './src/config'.",
      required: false,
      default: ".",
    },
  ],
  returnType: "{ root: string, path: string, entries: { name: string, type: 'file'|'dir', bytes?: number }[] }",
  category: "file",
  riskLevel: "low",
  timeoutMs: 5_000,
  requiresApproval: false,
  source: "builtin",
  mutatesExternalState: false,
  produces: "none",
};

export const listDirectoryHandler = (
  args: Record<string, unknown>,
): Effect.Effect<unknown, ToolExecutionError> =>
  Effect.flatMap(currentPathScope, (scope) => Effect.tryPromise({
    try: async () => {
      const requested = typeof args.path === "string" && args.path.length > 0 ? args.path : ".";

      const allowedBase = scope.fileRoot;
      // Corrective rejection — see confinePath.
      let resolved: string;
      let note: string | undefined;
      try {
        resolved = await confinePath(requested, "read", scope);
      } catch (refusal) {
        const healed = await healRootedPath(allowedBase, requested);
        if (healed === undefined) throw refusal;
        resolved = healed.path;
        note = healed.note;
      }
      if (note === undefined && (await fs.stat(resolved).catch(() => undefined)) === undefined) {
        const healed = await healRootedPath(allowedBase, requested);
        if (healed !== undefined) {
          resolved = healed.path;
          note = healed.note;
        }
      }

      // Sorted by codepoint; shared with file-read's directory heal.
      const entries = await readDirectoryListing(resolved);
      // The other granted directories, so the model finds them without guessing a path.
      const additionalRoots = scope.roots.slice(1).map((r) => ({ path: r.path, access: r.access }));
      return {
        root: allowedBase,
        ...(additionalRoots.length > 0 ? { additionalRoots } : {}),
        path: resolved,
        entries,
        ...(note !== undefined ? { note } : {}),
      };
    },
    catch: (e) =>
      new ToolExecutionError({
        message: `List directory failed: ${errorMessage(e)}`,
        toolName: "list-directory",
        cause: e,
      }),
  }));

export const fileWriteTool: ToolDefinition = {
  name: "file-write",
  description:
    "Write text to a file, creating parent directories as needed (overwrites any existing content). " +
    "Returns { written: true, path: '<RESOLVED ABSOLUTE path under the working root or an additional root>' } on success — " +
    "once you see this, the file is saved; report that exact path. " +
    "IMPORTANT: the required parameters are 'path' and 'content' — do NOT use 'file', 'filename', or 'filepath'.",
  parameters: [
    {
      name: "path",
      type: "string",
      description:
        "REQUIRED. Path where the file will be written. " + PATH_RULE +
        "Use 'path', NOT 'file' or 'filename'. " +
        "Examples: './output.txt', './results/report.md', './data.json'. " +
        "If no path is specified in the task, use a sensible default like './output.txt'.",
      required: true,
    },
    {
      name: "content",
      type: "string",
      description:
        "REQUIRED. The complete text to write to the file. This OVERWRITES any existing content — there is no append mode. " +
        "Use newlines (\\n) for multi-line content. " +
        "For .json files you may pass the JSON value itself instead of a string; it is saved as 2-space JSON.",
      required: true,
      semantic: "file-content",
    },
    {
      name: "encoding",
      type: "string",
      description:
        "Text encoding. Default: 'utf-8'. Only change for non-UTF-8 content.",
      required: false,
      default: "utf-8",
    },
  ],
  returnType: "{ written: true, path: string } — confirms the file was saved successfully; `path` is the RESOLVED ABSOLUTE path under the working root or an additional root (not the relative path you sent)",
  category: "file",
  riskLevel: "high",
  timeoutMs: 5_000,
  requiresApproval: true,
  source: "builtin",
  mutatesExternalState: true,
  // Produces a file artifact — path extracted from the path arg (audit 01-F1 / C2).
  produces: "file",
};

// Structured-data extensions whose files can NEVER legitimately begin with a
// markdown code fence. Models routinely wrap a JSON/CSV/YAML answer in
// ```json … ``` (or add a "Here is the file:" preamble) — writing that verbatim
// produces a `.json` deliverable that fails to parse (probe rw-1, 2026-07-22:
// `databases.json` → "Unrecognized token '`'"). This is a real production
// defect: a user who asked for `data.json` gets an unparseable file.
const STRUCTURED_EXT = new Set([
  ".json", ".jsonl", ".ndjson", ".geojson",
  ".csv", ".tsv", ".xml", ".yaml", ".yml", ".toml",
]);
const JSON_EXT = JSON_FILE_EXTENSIONS;
const LONE_FENCE_RE = /^```[\w+-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/;
const ANY_FENCE_RE = /```[\w+-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```/;

/**
 * Correct the near-universal LLM habit of fencing a structured-data answer
 * before it becomes a durable, downstream-parsed artifact — a write-boundary
 * net so every strategy/path that writes a file inherits it.
 *
 * Narrow + safe by construction:
 *   - only structured-data extensions (a `.md`/`.txt` file legitimately holds
 *     fences, so those are never touched);
 *   - Case 1: the WHOLE content is one fenced block → unwrap it (a lone leading
 *     fence is never valid in a structured file, so this can't corrupt);
 *   - Case 2 (JSON only): content has preamble but contains a fenced block that
 *     actually `JSON.parse`s → extract it (guarded by the parse, so we never
 *     swap in something worse than what the model wrote).
 */
export function normalizeStructuredFileContent(filePath: string, content: string): string {
  if (typeof content !== "string") return content;
  const ext = path.extname(filePath).toLowerCase();
  if (!STRUCTURED_EXT.has(ext)) return content;

  const lone = LONE_FENCE_RE.exec(content.trim());
  if (lone) return lone[1] ?? content;

  if (JSON_EXT.has(ext)) {
    const block = ANY_FENCE_RE.exec(content);
    if (block?.[1]) {
      try {
        JSON.parse(block[1]);
        return block[1];
      } catch {
        // Fenced block isn't valid JSON either — leave the model's content as
        // written rather than guess.
      }
    }
  }
  return content;
}

/**
 * Text the HARNESS authored and showed the model in an observation. A model
 * passing one of these back as file CONTENT is always a mistake — these strings
 * are produced by the framework, never by a user or a data source — which is
 * what makes rejecting them exact rather than heuristic.
 *
 *   - `[Tool error: …]`            tool-execution.ts (4 sites), inline-act.ts
 *   - `✓ <tool> completed successfully`   planning/plan-text.ts
 *   - `_tool_result_N`             the scratchpad storage key (original guard)
 *
 * Live witness (bench rw-1, 2026-07-26): the agent wrote a correct
 * `databases.json`, then wrote `'✓ file-write completed successfully'` to the
 * same path, then `'[Tool error: Web search failed: …]'`. `file-write`
 * overwrites, so the run destroyed its own finished deliverable and still
 * reported it produced — the judge saw `JSON Parse error: Unexpected identifier
 * "Tool"`. Refusing the write is what keeps the good artifact on disk.
 */
const HARNESS_ECHO_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly what: string }> = [
  { re: /^\[Tool error:/, what: "a tool ERROR message the harness showed you" },
  { re: /^✓ .+ completed successfully$/, what: "a tool SUCCESS message the harness showed you" },
  { re: /^_tool_result_\d+$/, what: "a scratchpad storage key" },
];

/**
 * Refuse content that is a harness message echoed back, not real content.
 * Shared by file-write (whole-file) and file-edit (replacement text) — an
 * echoed error string is the same corruption in either position.
 */
export function harnessEchoRejection(content: string): string | undefined {
  const trimmed = content.trim();
  for (const { re, what } of HARNESS_ECHO_PATTERNS) {
    if (re.test(trimmed)) {
      return (
        `Refusing to write ${what}, not content: ${JSON.stringify(trimmed.slice(0, 80))}. ` +
        `Pass the actual text you want saved. If you meant to save a stored result, ` +
        `recall() it first and pass the returned text.`
      );
    }
  }
  return undefined;
}

/**
 * Why this content must not be written, or `undefined` when it is fine.
 * Exported for the write-boundary tests; used by `fileWriteHandler` below.
 */
export function writeContentRejection(
  filePath: string,
  content: string,
): string | undefined {
  const echo = harnessEchoRejection(content);
  if (echo !== undefined) return echo;

  const trimmed = content.trim();
  // A `.json` deliverable that does not parse is a guaranteed downstream
  // failure, and writing it makes the run report a corrupt artifact as
  // produced. JSON is the one structured family whose validity is cheaply and
  // authoritatively checkable — `.csv`/`.yaml`/`.xml` are deliberately left
  // alone rather than guessed at. Runs AFTER fence normalization, so a fenced
  // block that parses is already unwrapped by here.
  if (JSON_EXT.has(path.extname(filePath).toLowerCase())) {
    try {
      JSON.parse(trimmed);
    } catch (e) {
      return (
        `Refusing to write ${path.basename(filePath)}: the content is not valid JSON ` +
        `(${errorMessage(e)}). ` +
        `Pass \`content\` as the JSON value itself (an object or array, not a string); ` +
        `it is saved as valid JSON. No prose, no explanation, no code fence.`
      );
    }
  }
  return undefined;
}

/**
 * file-write handler. `{ written: true, path }` with `path` = the RESOLVED
 * ABSOLUTE path (`confinePath` vs the active file root). See upward-report:
 * the kernel's observation normalizer re-truncates this for model display.
 */
export const fileWriteHandler = (
  args: Record<string, unknown>,
): Effect.Effect<unknown, ToolExecutionError> =>
  Effect.flatMap(currentPathScope, (scope) => Effect.tryPromise({
    try: async () => {
      const filePath = args.path as string;
      const content = normalizeStructuredFileContent(filePath, args.content as string);
      const encoding = (args.encoding as BufferEncoding) ?? "utf-8";

      // Refuse content that cannot be the deliverable — a harness-authored echo,
      // or unparseable JSON. Refusing leaves any correct earlier write intact;
      // writing would silently destroy it.
      const rejection =
        typeof content === "string" ? writeContentRejection(filePath, content) : undefined;
      if (rejection !== undefined) throw new Error(rejection);

      // Resolve RELATIVE paths against the active file root (default cwd; the
      // bench/sandbox sets a temp dir via withFileRoot) and confine writes to
      // it — so a model-invented "report.md" lands in the sandbox, not the cwd.
      // The rejection is corrective — see confinePath.
      const resolved = await confinePath(filePath, "write", scope);

      const parent = path.dirname(resolved);
      await fs.mkdir(parent, { recursive: true });

      await fs.writeFile(resolved, content, { encoding });
      return { written: true, path: resolved };
    },
    catch: toToolError("file-write", "File write"),
  }));

export const fileEditTool: ToolDefinition = {
  name: "file-edit",
  description:
    "Replace an exact block of text inside an existing file, leaving the rest untouched. " +
    "Use this instead of file-write whenever the file already exists and you are changing part of it — " +
    "file-write overwrites the WHOLE file and will destroy content you did not re-send. " +
    "Returns { edited: true, path: '<resolved absolute path>', replacements: n } on success. " +
    "The edit is refused (and the file left untouched) if 'oldText' is missing from the file, " +
    "or appears more than once without 'replaceAll'.",
  parameters: [
    {
      name: "path",
      type: "string",
      description:
        "REQUIRED. Path of the existing file to edit. " + PATH_RULE +
        "Examples: './src/main.ts', './notes.md'.",
      required: true,
    },
    {
      name: "oldText",
      type: "string",
      description:
        "REQUIRED. The exact text to find, copied verbatim from the file including indentation and newlines. " +
        "It must match ONE place in the file. If it appears more than once, add surrounding lines " +
        "until the block is unique, or set replaceAll to change every occurrence.",
      required: true,
    },
    {
      name: "newText",
      type: "string",
      description:
        "REQUIRED. The text that replaces oldText. Pass an empty string to delete the block.",
      required: true,
    },
    {
      name: "replaceAll",
      type: "boolean",
      description:
        "Replace every occurrence of oldText instead of requiring a unique match. Default: false.",
      required: false,
      default: false,
    },
  ],
  returnType:
    "{ edited: true, path: string, replacements: number } — confirms the file was modified in place; `path` is the RESOLVED ABSOLUTE path under the working root or an additional root",
  category: "file",
  riskLevel: "high",
  timeoutMs: 5_000,
  // Same posture as file-write deliberately: a weaker gate here would let an
  // agent mutate an approval-gated file by editing it instead of writing it.
  requiresApproval: true,
  source: "builtin",
  mutatesExternalState: true,
  produces: "file",
};

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

/** file-edit handler — same resolved-absolute-`path` contract as {@link fileWriteHandler}. */
export const fileEditHandler = (
  args: Record<string, unknown>,
): Effect.Effect<unknown, ToolExecutionError> =>
  Effect.flatMap(currentPathScope, (scope) => Effect.tryPromise({
    try: async () => {
      const filePath = args.path as string;
      const oldText = args.oldText as string;
      const newText = args.newText as string;
      const replaceAll = args.replaceAll === true;

      if (typeof oldText !== "string" || oldText.length === 0) {
        throw new Error(
          "'oldText' must be the exact, non-empty text to replace. " +
            "To create a new file or replace its entire contents, use file-write instead.",
        );
      }

      if (typeof newText !== "string") {
        throw new Error(
          "'newText' must be a string (use an empty string to delete the matched text).",
        );
      }

      // An echoed harness message is not content in this position either.
      const rejection = harnessEchoRejection(newText);
      if (rejection !== undefined) throw new Error(rejection);

      const resolved = await confinePath(filePath, "write", scope);
      const original = await fs.readFile(resolved, "utf-8");

      const count = countOccurrences(original, oldText);
      if (count === 0) {
        throw new Error(
          `'oldText' was not found in ${path.basename(resolved)}, so nothing was changed. ` +
            `Read the file first and copy the block verbatim — whitespace and indentation must match exactly.`,
        );
      }
      if (count > 1 && !replaceAll) {
        throw new Error(
          `'oldText' matches ${count} times in ${path.basename(resolved)}, so the edit is ambiguous ` +
            `and nothing was changed. Add surrounding lines until the block is unique, ` +
            `or set replaceAll: true to change all ${count} occurrences.`,
        );
      }

      const updated = replaceAll
        ? original.split(oldText).join(newText)
        : original.replace(oldText, newText);

      // The RESULTING file, not just the replacement text, must still be a
      // valid deliverable — a `.json` file that parses before the edit but not
      // after it is the same corruption `fileWriteHandler` already refuses;
      // file-edit must not be a side door around that check.
      const resultRejection = writeContentRejection(resolved, updated);
      if (resultRejection !== undefined) throw new Error(resultRejection);

      await fs.writeFile(resolved, updated, { encoding: "utf-8" });
      return { edited: true, path: resolved, replacements: replaceAll ? count : 1 };
    },
    catch: toToolError("file-edit", "File edit"),
  }));
