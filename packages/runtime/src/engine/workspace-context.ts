/**
 * Workspace context: a deterministic description of the run's working
 * directory, rendered into the system prompt's `Environment:` block.
 *
 * Opt-in with `.withTools({ workspaceContext: true })`. At each run start the
 * engine reads the run's file root (the same directory file tools use: the
 * run's `workspace`, else `.withTools({ workspace })`, else an ambient
 * `withFileRoot()`, else `process.cwd()`) and adds these environment entries:
 *
 * - `Working directory`: the absolute root.
 * - `Workspace entries`: a sorted, capped top-level listing (directories end
 *   in `/`; dot-entries and `node_modules` are skipped).
 * - `Workspace scripts`: the scripts a root manifest declares
 *   (`package.json` / `composer.json` `scripts`, `deno.json(c)` `tasks`,
 *   `Makefile` targets). Only declared names and commands are read; nothing
 *   is inferred about the language or toolchain.
 * - `Project instructions`: `AGENTS.md`, else `CLAUDE.md`, capped with a
 *   truncation marker.
 *
 * Domain-neutral: any agent with a workspace (research, ops, coding) gets the
 * same facts. No model call; same directory contents give the same bytes.
 * With the option off nothing here runs and the request is unchanged.
 */
import { Context, Effect, Layer, Option } from "effect";
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { getRunSlot } from "@reactive-agents/core/internal/run-scope";
import { capturedFileRoot, fileRootSlot } from "@reactive-agents/tools/internal/run-slots";

/** Max top-level entries listed; the rest collapse into `(+N more)`. */
export const WORKSPACE_MAX_ENTRIES = 40;
/** Max scripts listed per manifest. */
export const WORKSPACE_MAX_SCRIPTS = 15;
/** Max chars of one script command. */
export const WORKSPACE_MAX_SCRIPT_CHARS = 120;
/** Max chars of the project instructions file. */
export const WORKSPACE_MAX_INSTRUCTION_CHARS = 4000;
/** Bytes read from any one file (manifests and instructions). */
const MAX_READ_BYTES = 64 * 1024;

/** Instruction files, in precedence order: the first one present is used. */
export const WORKSPACE_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

/** Environment keys this module writes, in render order. */
export const WORKSPACE_CONTEXT_KEYS = {
  root: "Working directory",
  entries: "Workspace entries",
  scripts: "Workspace scripts",
  instructions: "Project instructions",
} as const;

/**
 * Root manifests whose declared scripts are listed. JSON manifests name the
 * field holding a `{ name: command }` map; `Makefile` lists its targets.
 */
const JSON_MANIFESTS: ReadonlyArray<readonly [file: string, field: string]> = [
  ["package.json", "scripts"],
  ["deno.json", "tasks"],
  ["deno.jsonc", "tasks"],
  ["composer.json", "scripts"],
];
const MAKEFILES = ["Makefile", "makefile", "GNUmakefile"] as const;
/** `target:` at line start; skips `.PHONY`-style specials and `:=` assignments. */
const MAKE_TARGET = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:(?!=)/gm;

const oneLine = (s: string, cap: number): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat;
};

/**
 * Read at most {@link MAX_READ_BYTES} of a regular file directly inside
 * `root`. `undefined` when absent, not a file, unreadable, or a symlink that
 * resolves outside `root`.
 */
function readRootFile(root: string, name: string): string | undefined {
  const file = path.join(root, name);
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile()) return undefined;
    const real = realpathSync(file);
    const realRoot = realpathSync(root);
    if (path.relative(realRoot, real).startsWith("..")) return undefined;
    const fd = openSync(real, "r");
    try {
      const buf = Buffer.alloc(Math.min(stat.size, MAX_READ_BYTES));
      const n = readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Sorted top-level listing: dirs end in `/`; dot-entries and `node_modules` skipped. */
function listEntries(root: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((d) => !d.name.startsWith(".") && d.name !== "node_modules")
      .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
      .sort();
  } catch {
    return undefined;
  }
  if (names.length === 0) return "(empty)";
  const shown = names.slice(0, WORKSPACE_MAX_ENTRIES).join(", ");
  const rest = names.length - WORKSPACE_MAX_ENTRIES;
  return rest > 0 ? `${shown} (+${rest} more)` : shown;
}

/** `name = command` pairs from a `{ name: command }` map; arrays join with `; `. */
function scriptPairs(map: unknown): string[] {
  if (typeof map !== "object" || map === null || Array.isArray(map)) return [];
  const out: string[] = [];
  for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
    const cmd =
      typeof value === "string"
        ? value
        : Array.isArray(value) && value.every((v): v is string => typeof v === "string")
          ? value.join("; ")
          : undefined;
    if (cmd !== undefined) out.push(`${name} = ${oneLine(cmd, WORKSPACE_MAX_SCRIPT_CHARS)}`);
  }
  return out;
}

