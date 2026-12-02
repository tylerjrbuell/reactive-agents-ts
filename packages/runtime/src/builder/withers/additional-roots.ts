/**
 * `.withTools({ additionalRoots })`: directories the agent may use besides its
 * workspace, each read-only (`"read"`) or read-write (`"read-write"`).
 *
 * The policy itself lives in `@reactive-agents/tools` (`skills/path-policy.ts`):
 * file tools and `shell-execute` allow the workspace (read-write) plus these
 * roots; the deepest root containing a path decides its access. This module
 * owns the runtime side only:
 * - {@link AdditionalRootSchema}: the serialized shape in `AgentConfig.tools`.
 * - {@link resolveAdditionalRoots}: validation and normalization at the
 *   `.withTools()` call (`~` expands to the user's home, relative paths resolve
 *   against `process.cwd()`, `access` defaults to `"read"`).
 * - {@link AgentAdditionalRoots}: the agent's roots in its runtime, bound by the
 *   run entry (`engine/start-run.ts`) into the tools run slot.
 *
 * Nothing is granted by default. Wider access is an explicit, per-agent opt-in,
 * and the resolved roots are recorded on `run-started.config.builder.tools`.
 */
import { Context, Either, Layer, Schema } from "effect";
import * as os from "node:os";
import * as path from "node:path";
import { normalizeRoots, type AllowedRoot } from "@reactive-agents/tools";
import { ToolsOptionError } from "../../errors.js";

/**
 * One additional root in `AgentConfig.tools.additionalRoots`: `path` (absolute,
 * relative to `process.cwd()`, or `~`/`~/x`) and `access` (`"read"` default, or
 * `"read-write"`).
 */
export const AdditionalRootSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  access: Schema.optional(Schema.Literal("read", "read-write")),
});

/** The input shape of one additional root (`access` optional, default `"read"`). */
export type AdditionalRootInput = Schema.Schema.Type<typeof AdditionalRootSchema>;

/** The `additionalRoots` field of `ToolsOptions` (`.withTools()`). */
export interface AdditionalRootsOptionField {
  /**
   * Directories the agent may use besides its `workspace`, each read-only
   * (`access: "read"`, the default) or read-write (`"read-write"`). File tools
   * (`file-read`, `file-write`, `file-edit`, `list-directory`, `grep`) and
   * `shell-execute` allow a path only inside the workspace or one of these
   * roots; when roots nest, the deepest one decides. A write into a read-only
   * root is refused with a message that names the writable roots. Credential
   * paths (`.env`, `.ssh`, ...) stay refused everywhere.
   *
   * `~` and `~/dir` expand to the user's home; relative paths resolve against
   * `process.cwd()` when `.withTools()` runs. Roots are stored absolute and
   * recorded on `run-started.config.builder.tools.additionalRoots`. A later
   * `.withTools()` call's list replaces an earlier one. An entry without a
   * non-empty string `path`, or with any other `access`, throws
   * `ToolsOptionError`. Sub-agents inherit the roots.
   *
   * @example
   * ```typescript
   * agent.withTools({
   *   builtins: ["file-read", "file-write"],
   *   workspace: "./project",
   *   additionalRoots: [
   *     { path: "~/docs" },                                // read-only
   *     { path: "/data/exports", access: "read-write" },
   *   ],
   * })
   * ```
   *
   * Default: undefined (the workspace only).
   */
  readonly additionalRoots?: ReadonlyArray<AdditionalRootInput>;
}

const ACCESS_CHOICES =`"read" or "read-write"`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `~` / `~/x` with the home directory substituted (`$HOME`, else `os.homedir()`); other paths unchanged. */
const expandTilde = (raw: string): string => {
  const env = process.env.HOME;
  const home = env !== undefined && env !== "" ? env : os.homedir();
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return path.join(home, raw.slice(2));
  return raw;
};

/** Why an `additionalRoots` value or entry is refused. */
export type AdditionalRootIssueReason = "not-an-array" | "not-an-object" | "missing-path" | "bad-access" | "unsupported-tilde";

/** One problem {@link validateAdditionalRoots} found. */
export interface AdditionalRootIssue {
  /** What is wrong. */
  readonly reason: AdditionalRootIssueReason;
  /** Index of the bad entry; absent when the whole value is wrong (`"not-an-array"`). */
  readonly index?: number;
  /** The entry's `path` as given, when it has a string one. */
  readonly path?: string;
  /** A sentence that names the entry and what is allowed. */
  readonly message: string;
}