const capList = (items: readonly string[]): string => {
  const shown = items.slice(0, WORKSPACE_MAX_SCRIPTS).join("; ");
  const rest = items.length - WORKSPACE_MAX_SCRIPTS;
  return rest > 0 ? `${shown} (+${rest} more)` : shown;
};

/** One `file: name = command; ...` line per root manifest that declares scripts. */
function manifestScripts(root: string): string | undefined {
  const lines: string[] = [];
  for (const [file, field] of JSON_MANIFESTS) {
    const raw = readRootFile(root, file);
    if (raw === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const pairs = scriptPairs((parsed as Record<string, unknown> | null)?.[field]);
    if (pairs.length > 0) lines.push(`${file} ${field}: ${capList(pairs)}`);
  }
  for (const file of MAKEFILES) {
    const raw = readRootFile(root, file);
    if (raw === undefined) continue;
    const targets = [...new Set([...raw.matchAll(MAKE_TARGET)].map((m) => m[1] ?? ""))].filter((t) => t !== "");
    if (targets.length > 0) lines.push(`${file} targets: ${capList(targets)}`);
    break;
  }
  return lines.length > 0 ? `declared in root manifests${lines.map((l) => `\n- ${l}`).join("")}` : undefined;
}

/** The first instruction file present, capped, with a truncation marker. */
function projectInstructions(root: string): string | undefined {
  for (const file of WORKSPACE_INSTRUCTION_FILES) {
    const raw = readRootFile(root, file);
    if (raw === undefined) continue;
    const text = raw.trim();
    if (text === "") continue;
    const body =
      text.length > WORKSPACE_MAX_INSTRUCTION_CHARS
        ? `${text.slice(0, WORKSPACE_MAX_INSTRUCTION_CHARS)}\n[truncated at ${WORKSPACE_MAX_INSTRUCTION_CHARS} chars; read ${file} for the rest]`
        : text;
    return `from ${file}\n${body}`;
  }
  return undefined;
}

/**
 * Render the workspace context for `root` as environment entries (keys in
 * {@link WORKSPACE_CONTEXT_KEYS}, in that order). Entries with nothing to say
 * are omitted; `Working directory` is always present. Never fails: an
 * unreadable root yields only `Working directory`.
 *
 * @param root - Absolute path of the workspace directory.
 */
export function renderWorkspaceContext(root: string): Record<string, string> {
  const out: Record<string, string> = { [WORKSPACE_CONTEXT_KEYS.root]: root };
  const entries = listEntries(root);
  if (entries !== undefined) out[WORKSPACE_CONTEXT_KEYS.entries] = entries;
  const scripts = manifestScripts(root);
  if (scripts !== undefined) out[WORKSPACE_CONTEXT_KEYS.scripts] = scripts;
  const instructions = projectInstructions(root);
  if (instructions !== undefined) out[WORKSPACE_CONTEXT_KEYS.instructions] = instructions;
  return out;
}

/**
 * Marker that the agent opted in with `.withTools({ workspaceContext: true })`.
 * Provided in the agent's runtime; read by {@link runEnvironmentContext} and
 * the run-started config record.
 */
export class AgentWorkspaceContext extends Context.Tag("@reactive-agents/runtime/AgentWorkspaceContext")<
  AgentWorkspaceContext,
  true
>() {}

/** Layer providing {@link AgentWorkspaceContext}. */
export const agentWorkspaceContextLayer: Layer.Layer<AgentWorkspaceContext> = Layer.succeed(
  AgentWorkspaceContext,
  true,
);

/** `true` when the agent opted in to workspace context. */
export const workspaceContextEnabled: Effect.Effect<boolean> = Effect.map(
  Effect.serviceOption(AgentWorkspaceContext),
  Option.isSome,
);

/**
 * The environment context a run sends to the kernel. Off (no
 * {@link AgentWorkspaceContext}): `environmentContext` is returned as is, so
 * the request is unchanged. On: the run's file root is rendered with
 * {@link renderWorkspaceContext} and appended after the caller's own
 * `.withEnvironment()` keys; a caller key with the same name wins.
 */
export const runEnvironmentContext = (
  environmentContext: Record<string, string> | undefined,
): Effect.Effect<Record<string, string> | undefined> =>
  Effect.gen(function* () {
    if (!(yield* workspaceContextEnabled)) return environmentContext;
    const root = (yield* getRunSlot(fileRootSlot)) ?? capturedFileRoot() ?? process.cwd();
    const workspace = Object.entries(renderWorkspaceContext(path.resolve(root))).filter(
      ([key]) => environmentContext?.[key] === undefined,
    );
    return { ...environmentContext, ...Object.fromEntries(workspace) };
  });