const issue = (reason: AdditionalRootIssueReason, message: string, index?: number, p?: string): AdditionalRootIssue => ({
  reason,
  message,
  ...(index !== undefined ? { index } : {}),
  ...(p !== undefined ? { path: p } : {}),
});

/** The issue of one entry, or `undefined` when it is valid. */
const entryIssue = (entry: unknown, i: number): AdditionalRootIssue | undefined => {
  if (!isRecord(entry)) return issue("not-an-object", `entry ${i} is not an object.`, i);
  const p = entry["path"];
  if (typeof p !== "string" || p.trim() === "") return issue("missing-path", `entry ${i} needs a non-empty string path.`, i);
  const access = entry["access"];
  if (access !== undefined && access !== "read" && access !== "read-write") {
    return issue("bad-access", `entry ${i} ('${p}') has access ${JSON.stringify(access)}; use ${ACCESS_CHOICES}.`, i, p);
  }
  if (p.startsWith("~") && p !== "~" && !p.startsWith("~/")) {
    return issue("unsupported-tilde", `entry ${i} ('${p}'): only '~' and '~/dir' expand; give an absolute path instead.`, i, p);
  }
  return undefined;
};

/**
 * Check an `additionalRoots` value with the rules `.withTools({ additionalRoots })`
 * applies, without building an agent: a host can validate a request before the
 * next build. Each entry needs a non-empty string `path` and an optional
 * `access` of `"read"` or `"read-write"`; only `~` and `~/dir` expand. Pure:
 * paths are not resolved and the file system is not read.
 *
 * @param input - The value to check (any JSON value).
 * @returns Every issue found, one per bad entry; empty when the value is valid.
 *
 * @example
 * ```typescript
 * const issues = validateAdditionalRoots([{ path: "~/docs" }, { path: "/data", access: "write" }]);
 * // [{ reason: "bad-access", index: 1, path: "/data", message: "entry 1 ('/data') has access \"write\"; ..." }]
 * ```
 */
export const validateAdditionalRoots = (input: unknown): ReadonlyArray<AdditionalRootIssue> =>
  Array.isArray(input)
    ? input.flatMap((entry, i) => entryIssue(entry, i) ?? [])
    : [issue("not-an-array", "must be an array of roots.")];

/**
 * Validate and normalize `additionalRoots` ({@link validateAdditionalRoots}
 * rules). `~` expands to the user's home and relative paths resolve against
 * `process.cwd()`. Paths are stored absolute; a repeated path keeps its first
 * entry. Fails with `ToolsOptionError` (option `"additionalRoots"`) naming the
 * first bad entry and what is allowed. `label` names the API in the message.
 */
export const resolveAdditionalRoots = (
  raw: unknown,
  label = "withTools({ additionalRoots })",
): Either.Either<ReadonlyArray<AllowedRoot>, ToolsOptionError> => {
  const [first] = validateAdditionalRoots(raw);
  if (first) {
    return Either.left(
      new ToolsOptionError({
        option: "additionalRoots",
        message: `${label}: ${first.message} Each entry is { path: "/abs/dir", access?: ${ACCESS_CHOICES} } (access defaults to "read").`,
      }),
    );
  }
  const entries = raw as ReadonlyArray<AdditionalRootInput>;
  return Either.right(normalizeRoots(entries.map((e) => ({ path: path.resolve(expandTilde(e.path)), access: e.access ?? "read" }))));
};

/**
 * The agent's additional roots from `.withTools({ additionalRoots })`,
 * validated and absolute. Provided in the agent's runtime only when set;
 * `startRun` binds it into the tools run slot for each run.
 */
export class AgentAdditionalRoots extends Context.Tag("@reactive-agents/runtime/AgentAdditionalRoots")<
  AgentAdditionalRoots,
  ReadonlyArray<AllowedRoot>
>() {}

/** Provide `roots` (already resolved) as the agent's {@link AgentAdditionalRoots}. */
export const agentAdditionalRootsLayer = (roots: ReadonlyArray<AllowedRoot>): Layer.Layer<AgentAdditionalRoots> =>
  Layer.succeed(AgentAdditionalRoots, roots);
